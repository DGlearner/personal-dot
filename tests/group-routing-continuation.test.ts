import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { routeGroupMessage } from "../src/agents/group-routing.js";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import type { GroupTurn } from "../src/infra/group-turn.js";
import { createApp } from "../src/server.js";
import type { ChatGroup, CustomDot, ReviewMemory, Task } from "../src/types.js";

const members = [
  { id: "resume", name: "简历", role: "撰写简历" },
  { id: "review", name: "面试复盘", role: "面经检索" },
  { id: "zhuma", name: "筑码", role: "源码查证" },
];

test("deterministic routing continues a review lookup and honors explicit addressing first", async () => {
  const current = { ownerId: "review", status: "completed", topic: "查面经", recent: [], latestReviewLookup: true };
  assert.deepEqual(await routeGroupMessage("再查一下 Redis", members, current), { action: "continue", ownerId: "review" });
  assert.deepEqual(await routeGroupMessage("再查一下 Redis 的源码", members, current), { action: "new_task", ownerId: "zhuma" });
  assert.deepEqual(await routeGroupMessage("Redis 为什么快？", members, current), { action: "clarify" });
  assert.deepEqual(await routeGroupMessage("＠筑码 Dot 再查一下 Redis", members, current), { action: "new_task", ownerId: "zhuma" });
  assert.deepEqual(await routeGroupMessage("2", [members[1]!], current), { action: "clarify" });
});

function fixture(t: TestContext) {
  const store = new Store(":memory:");
  const app = createApp({ store, git: new GitWorkspace() });
  t.after(async () => { await app.close(); store.close(); });
  let request = 0;
  const post = async <T>(url: string, payload: object, code = 200, key = "continuation-" + ++request): Promise<T> => {
    const response = await app.inject({ method: "POST", url, payload,
      headers: { host: "127.0.0.1", "idempotency-key": key } });
    assert.equal(response.statusCode, code, response.body);
    return response.json();
  };
  const group = (memberIDs = ["resume", "review", "zhuma"]) =>
    post<ChatGroup>("/api/groups", { name: "求职", memberIDs });
  const task = (groupID: string, mode: Task["mode"], prompt: string, customDotID?: string) =>
    post<Task>("/api/tasks", { groupID, mode, prompt, customDotID });
  const route = (groupID: string, message: string, taskID?: string, code = 200, key?: string) =>
    post<GroupTurn["route"] & { turnID: string; taskID?: string; taskChoices?: { taskID: string }[] }>(
      "/api/groups/" + groupID + "/route", { message, taskID }, code, key);
  const start = async (taskID: string, answer?: string, turnID?: string) => {
    const run = await post<{ id: string }>("/api/tasks/" + taskID + "/runs", { answer, turnID, autoClaim: true }, 202);
    for (let attempt = 0; attempt < 200; attempt++) {
      const task = store.task(taskID);
      if (task.receipt?.runID === run.id) return task;
      await delay(5);
    }
    assert.fail("run did not produce its receipt");
  };
  return { store, post, group, task, route, start };
}

function seedDraft(store: Store, task: Task, title: string) {
  const runID = task.id + "-" + title;
  const receipt = { runID, conclusion: "已整理面经", citations: [], gaps: [],
    review: { summaryTitle: title, quote: "", practice: "", feedback: "Redis" } };
  store.event(task.id, runID, "run_stopped", { status: "completed", receipt });
  return receipt;
}

test("a numeric reply after an owner switch binds the original task and only the run saves the selected draft", async (t) => {
  const { store, post, group, task, route, start } = fixture(t);
  const room = await group();
  const original = await task(room.id, "review", "两份面经");
  const sameOwner = await task(room.id, "review", "另一个复盘任务");
  const latest = await task(room.id, "resume", "简历");
  const anotherRoom = await group();
  const outsider = await task(anotherRoom.id, "review", "另一群");
  const first = seedDraft(store, original, "一面");
  const second = seedDraft(store, original, "二面");
  store.saveTask({ ...original, status: "awaiting_user" });
  const pending = { id: original.id, reviewSaveChoice: { candidateIDs: [first.runID, second.runID] } };
  store.put("review_pending", pending);
  const before = store.events(original.id, 0);
  const routed = await route(room.id, "2", latest.id, 200, "continuation-selection");
  assert.deepEqual(routed, { action: "continue", ownerId: "review", taskID: original.id, turnID: routed.turnID });
  assert.deepEqual(await route(room.id, "2", latest.id, 200, "continuation-selection"), routed);
  assert.equal(store.require<GroupTurn>("group_turn", routed.turnID).taskID, original.id);
  assert.deepEqual(store.task(original.id), { ...original, status: "awaiting_user" });
  assert.deepEqual(store.events(original.id, 0), before);
  assert.deepEqual(store.get("review_pending", original.id), pending);
  assert.equal(store.get("workspace_review", second.runID), undefined);
  for (const wrongTask of [sameOwner.id, outsider.id]) {
    await post("/api/tasks/" + wrongTask + "/runs", { autoClaim: true, answer: "2", turnID: routed.turnID }, 400);
  }
  assert.equal((await start(original.id, "2", routed.turnID)).receipt?.savedReviewID, second.runID);
  assert.equal(store.get<ReviewMemory>("workspace_review", second.runID)?.taskID, original.id);
  assert.equal(store.get("workspace_review", first.runID), undefined);
});

test("explicit pending confirmation and same-group ambiguity are distinguished from ordinary messages", async (t) => {
  const { store, post, group, task, route, start } = fixture(t);
  const custom = await post<CustomDot>("/api/dots", { name: "知识助手", role: "答疑" });
  const room = await group(["resume", "review", "zhuma", custom.id]);
  const latest = await task(room.id, "resume", "简历");
  const original = await task(room.id, "review", "原面经");
  const second = await task(room.id, "review", "第二场");
  const outside = await task((await group()).id, "review", "另一群");
  const delegated = await task(room.id, "review", "内部协作");
  store.saveTask({ ...delegated, collaboration: { rootTaskID: latest.id, requestID: "peer", from: "resume" } });
  for (const review of [original, second, outside, delegated]) {
    const draft = seedDraft(store, review, review.prompt);
    store.saveTask({ ...store.task(review.id), status: "awaiting_user" });
    store.put("review_pending", { id: review.id, reviewSaveTitleFor: draft.runID });
  }
  const ambiguous = await route(room.id, "确认", original.id);
  assert.equal(ambiguous.action, "clarify");
  assert.deepEqual(ambiguous.taskChoices?.map(({ taskID }) => taskID).sort(), [original.id, second.id].sort());
  assert.equal(ambiguous.taskID, undefined);
  assert.equal(store.list("workspace_review").length, 0);
  await route(room.id, "确认", outside.id, 400);
  await route(room.id, "确认", delegated.id, 400);
  assert.equal((await route(room.id, "Redis 为什么快？", original.id)).action, "clarify");
  assert.equal((await route(room.id, "99", original.id)).action, "clarify");
  const addressed = await route(room.id, "@知识助手 确认", original.id);
  assert.equal(addressed.action, "new_task");
  assert.equal("ownerId" in addressed && addressed.ownerId, custom.id);
  const explicitReview = await route(room.id, "@面试复盘 确认", original.id);
  assert.equal(explicitReview.action, "continue");
  assert.equal(explicitReview.taskID, original.id);
  store.put("review_pending", { id: second.id });
  const routed = await route(room.id, "确认", latest.id);
  assert.equal(routed.taskID, original.id);
  assert.equal(store.list("workspace_review").length, 0);
  const result = await start(original.id, "确认", routed.turnID);
  assert.equal(result.receipt?.savedReviewID, original.id + "-原面经");
});

test("the group resumes a real interview-memory lookup after another Dot has answered", async (t) => {
  const { store, group, task, route, start } = fixture(t);
  const room = await group();
  const lookup = await task(room.id, "review", "搜索缓存面经");
  const latest = await task(room.id, "resume", "简历");
  const review = { summaryTitle: "缓存面经", quote: "", practice: "", feedback: "Redis 缓存" };
  store.put<ReviewMemory>("workspace_review", { id: "redis-memory", taskID: lookup.id, title: "缓存面经", review,
    reviewedAt: lookup.createdAt, savedAt: lookup.createdAt, searchTerms: ["Redis", "缓存"] });
  const initial = await start(lookup.id);
  assert.equal(initial.receipt?.reviewMemoryReferences?.[0]?.id, "redis-memory");
  const otherLookup = await task((await group()).id, "review", "搜索缓存面经");
  await start(otherLookup.id);
  const noResults = await start(lookup.id, "搜索不存在的主题面经");
  assert.match(noResults.receipt?.conclusion ?? "", /没有找到/);
  const routed = await route(room.id, "再查一下 Redis", latest.id);
  assert.deepEqual(routed, { action: "continue", ownerId: "review", taskID: lookup.id, turnID: routed.turnID });
  const repeated = await start(lookup.id, "再查一下 Redis", routed.turnID);
  assert.equal(repeated.receipt?.reviewMemoryReferences?.[0]?.id, "redis-memory");
  assert.equal((await route(room.id, "再查一下 Redis 怎么实现？", lookup.id)).action, "clarify");
  const competing = await task(room.id, "review", "搜索 Redis 面经");
  await start(competing.id);
  const ambiguous = await route(room.id, "再查一下 Redis", latest.id);
  assert.equal(ambiguous.action, "clarify");
  assert.deepEqual(ambiguous.taskChoices?.map(({ taskID }) => taskID).sort(), [lookup.id, competing.id].sort());
});

test("a GitHub link routed to source inspection can start the new task that pins the repository", async (t) => {
  const { store, group, task, route } = fixture(t);
  const room = await group();
  const original = await task(room.id, "inspect", "查证项目");
  store.saveTask({ ...original, status: "awaiting_user" });
  const link = "https://github.com/example/project";
  const source = await route(room.id, link, original.id);
  assert.deepEqual(source, { action: "new_task", ownerId: "zhuma", turnID: source.turnID });
  assert.equal(store.require<GroupTurn>("group_turn", source.turnID).taskID, undefined);
  const resume = await route(room.id, "把 " + link + " 写成一条简历经历", original.id);
  assert.deepEqual(resume, { action: "new_task", ownerId: "resume", turnID: resume.turnID });
});

test("long group history does not load individual drafts or pending state for unrelated tasks", async (t) => {
  const { store, group, task, route } = fixture(t);
  const room = await group();
  const otherRoom = await group();
  const original = await task(room.id, "review", "第一次复盘");
  const latest = await task(room.id, "resume", "一段简历");
  const outsider = await task(otherRoom.id, "review", "另一群的复盘");
  const selected = seedDraft(store, original, "Redis 一面");
  seedDraft(store, outsider, "Redis 一面");
  store.saveTask({ ...original, status: "completed" });
  store.put("review_pending", { id: original.id, reviewSaveChoice: { candidateIDs: [selected.runID] } });
  const queries = t.mock.method(store.db, "prepare");
  const continuationQueries = (after: number) => queries.mock.calls.slice(after)
    .map(({ arguments: [sql] }) => sql).filter(sql => sql.includes("WITH tasks AS"));
  const initial = await route(room.id, "指数退避是什么？", latest.id);
  assert.equal(initial.action, "clarify");
  const initialQueries = continuationQueries(0);
  assert.equal(initialQueries.length, 2);
  const longPrompt = "无关历史任务内容".repeat(1000);
  store.transaction(() => {
    for (let i = 0; i < 240; i++) {
      const old = store.saveTask({ ...original, id: "history-" + i, prompt: longPrompt, status: "completed" });
      store.put("review_pending", { id: old.id });
      store.event(old.id, "chat-" + i, "run_stopped", { status: "completed", receipt: { conclusion: longPrompt } });
      if (i % 3 === 0) {
        const draft = seedDraft(store, old, "旧复盘-" + i);
        store.put("review_pending", { id: old.id, reviewSaveChoice: { candidateIDs: [draft.runID] } });
      }
    }
  });

  const drafts = t.mock.method(store, "currentReviewDrafts");
  const reads = t.mock.method(store, "get");
  const beforeOrdinary = queries.mock.callCount();
  const ordinary = await route(room.id, "指数退避是什么？", latest.id);
  assert.equal(ordinary.action, "clarify");
  assert.deepEqual(continuationQueries(beforeOrdinary), initialQueries);
  assert.equal(drafts.mock.callCount(), 0);
  assert.equal(reads.mock.calls.filter(({ arguments: [kind] }) => kind === "review_pending").length, 0);
  assert.deepEqual(reads.mock.calls.filter(({ arguments: [kind] }) => kind === "task")
    .map(({ arguments: [, id] }) => id), [latest.id]);

  const match = await route(room.id, "保存 Redis 一面", latest.id);
  assert.equal(match.taskID, original.id);
  assert.equal(drafts.mock.callCount(), 0, "explicit draft names should use the group draft query");

  const other = await task(room.id, "review", "第二次复盘");
  seedDraft(store, other, "Redis 一面");
  const ambiguous = await route(room.id, "保存 Redis 一面", original.id);
  assert.equal(ambiguous.action, "clarify");
  assert.deepEqual(ambiguous.taskChoices?.map(({ taskID }) => taskID).sort(), [original.id, other.id].sort());
  assert.equal(drafts.mock.callCount(), 0);

  const addressed = await route(room.id, "@筑码 保存 Redis 一面", latest.id);
  assert.equal("ownerId" in addressed && addressed.ownerId, "zhuma");
  assert.equal(drafts.mock.callCount(), 0);
});

test("batch draft lookup follows renamed, superseded and dismissed draft visibility", async (t) => {
  const { store, group, task, route } = fixture(t);
  const room = await group();
  const original = await task(room.id, "review", "复盘");
  const latest = await task(room.id, "resume", "简历");
  const superseded = seedDraft(store, original, "旧版本");
  const active = seedDraft(store, original, "当前版本");
  store.put("workspace_review_title", { id: active.runID, title: "Redis 复盘" });
  assert.deepEqual(store.currentReviewDrafts(original.id).map(({ id, title }) => [id, title]), [[active.runID, "Redis 复盘"]]);
  assert.equal((await route(room.id, "保存 Redis 复盘", latest.id)).taskID, original.id);
  assert.equal((await route(room.id, "保存 " + superseded.runID, latest.id)).taskID, undefined);

  store.put("workspace_review_dismissed", { id: active.runID });
  store.put("review_pending", { id: original.id, reviewSaveChoice: { candidateIDs: [superseded.runID, active.runID] } });
  assert.equal((await route(room.id, "2", latest.id)).action, "clarify");
  assert.equal((await route(room.id, "保存 Redis 复盘", latest.id)).taskID, undefined);
});
