import { createApp } from "../src/server.js";
import { GitWorkspace } from "../src/infra/git.js";
import { requestsReviewSave } from "../src/agents/interview-review/save-intent.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { routeGroupMessage } from "../src/agents/group-routing.js";
import { interviewReview } from "../src/agents/interview-review/index.js";
import { lookupSavedInterviewReviews, scoreReviewMemory } from "../src/agents/interview-review/lookup-memory.js";
import { saveReviewMemory } from "../src/agents/interview-review/memory.js";
import { saveInterviewMemoryTool } from "../src/agents/interview-review/tools/save-interview-memory.js";
import { prepareReviewWorkflow } from "../src/agents/interview-review/workflow.js";
import { Store } from "../src/infra/db.js";
import { searchMemory } from "../src/tools/search-memory.js";
import type { ReviewMemory, ReviewMemoryReference, Task } from "../src/types.js";

function seedReviewTask(store: Store, taskID = "review-task-1"): Task {
  return store.saveTask({
    id: taskID,
    dotID: "review",
    mode: "review",
    repositoryID: null,
    baseCommitSha: null,
    allowedPaths: [],
    worktreePath: null,
    writeAuthorized: false,
    prompt: "帮我复盘面试",
    createdAt: "2026-12-10T01:00:00.000Z",
    status: "completed",
  });
}

for (const structured of [true, false]) {
  for (const savePath of ["workflow", "tool"] as const) {
    for (const [input, title] of [
      ["保存腾讯二面那份面经", undefined],
      ["保存面经需要什么条件", undefined],
      ["如果我说\n请帮我保存字节一面", undefined],
      ["请不要保存字节一面\n帮我保存这份面经", undefined],
      ["帮我把腾讯二面那份面经保存为「缓存面试」", undefined],
      ["保存为缓存面试，但先不要执行", undefined],
      ["保存为Redis底层原理一面", "Redis底层原理一面"],
      ["麻烦你，\n能帮我把字节一面那份面经落盘吗？\n标题：缓存面试", "缓存面试"],
    ] as const) {
      test(`${savePath} / ${structured ? "结构化" : "纯文本"} / ${input}`, async () => {
        const store = new Store(":memory:");
        try {
          const task = seedReviewTask(store);
          store.event(task.id, "byte-draft", "run_stopped", { status: "completed", receipt: {
            conclusion: "# 字节一面\n## Q1：缓存\n- 历史回答：Redis",
            review: structured ? { draftID: "byte", summaryTitle: "字节一面", quote: "", practice: "", feedback: "Redis" } : undefined,
          } });
          if (savePath === "workflow") {
            const outcome = await prepareReviewWorkflow({
              task, store, answer: input, git: undefined as never, signal: new AbortController().signal, event() {},
              run: { id: "test-run", taskID: task.id, status: "planning", createdAt: task.createdAt, configuration: "test" },
            });
            outcome?.commit?.();
          } else {
            await saveInterviewMemoryTool(store, task.id, input, () => {})
              .execute("tool-call", { draftRunID: "byte-draft" });
          }
          assert.deepEqual(store.list<ReviewMemory>("workspace_review").map(record => [record.id, record.title]),
            title ? [["byte-draft", title]] : []);
        } finally { store.close(); }
      });
    }
  }
}

test("save replies keep their original target across an interruption and reject expired positions", async () => {
  const store = new Store(":memory:");
  const app = createApp({ store, git: new GitWorkspace() });
  let serial = 0;
  const seedDraft = (task: Task, version: string, title: string, draftID = version) =>
    store.event(task.id, version, "run_stopped", { status: "completed", receipt: {
      conclusion: "已生成面经", review: { draftID, summaryTitle: title, quote: "", practice: "", feedback: "待核对" },
    } });
  const send = async (task: Task, answer: string) => {
    const url = "/api/tasks/" + task.id;
    const response = await app.inject({ method: "POST", url: url + "/runs", payload: { answer },
      headers: { host: "localhost", "idempotency-key": "save-state-" + ++serial } });
    assert.equal(response.statusCode, 202, response.body);
    const runID = response.json().id;
    for (let attempt = 0; attempt < 100; attempt++) {
      const current = store.task(task.id);
      if (current.receipt?.runID === runID && !["planning", "executing"].includes(current.status)) return current;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail("run did not finish");
  };
  try {
    const task = seedReviewTask(store);
    seedDraft(task, "byte-v1", "字节一面");
    assert.match((await send(task, "保存腾讯二面那份面经")).receipt!.conclusion, /没有匹配/);
    await send(task, "保存面经需要什么条件");
    assert.equal(store.list("workspace_review").length, 0);

    seedDraft(task, "tencent-v1", "腾讯二面", "tencent");
    const choose = await send(task, "保存为Redis底层原理一面");
    assert.equal(choose.status, "awaiting_user");
    await send(task, "我想了解这场面试");
    seedDraft(task, "tencent-v2", "腾讯二面", "tencent");
    const repeated = await send(task, "确认");
    assert.match(repeated.receipt!.conclusion, /1\. 草稿版本已失效\n2\. 字节一面/);
    assert.match((await send(task, "1")).receipt!.conclusion, /版本已失效/);
    assert.equal(store.list("workspace_review").length, 0);
    await send(task, "保存为Redis底层原理一面");
    await send(task, "你好");
    const saved = await send(task, "2");
    assert.equal(saved.receipt?.savedReviewID, "byte-v1");
    assert.equal(store.get<ReviewMemory>("workspace_review", "byte-v1")?.title, "Redis底层原理一面");

    const partial = seedReviewTask(store, "partial");
    seedDraft(partial, "partial-v1", "默认标题");
    assert.equal((await send(partial, "先落盘这一部分")).status, "awaiting_user");
    await send(partial, "我想了解这场面试");
    assert.equal(store.get("workspace_review", "partial-v1"), undefined);
    assert.equal((await send(partial, "确认")).receipt?.savedReviewID, "partial-v1");

    const cancelled = seedReviewTask(store, "cancelled-save");
    seedDraft(cancelled, "pending-v1", "默认标题");
    assert.equal((await send(cancelled, "先落盘这一部分")).status, "awaiting_user");
    const pending = store.get<Record<string, unknown>>("review_pending", cancelled.id);
    store.put("review_pending", { ...pending, id: cancelled.id, reviewAppendFrom: "pending-v1" });
    assert.match((await send(cancelled, "先不要保存这份")).receipt!.conclusion, /已取消保存/);
    const afterCancel = store.get<Record<string, unknown>>("review_pending", cancelled.id);
    assert.equal(afterCancel?.reviewAppendFrom, "pending-v1");
    assert.equal(afterCancel?.reviewSaveTitleFor, undefined);
    await send(cancelled, "确认");
    assert.equal(store.get("workspace_review", "pending-v1"), undefined);
  } finally { await app.close(); store.close(); }
});

test("save_interview_memory accepts polite questions, model-suggested titles, and clears review_pending", async () => {
  const store = new Store(":memory:");
  try {
    const task = seedReviewTask(store);
    store.event(task.id, "draft-run-1", "run_stopped", {
      status: "completed",
      receipt: {
        runID: "draft-run-1",
        conclusion: "已整理出 1 个问题组。",
        citations: [],
        gaps: [],
        review: {
          draftID: "draft-1",
          summaryTitle: "Redis 缓存面经",
          quote: "",
          feedback: "问答拆解完整",
          practice: "",
          summaryMarkdown: "### 一、Redis 缓存\n- 讲解了缓存穿透与布隆过滤器",
        },
      },
    });
    store.put("review_pending", {
      id: task.id,
      reviewSaveTitleFor: "draft-run-1",
      reviewSaveChoice: { candidateIDs: ["draft-run-1"] },
      reviewStartNew: true,
    });

    // Simulate 10 intervening chat turns after draft generation.
    for (let i = 1; i <= 10; i++) {
      store.event(task.id, "chat-run-" + i, "run_stopped", {
        status: "completed",
        receipt: { runID: "chat-run-" + i, conclusion: "普通技术追问回复 " + i, citations: [], gaps: [] },
      });
    }

    let saved: ReviewMemory | undefined;
    const tool = saveInterviewMemoryTool(
      store,
      task.id,
      "能帮我把前面那份面经落盘吗？\n顺便起个合适标题",
      (record) => { saved = record; },
    );
    const result = await tool.execute("call-1", { draftRunID: "draft-run-1", title: "字节一面 Redis 缓存复盘" }, new AbortController().signal);
    const payload = JSON.parse((result.content[0] as { text: string }).text) as { saved: boolean; title: string };
    assert.equal(payload.saved, true);
    assert.equal(payload.title, "字节一面 Redis 缓存复盘");
    assert.equal(saved?.title, "字节一面 Redis 缓存复盘");
    const pending = store.get<Record<string, unknown>>("review_pending", task.id);
    assert.equal(pending?.reviewSaveTitleFor, undefined);
    assert.equal(pending?.reviewSaveChoice, undefined);
    assert.equal(pending?.reviewStartNew, true);
  } finally {
    store.close();
  }
});

test("multi-draft disambiguation and review_pending survive intervening chat turns", async () => {
  const store = new Store(":memory:");
  try {
    const task = seedReviewTask(store, "review-task-multi");
    store.event(task.id, "draft-a", "run_stopped", {
      status: "completed",
      receipt: {
        runID: "draft-a",
        conclusion: "草稿 A",
        citations: [],
        gaps: [],
        review: {
          draftID: "draft-a",
          summaryTitle: "字节一面",
          quote: "",
          feedback: "字节一面复盘",
          practice: "",
          summaryMarkdown: "### 一、自我介绍",
          breakdown: { mode: "transcript", sourceText: "面试官：介绍下自己", groups: [{ number: 1, startIndex: 0, endIndex: 1 }], revisedFrom: undefined },
        },
      },
    });
    store.event(task.id, "draft-b", "run_stopped", {
      status: "completed",
      receipt: {
        runID: "draft-b",
        conclusion: "草稿 B",
        citations: [],
        gaps: [],
        review: {
          draftID: "draft-b",
          summaryTitle: "深信服一面",
          quote: "",
          feedback: "深信服一面复盘",
          practice: "",
          summaryMarkdown: "### 一、Pi Agent 架构",
          breakdown: { mode: "transcript", sourceText: "面试官：讲讲 Pi Agent", groups: [{ number: 1, startIndex: 0, endIndex: 1 }], revisedFrom: undefined },
        },
      },
    });

    const controller = new AbortController();
    const askChoice = await prepareReviewWorkflow({
      task, run: { id: "r1", taskID: task.id, status: "planning", createdAt: "2026-12-10T01:01:00.000Z", configuration: "x" },
      answer: "请把面经落盘", store, git: undefined as never, signal: controller.signal, event() {},
    });
    assert.ok(askChoice && askChoice.status === "awaiting_user");
    assert.match(askChoice.receipt.conclusion, /1\. 深信服一面/);
    assert.match(askChoice.receipt.conclusion, /2\. 字节一面/);
    askChoice.commit?.();

    // Intervening ordinary question in review dot should not wipe review_pending.
    const prepared = await interviewReview.prepare({
      task: { ...task, receipt: askChoice.receipt },
      run: { id: "r2", taskID: task.id, status: "planning", createdAt: "2026-12-10T01:02:00.000Z", configuration: "x" },
      answer: "Pi Agent 的优点是什么？",
      store, git: undefined as never, signal: controller.signal, event() {},
    });
    assert.ok(!("status" in prepared));
    assert.ok(store.get<{ reviewSaveChoice?: { candidateIDs: string[] } }>("review_pending", task.id)?.reviewSaveChoice);

    const picked = await prepareReviewWorkflow({
      task, run: { id: "r3", taskID: task.id, status: "planning", createdAt: "2026-12-10T01:03:00.000Z", configuration: "x" },
      answer: "2", store, git: undefined as never, signal: controller.signal, event() {},
    });
    assert.ok(picked && picked.status === "completed");
    picked.commit?.();
    assert.equal(picked.receipt.savedReviewID, "draft-a");
    assert.equal(store.get<ReviewMemory>("workspace_review", "draft-a")?.title, "字节一面");
  } finally {
    store.close();
  }
});

test("routeGroupMessage routes review save/lookup intents and keeps pending draft continuity", async () => {
  const members = [
    { id: "resume", name: "简历", role: "撰写简历" },
    { id: "review", name: "复盘", role: "复盘面试" },
    { id: "zhuma", name: "筑码", role: "源码查证" },
  ];
  assert.deepEqual(
    await routeGroupMessage("帮我把面经落盘", members, { ownerId: "resume", status: "completed", topic: "简历", recent: [] }),
    { action: "new_task", ownerId: "review" },
  );
  assert.deepEqual(
    await routeGroupMessage("查一下已收录的面经", members, { ownerId: "zhuma", status: "completed", topic: "源码", recent: [] }),
    { action: "new_task", ownerId: "review" },
  );
  assert.deepEqual(
    await routeGroupMessage("确认", members, {
      ownerId: "review", status: "completed", topic: "面经复盘", recent: [], hasPendingReviewDraft: true,
    }),
    { action: "continue", ownerId: "review" },
  );
  assert.deepEqual(
    await routeGroupMessage("能帮我把前面那份复盘存下来吗？", members, {
      ownerId: "review", status: "completed", topic: "面经复盘", recent: [], hasPendingReviewDraft: true,
    }),
    { action: "continue", ownerId: "review" },
  );
});

test("multi-token search, relevance ranking, searchTerms on quote, and relaxed fast path work together", async () => {
  const store = new Store(":memory:");
  try {
    const task = seedReviewTask(store, "review-task-search");
    const makeReview = (id: string, title: string, quote: string, summaryMarkdown: string) =>
      saveReviewMemory(store, {
        id,
        taskID: task.id,
        title,
        reviewedAt: "2026-12-10T01:00:00.000Z",
        review: {
          quote,
          feedback: summaryMarkdown,
          practice: "",
          summaryMarkdown,
          segments: [{ kind: "question", quote, analysis: "问答分析" }],
        },
      }, title);

    // Insert 4 records: best multi-token match ("字节一面") is inserted FIRST (lowest rowid, would be last in DESC order).
    const best = makeReview("rev-best", "字节跳动后端一面", "面试官问到了布隆过滤器拦截缓存穿透", "### 一、Redis 缓存与集群架构\n使用 Redis 解决热点缓存问题。");
    makeReview("rev-2", "美团一面", "MySQL 索引", "### 一、MySQL\nB+ 树索引与事务隔离。");
    makeReview("rev-3", "腾讯一面", "Redis 基础", "### 一、Redis\n持久化 RDB 与 AOF。");
    makeReview("rev-4", "阿里一面", "缓存设计", "### 一、本地缓存\nCaffeine 缓存淘汰策略。");

    assert.equal(best.review.quote, "");
    assert.ok(best.searchTerms?.some((t) => /布隆过滤器/.test(t)));

    // 1. Non-contiguous multi-token query across title + body + searchTerms.
    assert.ok(scoreReviewMemory(best, "字节 Redis 缓存") > 0);
    assert.ok(scoreReviewMemory(best, "布隆过滤器 缓存") > 0);

    // 2. search_memory ranks best match #1 ahead of later-inserted records when slicing top 3.
    const refs: ReviewMemoryReference[] = [];
    const tool = searchMemory(store, task, (ref) => refs.push(ref));
    const toolResult = await tool.execute("s1", { query: "字节 Redis 缓存" }, new AbortController().signal);
    const hits = JSON.parse((toolResult.content[0] as { text: string }).text) as Array<{ id: string }>;
    assert.equal(hits[0]?.id, "rev-best");

    // 3. Relaxed fast path handles follow-up lookup without trailing "面经".
    const fastRefs: ReviewMemoryReference[] = [];
    const reply = lookupSavedInterviewReviews(store, "再查一下 Redis", fastRefs);
    assert.ok(reply && /找到/.test(reply));
    assert.ok(fastRefs.some(({ id }) => id === "rev-best"));

    // 4. Ordinary technical questions not in saved reviews still fall back to chat.
    assert.equal(lookupSavedInterviewReviews(store, "查一下 Redis 为什么单线程？", []), undefined);
    assert.equal(lookupSavedInterviewReviews(store, "查一下不存在的量子计算框架", []), undefined);
  } finally {
    store.close();
  }
});

test("search_memory pages past the first three reviews in stable rank order", async () => {
  const store = new Store(":memory:");
  try {
    const task = seedReviewTask(store, "review-search-pagination");
    const longText = "涉及事件游标恢复。".repeat(400);
    for (const id of ["fourth", "third", "second", "first"]) {
      saveReviewMemory(store, {
        id, taskID: task.id, title: "故障恢复面经 " + id, reviewedAt: task.createdAt,
        review: { quote: "", practice: "", feedback: longText, summaryMarkdown: longText },
      }, "故障恢复面经 " + id);
    }
    const references: string[] = [];
    const search = searchMemory(store, task, ({ id }) => references.push(id));
    async function find(query: string, page?: { offset: number; limit: number }) {
      const result = await search.execute("search", { query, ...page });
      const content = result.content[0];
      assert.equal(content?.type, "text");
      return JSON.parse(content.text) as { id: string; feedback: string; summaryPreview: string }[];
    }
    const first = await find("事件游标");
    assert.deepEqual(first.map(({ id }) => id), ["first", "second", "third"]);
    const next = await find("事件游标", { offset: 3, limit: 3 });
    assert.deepEqual(next.map(({ id }) => id), ["fourth"]);
    assert.deepEqual(references, ["first", "second", "third", "fourth"]);
    assert.ok([...first, ...next].every(hit => hit.feedback.length <= 240 && hit.summaryPreview.length <= 400));
    assert.deepEqual(await find("事件游标", { offset: 6, limit: 3 }), []);
    assert.deepEqual(await find("没有命中的关键词", { offset: 0, limit: 3 }), []);
    assert.deepEqual(await find("事件游标", { offset: -1, limit: 3 }), []);
    assert.deepEqual(await find("事件游标", { offset: 0, limit: 11 }), []);
  } finally {
    store.close();
  }
});

test("only explicit requests save after a long detour, including legacy prose", async () => {
  for (const text of ["不要保存", "怎么保存面经", "如果帮我落盘会怎样", "保存了吗？", "保存的原理是什么", "好的"])
    assert.equal(requestsReviewSave(text), false, text);
  const store = new Store(":memory:");
  try {
    for (const structured of [true, false]) {
      const id = structured ? "structured" : "legacy";
      const task = seedReviewTask(store, id);
      store.event(id, id, "run_stopped", { status: "completed", receipt: {
        conclusion: "# 字节一面\n## Q1：缓存\n- 历史回答：Redis",
        review: structured ? { draftID: id, summaryTitle: "字节一面", quote: "", practice: "", feedback: "Redis" } : undefined,
      } });
      for (let i = 0; i < 15; i++) store.event(id, id+i, "run_stopped", {
        status: "completed", receipt: { conclusion: "普通追问" },
      });
      const ask = (answer: string) => prepareReviewWorkflow({
        task, store, answer, git: undefined as never, signal: new AbortController().signal, event() {},
        run: { id: "run", taskID: id, status: "planning", createdAt: task.createdAt, configuration: "test" },
      });
      assert.equal((await ask("确认"))?.receipt.savedReviewID, undefined);
      const save = await ask("能帮我把前面那份面经落盘吗？");
      assert.equal(save?.receipt.savedReviewID, id);
      save?.commit?.();
      assert.equal(store.get<ReviewMemory>("workspace_review", id)?.title, "字节一面");
    }
  } finally { store.close(); }
});

test("group route binds the original task after owner changes and excludes other groups", async () => {
  const store = new Store(":memory:");
  const app = createApp({ store, git: new GitWorkspace() });
  let n = 0;
  const post = async (url: string, payload: object) => {
    const response = await app.inject({ method: "POST", url, payload,
      headers: { host: "127.0.0.1", "idempotency-key": "review-route-" + ++n } });
    assert.ok(response.statusCode < 300, response.body);
    return response.json();
  };
  try {
    const group = await post("/api/groups", { name: "求职", memberIDs: ["resume", "review"] });
    const other = await post("/api/tasks", { mode: "resume", groupID: group.id, prompt: "简历" });
    for (const id of ["original", "unrelated"]) {
      const task = seedReviewTask(store, id);
      store.saveTask({ ...task, groupID: id === "original" ? group.id : "another" });
      store.event(id, id, "run_stopped", { status: "completed", receipt: { conclusion: "草稿",
        review: { summaryTitle: "字节一面", quote: "", practice: "", feedback: "Redis" } } });
    }
    for (const message of ["落盘面经", "搜索 Redis 面经"]) {
      const route = await post("/api/groups/" + group.id + "/route", { message, taskID: other.id });
      assert.equal(route.action, "continue");
      assert.equal(route.taskID, "original");
      assert.equal(store.require<{taskID: string}>("group_turn", route.turnID).taskID, "original");
    }
    const bar = await app.inject({ method: "GET", url: "/api/tasks/original/review-drafts", headers: { host: "127.0.0.1" } });
    assert.deepEqual(bar.json().candidates, [{ id: "original", title: "字节一面", groups: 0 }]);
  } finally { await app.close(); store.close(); }
});
