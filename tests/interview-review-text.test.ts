import assert from "node:assert/strict";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";
import { buildTextDraft, validateTextDraft } from "../src/agents/interview-review/text-structure.js";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import { fixtureModel } from "../src/infra/model.js";
import { createApp } from "../src/server.js";
import { readInterviewMemory, searchMemory } from "../src/tools/search-memory.js";
import { breakDownInterview, groupInterviewSegments } from "../src/agents/interview-review/breakdown.js";

test("confirming a continued prose review persists the complete draft after reopening the database", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "personal-dot-review-"));
  const database = join(directory, "review.sqlite");
  t.after(async () => {
    for (const suffix of ["", "-wal", "-shm"]) await rm(database + suffix, { force: true });
    await rmdir(directory);
  });
  let store = new Store(database);
  const fixture = fixtureModel({ dotID: "review" } as Parameters<typeof fixtureModel>[0]);
  let modelCalls = 0;
  const openApp = (activeStore: Store) => createApp({ store: activeStore, git: new GitWorkspace(), model: {
    ...fixture,
    streamFn: (...args) => { modelCalls++; return fixture.streamFn(...args); },
  } });
  let app = openApp(store);
  let serial = 0;
  const post = (url: string, payload: object) => app.inject({
    method: "POST", url, payload, headers: {
      host: "localhost", "content-type": "application/json", "idempotency-key": "confirm-review-" + ++serial,
    },
  });
  try {
    const created = await post("/api/tasks", { mode: "review", prompt: "整理一份可以落盘的面经" });
    assert.equal(created.statusCode, 200);
    const task = created.json();
    store.event(task.id, "first-part", "run_stopped", { status: "completed", receipt: {
      conclusion: "## 完整落盘稿\n\n### 一、项目范围\n历史回答：负责索引。\n\n### 二、故障恢复\n截断",
    } });
    store.event(task.id, "confirmed-draft", "run_stopped", { status: "completed", receipt: {
      conclusion: "补上后半段。\n\n### 二、故障恢复\n历史回答：从事件游标重放。\n\n---\n\n最后确认：标题用「复盘样例」（两组），落盘吗？回「确认」我就写入。",
    } });
    for (let retry = 0; retry < 2; retry++) {
      const result = await post("/api/tasks/" + task.id + "/runs", { answer: "确认" });
      assert.equal(result.statusCode, 202, result.body);
      for (let i = 0; i < 50 && store.task(task.id).status !== "completed"; i++) await delay(10);
      assert.equal(store.task(task.id).receipt?.savedReviewID, "confirmed-draft");
      if (retry === 0) {
        await app.close();
        store.close();
        store = new Store(database);
        app = openApp(store);
        const reopened = await app.inject({ url: "/api/workspace-memory/review", headers: { host: "localhost" } });
        assert.equal(reopened.statusCode, 200, reopened.body);
        const { saved } = reopened.json();
        assert.equal(saved.length, 1);
        assert.equal(saved[0].title, "复盘样例");
        assert.equal(saved[0].taskID, task.id);
        assert.equal(saved[0].review.summaryMarkdown, "### 一、项目范围\n历史回答：负责索引。\n\n### 二、故障恢复\n历史回答：从事件游标重放。");
      }
    }
    assert.equal(modelCalls, 0);
    const saved = store.list<{ review: { summaryMarkdown: string } }>("workspace_review");
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.review.summaryMarkdown, "### 一、项目范围\n历史回答：负责索引。\n\n### 二、故障恢复\n历史回答：从事件游标重放。");
  } finally {
    await app.close();
    store.close();
  }
});

test("refresh and recovery follow-ups stay with the original question", () => {
  const kinds = ["question", "answer", "follow_up", "answer", "follow_up", "answer", "question", "answer"] as const;
  assert.deepEqual(groupInterviewSegments(kinds.map((kind) => ({ kind, quote: "", analysis: "" }))), [
    { number: 1, startIndex: 0, endIndex: 6 },
    { number: 2, startIndex: 6, endIndex: 8 },
  ]);
});

test("keeps verified questions and answers when a neighboring citation cannot be located", async () => {
  const source = "刷新页面后会怎样？这里的说话人待确认。我会重新读取历史。";
  const fixture = fixtureModel({ dotID: "review" } as Parameters<typeof fixtureModel>[0]);
  const { review, gaps } = await breakDownInterview(source, {
    ...fixture,
    streamFn(model, context) {
      const stream = createAssistantMessageEventStream();
      const fill = getCurrentTools(context.messages)[0]?.name === "record_missing_assessments";
      stream.push({ type: "done", reason: "toolUse", message: {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: "toolUse",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: fill ? [{ type: "toolCall", id: "assess", name: "record_missing_assessments",
          arguments: { assessments: [
            { answerIndex: 0, assessment: { direction: "无关", correctness: "uncertain", reason: "不是回答", gaps: [] } },
            { answerIndex: 2, assessment: { direction: "提到了历史", correctness: "partial",
              reason: "重读历史不能保证续流。", gaps: ["区分回显和续流"] } },
          ] } }] : [{ type: "toolCall", id: "extract", name: "record_interview_segments",
          arguments: { segments: [
            { kind: "question", startQuote: "刷新页面后会怎样？", endQuote: "刷新页面后会怎样？", analysis: "刷新后的表现？" },
            { kind: "follow_up", startQuote: "不在原文", endQuote: "不在原文", analysis: "无法核对的追问" },
            { kind: "answer", startQuote: "我会重新读取历史。", endQuote: "我会重新读取历史。", analysis: "重读历史。" },
          ] } }],
      } });
      return stream;
    },
  }, AbortSignal.timeout(5000),
  { source: "provider", requests: 0, reportedRequests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
  20_000, () => {});
  assert.equal(review.breakdown.mode, "partial");
  assert.deepEqual(review.segments.map(({ kind, quote }) => [kind, quote]), [
    ["question", "刷新页面后会怎样？"], ["other", "这里的说话人待确认。"], ["answer", "我会重新读取历史。"],
  ]);
  assert.match(gaps[0]!, /1 条引文无法按顺序定位/);
  assert.equal(gaps.length, 1);
  assert.equal(review.segments[0]?.assessment, undefined);
  assert.equal(review.segments[2]?.assessment?.correctness, "partial");
});

test("text draft keeps source spans and links a follow-up tree", () => {
  const source = "面试官：如果请求成功但响应超时，你怎么避免重复写入？我：我会做重试。面试官：只做重试还不够，幂等键放在哪里？我：这里我没有想清楚。";
  const draft = buildTextDraft(source);
  const questions = draft.units.filter((unit) => ["main_question", "follow_up"].includes(unit.type));
  assert.equal(questions.length, 2);
  assert.equal(questions[1]?.parentUnitID, questions[0]?.unitID);
  assert.ok(draft.relations.some((relation) => relation.type === "answered_by"));
  assert.ok(draft.relations.some((relation) => relation.type === "admission_gap"));
  assert.deepEqual(validateTextDraft(draft), []);
  for (const unit of draft.units)
    assert.equal(source.slice(unit.rawStart, unit.rawEnd).trim(), unit.text);
});

test("ambiguous text is surfaced for confirmation instead of being silently committed", () => {
  const draft = buildTextDraft("嗯然后这个项目大概就是这样。对。\n\n你确定吗？");
  assert.ok(draft.unresolved.length > 0);
  assert.ok(draft.units.some((unit) => unit.needsConfirmation));
  assert.equal(draft.units.at(-1)?.type, "challenge");
});

test("long review is split across model requests and only enters memory after named save", async () => {
  const source = Array.from({ length: 60 }, (_, i) =>
    `问题${i + 1}，你说的任务状态怎么恢复？我当时只恢复历史记录，没处理进行中的结果。后来把任务记录和对话记录分开，页面刷新以后分别加载。`,
  ).join("");
  const store = new Store(":memory:");
  const fixture = fixtureModel({ dotID: "review" } as Parameters<typeof fixtureModel>[0]);
  const modelChunks: string[] = [];
  const app = createApp({
    store, git: new GitWorkspace(), model: fixture, dotModels: new Map([["review", {
      ...fixture,
      model: { ...fixture.model, id: "review-pro" },
      streamFn(model, context) {
        const last = context.messages.at(-1);
        assert.equal(last?.role, "user");
        const payload = JSON.parse(last.content as string);
        const toolName = getCurrentTools(context.messages)[0]?.name;
        const grading = toolName === "record_missing_assessments";
        const text = grading ? "" : payload.text as string;
        if (grading) {
          assert.ok(Array.isArray(payload));
          assert.ok(payload.every((item) => item.question && item.answer === "只恢复了历史记录。"));
        } else {
          assert.equal(toolName, "record_interview_segments");
          assert.ok(text.length <= 2400);
          modelChunks.push(text);
        }
        const stream = createAssistantMessageEventStream();
        const quote = text.slice(0, 12);
        const answer = text.slice(-9);
        stream.push({ type: "done", reason: "toolUse", message: {
          role: "assistant", api: model.api, provider: model.provider, model: model.id,
          timestamp: Date.now(), stopReason: "toolUse",
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          content: grading ? [{ type: "toolCall", id: "grade", name: "record_missing_assessments",
            arguments: { assessments: payload.map(({ answerIndex }: { answerIndex: number }) => ({
              answerIndex,
              assessment: { direction: "考虑到了历史消息", correctness: "partial",
                reason: "历史记录不能证明运行中的任务能续接。", gaps: ["缺少事件游标。"], keyLoss: true },
            })) } }] : [{ type: "toolCall", id: "extract", name: "record_interview_segments",
            arguments: { segments: [
              { kind: "question", startQuote: quote, endQuote: quote,
                analysis: payload.revisionInstruction ? "刷新后如何恢复状态？" : "任务状态如何恢复？" },
              { kind: "answer", startQuote: answer, endQuote: answer, analysis: "只恢复了历史记录。" },
            ] } }],
        } });
        return stream;
      },
    }]]),
  });
  const headers = { host: "localhost", "content-type": "application/json" };
  let serial = 0;
  const post = (url: string, payload: object) => app.inject({
    method: "POST", url, payload, headers: { ...headers, "idempotency-key": "interview-" + ++serial },
  });
  const get = (url: string) => app.inject({ url, headers });
  async function waitForRun(taskURL: string) {
    let current = (await get(taskURL)).json();
    for (let attempt = 0; attempt < 100 && ["planning", "executing"].includes(current.task.status); attempt++) {
      await delay(10);
      current = (await get(taskURL)).json();
    }
    assert.equal(current.task.status, "completed", JSON.stringify(current.run));
    return current;
  }
  try {
    const created = await post("/api/tasks", { mode: "review", prompt: source });
    assert.equal(created.statusCode, 200, created.body);
    const task = created.json();
    const taskURL = "/api/tasks/" + task.id;
    assert.match((await get(taskURL + "/context")).json().destination.label, /review-pro/);
    const started = await post(taskURL + "/runs", {});
    assert.equal(started.statusCode, 202, started.body);
    const current = await waitForRun(taskURL);
    const { review, runID } = current.task.receipt;
    assert.equal(review.breakdown.mode, "model");
    assert.equal(review.breakdown.sourceText, source);
    assert.ok(modelChunks.length > 1);
    assert.equal(modelChunks.join(""), source);
    for (const segment of review.segments)
      assert.equal(source.slice(segment.start, segment.end), segment.quote);

    modelChunks.length = 0;
    const regeneratedRun = await post(taskURL + "/runs", { answer: "都不对，先重新生成一份面试分析复盘总结给我看看" });
    assert.equal(regeneratedRun.statusCode, 202, regeneratedRun.body);
    const { task: { receipt: regenerated } } = await waitForRun(taskURL);
    assert.equal(modelChunks.join(""), source);
    assert.equal(regenerated.review.summaryMarkdown, review.summaryMarkdown);

    const revisedRun = await post(taskURL + "/runs", { answer: "修改 No.2 问题组，点明是在刷新以后" });
    assert.equal(revisedRun.statusCode, 202, revisedRun.body);
    const { task: { receipt: revised } } = await waitForRun(taskURL);
    assert.equal(revised.review.breakdown.revisedFrom, regenerated.runID);
    assert.equal(revised.review.segments[revised.review.breakdown.groups[1].startIndex].analysis, "刷新后如何恢复状态？");
    assert.deepEqual(revised.review.segments[0], review.segments[0]);

    const memoryURL = "/api/workspace-memory/review";
    const otherSession = await post("/api/tasks", { mode: "review", prompt: "复盘历史面经" });
    const search = searchMemory(store, otherSession.json());
    assert.equal((await get(memoryURL)).json().saved.length, 0);
    assert.deepEqual((await search.execute("search", { query: "任务状态" })).content,
      [{ type: "text", text: "[]" }]);
    const input = { taskID: task.id, title: "深信服二面面经", interviewDate: "2026-12-05", notes: "状态恢复" };
    assert.equal((await post(memoryURL + "/" + runID, { ...input, interviewDate: "2026-02-30" })).statusCode, 400);
    const saved = await post(memoryURL + "/" + revised.runID, input);
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().review.breakdown.sourceText, undefined);
    assert.equal(saved.json().review.quote, "");
    const savedMarkdown = saved.json().review.summaryMarkdown;
    assert.equal(savedMarkdown, revised.review.summaryMarkdown);
    assert.ok(savedMarkdown.includes([
      "### 二、刷新后如何恢复状态？（关键失分点）",
      "**Q：刷新后如何恢复状态？**",
      "- 历史回答：只恢复了历史记录。",
      "- 复盘建议：部分正确。 历史记录不能证明运行中的任务能续接。 考虑到了历史消息 缺少事件游标。",
    ].join("\n")));
    assert.equal((await get(memoryURL)).json().saved[0].review.summaryMarkdown, savedMarkdown);
    assert.ok(saved.json().review.segments.every(({ quote, start, end }: { quote: string; start?: number; end?: number }) =>
      !quote && start === undefined && end === undefined));
    assert.equal((await get(memoryURL)).json().saved[0].notes, input.notes);
    const result = await search.execute("search", { query: input.title });
    const content = result.content[0];
    assert.equal(content?.type, "text");
    if (content?.type !== "text") assert.fail("missing memory search result");
    const [hit] = JSON.parse(content.text);
    assert.equal(hit.interviewDate, input.interviewDate);
    assert.equal(hit.segments[0].analysis, "任务状态如何恢复？");
    const groupResult = (await readInterviewMemory(store).execute("group", {
      memoryID: revised.runID, groupNumber: 2,
    })).content[0];
    assert.equal(groupResult?.type, "text");
    if (groupResult?.type !== "text") assert.fail("missing question group");
    assert.equal(JSON.parse(groupResult.text).segments[0].analysis, "刷新后如何恢复状态？");
    const savedAnswer = JSON.parse(groupResult.text).segments[1];
    assert.equal(savedAnswer.analysis, "只恢复了历史记录。");
    assert.equal(savedAnswer.assessment.correctness, "partial");
    assert.deepEqual(savedAnswer.assessment.gaps, ["缺少事件游标。"]);

    const dismissURL = memoryURL + "/" + runID + "/dismiss";
    const beforeDismissal = (await get(memoryURL)).json();
    assert.ok(beforeDismissal.candidates.some(({ id }: { id: string }) => id === runID));
    assert.equal((await post(dismissURL, { taskID: otherSession.json().id })).statusCode, 404);
    assert.equal((await post(dismissURL, { taskID: task.id })).statusCode, 200);
    const afterDismissal = (await get(memoryURL)).json();
    assert.ok(!afterDismissal.candidates.some(({ id }: { id: string }) => id === runID));
    assert.deepEqual(afterDismissal.saved, beforeDismissal.saved);
    assert.ok(store.reviewCandidates(task.id).some(({ id }) => id === runID));
    assert.equal((await post(memoryURL + "/" + revised.runID + "/dismiss", { taskID: task.id })).statusCode, 409);
  } finally {
    await app.close();
    store.close();
  }
});
