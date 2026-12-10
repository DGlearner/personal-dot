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
import { appendInterviewReview, breakDownInterview, groupInterviewSegments } from "../src/agents/interview-review/breakdown.js";
import { withInterviewReviewFormat } from "../src/agents/interview-review/format-review.js";
import { collectNamedReviewDraft, namedReviewSave } from "../src/agents/interview-review/memory.js";

test("named save requests recover the numbered draft behind a directory reply", () => {
  const request = namedReviewSave("可以，帮我把上面这份三组落盘一下，然后名字写成“后端实习一面”");
  assert.deepEqual(request, { title: "后端实习一面", count: 3 });
  const replies = [
    { id: "directory", reviewedAt: "", conclusion: "一、介绍\n二、索引\n三、反问" },
    { id: "continuation", reviewedAt: "", conclusion: "末尾被截断了，接着补完：\n\n---\n\n## 三、反问\n**Q：项目怎么分工？**\n- 面试官答复：按模块分。" },
    { id: "body", reviewedAt: "", conclusion: "## 一、介绍\n**Q：你负责什么？**\n- 历史回答：负责检索。\n\n## 二、索引\n**Q：为什么用索引？**\n- 历史回答：为了支持" },
  ];
  const draft = collectNamedReviewDraft("session", replies, request!.title, request!.count);
  assert.equal(draft?.id, "continuation");
  assert.equal(draft?.title, "后端实习一面");
  assert.equal(draft?.review.summaryMarkdown?.match(/^### /gm)?.length, 3);
  assert.match(draft?.review.summaryMarkdown ?? "", /此组原回复末尾截断/);
  assert.equal(collectNamedReviewDraft("session", replies, request!.title, 4), undefined);
});
import { formatInterviewReview } from "../src/agents/interview-review/format-review.js";

test("review chat keeps conversation context when switching between ordinary questions and transcript review", async () => {
  const store = new Store(":memory:");
  const fixture = fixtureModel({ dotID: "review", mode: "review", prompt: "" } as Parameters<typeof fixtureModel>[0]);
  const questionsSeen: string[] = [];
  let previousQuestionText: string | undefined;
  let restoredQuestionText: string | undefined;
  const transcript = "面试官：如何处理缓存击穿？候选人：用互斥锁合并回源。";
  const outlineRequest = "所有问题只要按时间顺序，出现一次即可，不要重复罗列";
  const draftFollowUp = "把我刚贴的问答再做成一份可核对的题组版吧";
  const outline = "按时间顺序只保留一次：\n\n1. 缓存击穿与互斥锁\n\n需要我按这份去重后的清单重新生成面经草稿吗？确认后我出完整版。";
  let approvedOutlineSeen: string | undefined;
  const unsolicitedDraft = "### 一、普通问答\n**Q：缓存是什么？**\n- 历史回答：缓存用于复用数据。\n\n最后确认：标题用「临时稿」，落盘吗？回「确认」我就写入。";
  const app = createApp({ store, git: new GitWorkspace(), model: {
    ...fixture,
    streamFn(model, context) {
      const tools = getCurrentTools(context.messages);
      const last = context.messages.at(-1);
      assert.equal(last?.role, "user");
      const input = typeof last.content === "string" ? last.content : last.content
        .filter((part) => part.type === "text").map(({ text }) => text).join("");
      const payload = input.startsWith("{") ? JSON.parse(input) : { question: input };
      const extracting = tools.some(({ name }) => name === "record_interview_segments");
      const assessing = tools.some(({ name }) => name === "record_missing_assessments");
      if (extracting) {
        assert.equal(payload.text, transcript);
        if (payload.revisionInstruction) approvedOutlineSeen = payload.revisionInstruction;
      }
      else if (!assessing) {
        questionsSeen.push(payload.question);
        const history = JSON.stringify(context.messages.slice(0, -1));
        if (payload.question === "面试中常说的缓存击穿是什么？") previousQuestionText = input;
        if (payload.question === "那缓存穿透呢？") {
          const previousUser = context.messages.slice(0, -1).findLast(message => message.role === "user");
          assert.ok(previousUser?.role === "user");
          restoredQuestionText = typeof previousUser.content === "string" ? previousUser.content :
            previousUser.content.flatMap(part => part.type === "text" ? [part.text] : []).join("");
        }
        if (payload.question === "那互斥锁和单飞有什么区别？") assert.match(history, /已整理出 1 个问题组/);
      }
      const content = extracting
        ? [{ type: "toolCall" as const, id: "extract", name: "record_interview_segments", arguments: { segments: [
            { kind: "question", startQuote: "如何处理缓存击穿？", endQuote: "如何处理缓存击穿？", analysis: "如何处理缓存击穿？" },
            { kind: "answer", startQuote: "用互斥锁合并回源。", endQuote: "用互斥锁合并回源。", analysis: "用互斥锁合并回源。" },
          ] } }]
        : assessing
        ? [{ type: "toolCall" as const, id: "assess", name: "record_missing_assessments", arguments: { assessments: [
            { answerIndex: 1, assessment: { direction: "方向正确", correctness: "correct", reason: "避免重复回源", gaps: [] } },
          ] } }]
        : payload.question === draftFollowUp
        ? [{ type: "toolCall" as const, id: "resolve", name: "resolve_interview_request",
          arguments: { action: "draft_review", transcript } }]
        : [{ type: "text" as const, text: payload.question === "面试中常说的缓存击穿是什么？"
          ? unsolicitedDraft : payload.question === outlineRequest ? outline : "普通知识回答。" }];
      const reason = extracting || assessing || payload.question === draftFollowUp ? "toolUse" : "stop";
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason, message: {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        stopReason: reason, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, content,
      } });
      return stream;
    },
  } });
  let serial = 0;
  const post = (url: string, payload: object) => app.inject({
    method: "POST", url, payload, headers: {
      host: "localhost", "content-type": "application/json", "idempotency-key": "chat-review-switch-" + ++serial,
    },
  });
  try {
    const created = await post("/api/tasks", { mode: "review", prompt: "你好" });
    assert.equal(created.statusCode, 200, created.body);
    const task = created.json();
    async function send(answer?: string) {
      const started = await post("/api/tasks/" + task.id + "/runs", answer ? { answer } : {});
      assert.equal(started.statusCode, 202, started.body);
      for (let i = 0; i < 75 && ["planning", "executing"].includes(store.task(task.id).status); i++) await delay(10);
      return store.task(task.id);
    }
    assert.match((await send()).receipt?.conclusion ?? "", /我是复盘 Dot/);
    assert.equal((await send("面试中常说的缓存击穿是什么？")).receipt?.review, undefined);
    assert.equal((await send("那缓存穿透呢？")).receipt?.review, undefined);
    assert.ok(previousQuestionText);
    assert.equal(restoredQuestionText, previousQuestionText);
    assert.equal((await send("新面经")).receipt?.reviewStartNew, true);
    const detour = await send("面试里也会问数据库索引吗？");
    assert.equal(detour.status, "completed", JSON.stringify({ receipt: detour.receipt, questionsSeen,
      run: store.get("run", detour.runID!) }));
    assert.equal(detour.receipt?.review, undefined);
    assert.equal(detour.receipt?.reviewStartNew, true);
    const reviewed = await send(transcript);
    assert.equal(reviewed.receipt?.review?.breakdown?.groups?.length, 1);
    const followUp = await send("那互斥锁和单飞有什么区别？");
    assert.equal(followUp.status, "completed");
    assert.equal(followUp.receipt?.review, undefined);
    assert.equal(store.reviewCandidates(task.id).length, 1);
    assert.equal(store.list("workspace_review").length, 0);
    assert.deepEqual(questionsSeen, ["面试中常说的缓存击穿是什么？", "那缓存穿透呢？",
      "面试里也会问数据库索引吗？", "那互斥锁和单飞有什么区别？"]);

    assert.equal((await send(outlineRequest)).receipt?.conclusion, outline);
    const generated = await send("是的，你按照这个生成吧");
    assert.equal(approvedOutlineSeen, outline.split("\n\n").slice(0, 2).join("\n\n"));
    assert.equal(generated.receipt?.review?.breakdown?.groups?.length, 1);
    assert.equal(generated.receipt?.review?.draftID, reviewed.receipt?.review?.draftID);
    const routedDraft = await send(draftFollowUp);
    assert.equal(approvedOutlineSeen, draftFollowUp);
    assert.equal(routedDraft.receipt?.review?.draftID, reviewed.receipt?.review?.draftID);
    assert.ok(store.events(task.id, 0).some(({ type, runID, data }) =>
      runID === routedDraft.runID && type === "tool_started" && data.name === "resolve_interview_request"));
    assert.equal(store.list("workspace_review").length, 0);
    assert.ok((await send("确认")).receipt?.savedReviewID);
    assert.equal(store.list("workspace_review").length, 1);
  } finally {
    await app.close();
    store.close();
  }
});
test("review agent saves a draft via the memory tool only on the user's save request", async () => {
  const store = new Store(":memory:");
  const fixture = fixtureModel({ dotID: "review", mode: "review", prompt: "" } as Parameters<typeof fixtureModel>[0]);
  const app = createApp({ store, git: new GitWorkspace(), model: {
    ...fixture,
    streamFn(model, context) {
      assert.ok(getCurrentTools(context.messages).some(({ name }) => name === "save_interview_memory"));
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "toolUse", message: {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: "toolUse",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: [{ type: "toolCall", id: "save", name: "save_interview_memory", arguments: { draftRunID: "draft-one" } }],
      } });
      return stream;
    },
  } });
  let serial = 0;
  const post = (url: string, payload: object) => app.inject({
    method: "POST", url, payload, headers: { host: "localhost", "content-type": "application/json",
      "idempotency-key": "save-interview-tool-" + ++serial },
  });
  try {
    const created = await post("/api/tasks", { mode: "review", prompt: "复盘面试" });
    assert.equal(created.statusCode, 200, created.body);
    const task = created.json();
    const markdown = "### 一、事件恢复\n**Q：任务如何恢复？**\n- 历史回答：按事件游标恢复。";
    store.event(task.id, "draft-one", "run_stopped", { status: "completed", receipt: {
      conclusion: "已经生成面经。",
      review: { quote: "", feedback: "", practice: "", summaryTitle: "面试样例", summaryMarkdown: markdown },
    } });
    async function send(answer: string) {
      const started = await post("/api/tasks/" + task.id + "/runs", { answer });
      assert.equal(started.statusCode, 202, started.body);
      for (let i = 0; i < 100 && ["planning", "executing"].includes(store.task(task.id).status); i++) await delay(10);
    }
    store.event(task.id, "old-tools-question", "run_started", { answer: "我想看看你是否更新tool能力了" });
    store.event(task.id, "old-tools-question", "run_stopped", {
      status: "completed", receipt: { conclusion: "工具列表没有更新。" },
    });
    await send("再看看");
    assert.match(store.task(task.id).receipt?.conclusion ?? "", /save_interview_memory/);
    await send("我想看看你是否更新tool能力了");
    assert.match(store.task(task.id).receipt?.conclusion ?? "", /save_interview_memory/);
    const toolInventory = store.task(task.id).receipt?.conclusion;
    for (const question of ["你能查询到多少个tool", "现在你能查询到自己有多少个tool可调用么"]) {
      await send(question);
      assert.equal(store.task(task.id).receipt?.conclusion, toolInventory);
    }
    await send("再看看");
    assert.match(store.task(task.id).receipt?.conclusion ?? "", /save_interview_memory/);
    assert.equal(store.events(task.id, 0).filter(({ type }) => type === "model_requested").length, 0);
    await send("还有什么知识点需要补充");
    assert.equal(store.list("workspace_review").length, 0);
    await send("把这轮复盘存到工作区记忆");
    const saved = (await app.inject({ url: "/api/workspace-memory/review", headers: { host: "localhost" } })).json().saved;
    assert.equal(store.task(task.id).receipt?.savedReviewID, "draft-one");
    assert.equal(saved.length, 1);
    assert.equal(saved[0].review.summaryMarkdown, markdown);
    await send("把这轮复盘存到工作区记忆");
    assert.equal(store.list("workspace_review").length, 1);
  } finally {
    await app.close();
    store.close();
  }
});

test("confirming a continued prose review persists the complete draft after reopening the database", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "personal-dot-review-"));
  const database = join(directory, "review.sqlite");
  t.after(async () => {
    for (const suffix of ["", "-wal", "-shm", ".owner.sqlite", ".owner.sqlite-wal", ".owner.sqlite-shm"])
      await rm(database + suffix, { force: true });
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

    const legacyTask = (await post("/api/tasks", { mode: "review", prompt: "整理 HR 面" })).json();
    const body = "**面试时间**：2026.12.1 14:30\n\n## Q1 自我介绍\n- 历史回答：（留空）\n\n## Q2 到岗时间\n- 历史回答：下周一二。";
    store.event(legacyTask.id, "older-draft", "run_stopped", { status: "completed", receipt: {
      conclusion: "草稿如下。\n\n---\n\n# 测试 HR 面\n\n" + body + "\n\n---\n\ncall save_interview_memory。",
    } });
    store.event(legacyTask.id, "old-confirm", "run_stopped", { status: "completed", receipt: {
      conclusion: "现在执行保存。",
    } });
    const started = await post("/api/tasks/" + legacyTask.id + "/runs", { answer: "可以执行保存了" });
    assert.equal(started.statusCode, 202, started.body);
    for (let i = 0; i < 50 && store.task(legacyTask.id).status !== "completed"; i++) await delay(10);
    assert.equal(store.task(legacyTask.id).receipt?.savedReviewID, "older-draft");
    const recovered = store.get<{ interviewDate: string; review: { summaryMarkdown: string } }>("workspace_review", "older-draft");
    assert.equal(recovered?.interviewDate, "2026-12-01");
    assert.equal(recovered?.review.summaryMarkdown, body);

    const newTitle = "广州万维视景科技智能体开发一面（实习）";
    const displayedDraft = "### 一、自我介绍\n**Q：请做一下自我介绍。**\n- **历史回答**：负责检索模块。\n\n" +
      "### 二、任务恢复\n**Q（追问）：刷新后怎么恢复？**\n- **历史回答**：从事件游标重放。";
    for (const useTitlePrompt of [true, false]) {
      const namedTask = (await post("/api/tasks", { mode: "review", prompt: "整理面试稿" })).json();
      const draftRunID = useTitlePrompt ? "partial-draft" : "direct-named-draft";
      store.event(namedTask.id, draftRunID, "run_stopped", { status: "completed", receipt: {
        conclusion: displayedDraft + "\n\n---\n\n给个标题我就直接收录。",
      } });
      const url = "/api/tasks/" + namedTask.id + "/runs";
      if (useTitlePrompt) {
        const startSave = await post(url, { answer: "先落盘这一部分内容，我再给你后半部分的" });
        assert.equal(startSave.statusCode, 202, startSave.body);
        for (let i = 0; i < 50 && store.task(namedTask.id).status !== "awaiting_user"; i++) await delay(10);
        assert.match(store.task(namedTask.id).receipt?.conclusion ?? "", /请回复要保存的面经标题/);
        assert.equal(store.get("workspace_review", draftRunID), undefined);
      }
      const named = await post(url, { answer: useTitlePrompt ? newTitle : "保存为" + newTitle });
      assert.equal(named.statusCode, 202, named.body);
      for (let i = 0; i < 50 && store.task(namedTask.id).status !== "completed"; i++) await delay(10);
      assert.equal(store.task(namedTask.id).receipt?.savedReviewID, draftRunID);
      const saved = store.get<{ title: string; review: { summaryMarkdown: string } }>("workspace_review", draftRunID);
      assert.equal(saved?.title, newTitle);
      assert.equal(saved?.review.summaryMarkdown, displayedDraft.replaceAll("**历史回答**", "历史回答"));
    }

    const screenshotTask = (await post("/api/tasks", { mode: "review", prompt: "整理这场面试" })).json();
    const boldHeadings = displayedDraft.replace(/^### (.*)$/gm, "**$1**");
    store.event(screenshotTask.id, "bold-draft", "run_stopped", { status: "completed", receipt: {
      conclusion: "### 面试转写复盘\n\n" + boldHeadings +
        "\n\n确认无误后回复「保存，标题：" + newTitle + "」，我再落盘。",
    } });
    store.event(screenshotTask.id, "previous-failure", "run_stopped", { status: "completed", receipt: {
      conclusion: "落盘没有成功。请用一句完整的保存指令再发一次。",
    } });
    const retry = await post("/api/tasks/" + screenshotTask.id + "/runs", { answer: "先帮我落盘这份" });
    assert.equal(retry.statusCode, 202, retry.body);
    for (let i = 0; i < 50 && store.task(screenshotTask.id).status !== "completed"; i++) await delay(10);
    assert.equal(store.task(screenshotTask.id).receipt?.savedReviewID, "bold-draft");
    const screenshotSaved = store.get<{ title: string; review: { summaryMarkdown: string } }>("workspace_review", "bold-draft");
    assert.equal(screenshotSaved?.title, newTitle);
    assert.equal(screenshotSaved?.review.summaryMarkdown, displayedDraft.replaceAll("**历史回答**", "历史回答"));
    assert.equal(modelCalls, 0);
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

test("supplementing an older prose review starts at its next group number", () => {
  const original = "### 一、数据恢复\n\n**Q：怎样恢复数据？**\n- 历史回答：从日志重放。";
  const segments = [{ kind: "question" as const, quote: "怎样避免重复提交？", analysis: "怎样避免重复提交？", topic: "幂等性" }];
  const supplement = {
    quote: "", feedback: "", practice: "", segments,
    breakdown: { sourceText: "怎样避免重复提交？", mode: "model" as const, groups: groupInterviewSegments(segments) },
  };
  const combined = appendInterviewReview({ quote: "", feedback: "", practice: "", summaryMarkdown: original }, supplement, "original");
  assert.equal(combined.breakdown?.groups?.[0]?.number, 2);
  assert.ok(combined.summaryMarkdown?.startsWith(original + "\n\n### 二、幂等性"));
  assert.equal(withInterviewReviewFormat(combined).summaryMarkdown, combined.summaryMarkdown);
});

test("legacy question summaries use a topic heading and keep reported answers out of the question", () => {
  const segments = [
    { kind: "question", quote: "", analysis: "面试官询问论文进展，候选人回答已投出等结果。" },
    { kind: "question", quote: "", analysis: "对可实习的周期有什么预期？", topic: "实习时间安排" },
  ] as const;
  const markdown = formatInterviewReview([...segments], groupInterviewSegments([...segments]));
  assert.match(markdown, /### 一、论文进展\n\*\*Q：面试官询问论文进展\*\*/);
  assert.match(markdown, /### 二、实习时间安排\n\*\*Q：对可实习的周期有什么预期？\*\*/);
  assert.ok(!markdown.includes("已投出等结果"));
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

test("long review is split across model requests and only enters memory after named save", async (t) => {
  const source = Array.from({ length: 60 }, (_, i) =>
    `问题${i + 1}，你说的任务状态怎么恢复？我当时只恢复历史记录，没处理进行中的结果。后来把任务记录和对话记录分开，页面刷新以后分别加载。`,
  ).join("");
  const directory = await mkdtemp(join(tmpdir(), "personal-dot-review-versions-"));
  const database = join(directory, "review.sqlite");
  t.after(async () => {
    for (const suffix of ["", "-wal", "-shm", ".owner.sqlite", ".owner.sqlite-wal", ".owner.sqlite-shm"])
      await rm(database + suffix, { force: true });
    await rmdir(directory);
  });
  let store = new Store(database);
  const fixture = fixtureModel({ dotID: "review" } as Parameters<typeof fixtureModel>[0]);
  const modelChunks: string[] = [];
  const openApp = (activeStore: Store) => createApp({
    store: activeStore, git: new GitWorkspace(), model: fixture, dotModels: new Map([["review", {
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
                analysis: payload.revisionInstruction ? "刷新后如何恢复状态？" : "任务状态如何恢复？",
                topic: payload.revisionInstruction ? "页面刷新与任务恢复" : "任务状态恢复" },
              { kind: "answer", startQuote: answer, endQuote: answer, analysis: "只恢复了历史记录。" },
            ] } }],
        } });
        return stream;
      },
    }]]),
  });
  let app = openApp(store);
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
    const progress = (await get(taskURL + "/events")).json().filter(({ type }: { type: string }) => type === "model_requested");
    assert.ok(progress.some(({ data }: { data: { phase: string; start?: number } }) => data.phase === "extract" && data.start === 1));
    assert.ok(progress.some(({ data }: { data: { phase: string; batch?: number } }) => data.phase === "assess" && data.batch === 1));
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
    assert.deepEqual((await get(memoryURL)).json().candidates.map(({ id }: { id: string }) => id), [revised.runID]);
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
      "### 二、页面刷新与任务恢复（关键失分点）",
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

    const renameSaved = memoryURL + "/" + revised.runID + "/title";
    assert.equal((await post(renameSaved, { taskID: otherSession.json().id, title: "错误会话" })).statusCode, 404);
    assert.equal((await post(renameSaved, { taskID: task.id, title: "  深信服二面复盘  " })).statusCode, 200);
    const renamed = (await get(memoryURL)).json().saved.find(({ id }: { id: string }) => id === revised.runID);
    assert.equal(renamed.title, "深信服二面复盘");
    assert.equal(renamed.savedAt, saved.json().savedAt);
    assert.equal(renamed.review.summaryMarkdown, savedMarkdown);

    const renameCandidate = memoryURL + "/" + runID + "/title";
    assert.equal((await post(renameCandidate, { taskID: task.id, title: "初稿面经" })).statusCode, 200);
    const renamedCandidate = store.reviewCandidates(task.id).find(({ id }) => id === runID);
    assert.equal(renamedCandidate?.title, "初稿面经");

    const dismissURL = memoryURL + "/" + runID + "/dismiss";
    const beforeDismissal = (await get(memoryURL)).json();
    assert.deepEqual(beforeDismissal.candidates, []);
    assert.equal((await post(dismissURL, { taskID: otherSession.json().id })).statusCode, 404);
    assert.equal((await post(dismissURL, { taskID: task.id })).statusCode, 200);
    const afterDismissal = (await get(memoryURL)).json();
    assert.ok(!afterDismissal.candidates.some(({ id }: { id: string }) => id === runID));
    assert.deepEqual(afterDismissal.saved, beforeDismissal.saved);
    assert.ok(store.reviewCandidates(task.id).some(({ id }) => id === runID));
    assert.equal((await post(memoryURL + "/" + revised.runID + "/dismiss", { taskID: task.id })).statusCode, 409);

    modelChunks.length = 0;
    const reviewRun = await post(taskURL + "/runs", { answer: "帮我整理一份这次面试的复盘报告" });
    assert.equal(reviewRun.statusCode, 202, reviewRun.body);
    const { task: { receipt: report } } = await waitForRun(taskURL);
    assert.equal(modelChunks.join(""), source);
    assert.equal(report.review.summaryMarkdown, review.summaryMarkdown);
    assert.equal((await get(memoryURL)).json().saved.length, 1);
    assert.equal((await post(taskURL + "/runs", { answer: "确认" })).statusCode, 202);
    const confirmed = await waitForRun(taskURL);
    assert.equal(confirmed.task.receipt.savedReviewID, report.runID);
    assert.equal(confirmed.run.usage.requests, 0);
    assert.equal((await get(memoryURL)).json().saved.find(({ id }: { id: string }) => id === report.runID).review.summaryMarkdown,
      report.review.summaryMarkdown);

    const lookupURL = "/api/tasks/" + otherSession.json().id;
    for (const [question, expected] of [
      ["现在有什么落盘的面经", "深信服二面复盘"],
      ["现在有什么已经落盘的了", "深信服二面复盘"],
      ["能检索到哪些面经？", "深信服二面复盘"],
      ["查一下深信服的面经", "深信服二面复盘"],
      ["打开「深信服二面复盘」", "历史回答：只恢复了历史记录。"],
      ["看看深信服那一份", "历史回答：只恢复了历史记录。"],
      ["查一下不存在的公司的面经", "没有找到"],
    ]) {
      const requested = await post(lookupURL + "/runs", { answer: question });
      assert.equal(requested.statusCode, 202, requested.body);
      const result = await waitForRun(lookupURL);
      assert.ok(result.task.receipt.conclusion.includes(expected), result.task.receipt.conclusion);
      assert.equal(result.run.usage.requests, 0);
      const references = result.task.receipt.reviewMemoryReferences;
      if (question.startsWith("打开") || question.startsWith("看看"))
        assert.deepEqual(references, [{ id: revised.runID, title: "深信服二面复盘", access: "read" }]);
      else if (question === "查一下深信服的面经")
        assert.deepEqual(references, [{ id: revised.runID, title: "深信服二面复盘", access: "search" }]);
      else if (question.startsWith("现在") || question.startsWith("能检索"))
        assert.deepEqual(references, (await get(memoryURL)).json().saved.map(({ id, title }: { id: string; title: string }) =>
          ({ id, title, access: "search" })));
      else assert.equal(references, undefined);
    }

    assert.equal((await post(taskURL + "/runs", { answer: "补充面经" })).statusCode, 202);
    for (let i = 0; i < 50 && store.task(task.id).status !== "awaiting_user"; i++) await delay(10);
    assert.equal(store.task(task.id).receipt?.reviewAppendFrom, report.runID);
    const supplement = "面试官：任务重试如何去重？候选人：我用幂等键。";
    modelChunks.length = 0;
    assert.equal((await post(taskURL + "/runs", { answer: supplement })).statusCode, 202);
    const appended = (await waitForRun(taskURL)).task.receipt;
    assert.deepEqual(modelChunks, [supplement]);
    assert.equal(appended.review.breakdown.sourceText, source + "\n\n" + supplement);
    assert.deepEqual(appended.review.segments.slice(0, report.review.segments.length), report.review.segments);
    assert.equal(appended.review.breakdown.groups.at(-1).number, report.review.breakdown.groups.length + 1);
    assert.ok(appended.review.summaryMarkdown.startsWith(report.review.summaryMarkdown + "\n\n"));
    const lastSegment = appended.review.segments.at(-1);
    assert.equal(appended.review.breakdown.sourceText.slice(lastSegment.start, lastSegment.end), lastSegment.quote);

    const lastPart = "面试官：如何处理重复请求？候选人：按请求编号去重。";
    modelChunks.length = 0;
    assert.equal((await post(taskURL + "/runs", { answer: lastPart })).statusCode, 202);
    const finalDraft = (await waitForRun(taskURL)).task.receipt;
    assert.deepEqual(modelChunks, [lastPart]);
    assert.equal(finalDraft.review.breakdown.sourceText, source + "\n\n" + supplement + "\n\n" + lastPart);
    assert.deepEqual((await get(memoryURL)).json().candidates.map(({ id }: { id: string }) => id), [finalDraft.runID]);

    assert.equal((await post(taskURL + "/runs", { answer: "确认" })).statusCode, 202);
    await waitForRun(taskURL);
    const finalized = (await get(memoryURL)).json();
    assert.equal(finalized.saved.find(({ id }: { id: string }) => id === finalDraft.runID)?.review.summaryMarkdown,
      finalDraft.review.summaryMarkdown);
    assert.deepEqual(finalized.candidates, []);

    const firstInterview = "面试官：如何给接口限流？候选人：采用令牌桶。";
    const secondInterview = "面试官：如何处理缓存失效？候选人：设置过期时间。";
    assert.equal((await post(taskURL + "/runs", { answer: "新面经：" + firstInterview })).statusCode, 202);
    await waitForRun(taskURL);
    const secondQuestion = "面试官：如何监控限流？候选人：统计被限流的请求。";
    assert.equal((await post(taskURL + "/runs", { answer: secondQuestion })).statusCode, 202);
    const firstDraft = (await waitForRun(taskURL)).task.receipt;
    assert.equal(firstDraft.review.breakdown.groups.length, 2);
    assert.equal((await post(taskURL + "/runs", { answer: "这是另一场面试：" + secondInterview })).statusCode, 202);
    const secondDraft = (await waitForRun(taskURL)).task.receipt;
    assert.notEqual(firstDraft.review.draftID, secondDraft.review.draftID);
    assert.equal(secondDraft.review.breakdown.sourceText, secondInterview);
    assert.equal(secondDraft.review.breakdown.groups[0].number, 1);
    assert.deepEqual((await get(memoryURL)).json().candidates.map(({ id }: { id: string }) => id),
      [secondDraft.runID, firstDraft.runID]);

    assert.equal((await post(taskURL + "/runs", { answer: "补充面经", reviewDraftRunID: firstDraft.runID })).statusCode, 202);
    for (let i = 0; i < 50 && store.task(task.id).status !== "awaiting_user"; i++) await delay(10);
    assert.equal(store.task(task.id).receipt?.reviewAppendFrom, firstDraft.runID);
    assert.equal((await post(taskURL + "/runs", { answer: supplement })).statusCode, 202);
    const updatedFirst = (await waitForRun(taskURL)).task.receipt;
    assert.equal(updatedFirst.review.draftID, firstDraft.review.draftID);
    assert.equal(updatedFirst.review.breakdown.sourceText, firstInterview + "\n\n" + secondQuestion + "\n\n" + supplement);
    assert.equal(updatedFirst.review.breakdown.groups.at(-1).number, 3);
    assert.ok(!(await get(memoryURL)).json().saved.some(({ id }: { id: string }) => id === updatedFirst.runID));
    assert.deepEqual((await get(memoryURL)).json().candidates.map(({ id }: { id: string }) => id),
      [updatedFirst.runID, secondDraft.runID]);
    assert.equal((await post(taskURL + "/runs", { answer: "补充面经", reviewDraftRunID: secondDraft.runID })).statusCode, 202);
    for (let i = 0; i < 50 && store.task(task.id).status !== "awaiting_user"; i++) await delay(10);
    assert.equal((await post(taskURL + "/runs", { answer: lastPart })).statusCode, 202);
    await waitForRun(taskURL);
    assert.equal((await post(taskURL + "/runs", { answer: secondQuestion })).statusCode, 202);
    const latestSecond = (await waitForRun(taskURL)).task.receipt;
    assert.equal(latestSecond.review.breakdown.groups.length, 3);
    assert.equal((await post(taskURL + "/runs", { answer: "修改 No.3 问题组" })).statusCode, 202);
    for (let i = 0; i < 50 && ["planning", "executing"].includes(store.task(task.id).status); i++) await delay(10);
    assert.equal(store.task(task.id).status, "awaiting_user");
    assert.match(store.task(task.id).receipt?.conclusion ?? "", new RegExp(updatedFirst.runID));
    assert.equal((await post(taskURL + "/runs", { answer: "取消修订" })).statusCode, 202);
    assert.match((await waitForRun(taskURL)).task.receipt.conclusion, /已取消修订/);
    assert.deepEqual(store.currentReviewDrafts(task.id).map(({ id }) => id), [latestSecond.runID, updatedFirst.runID]);
    assert.equal((await post(taskURL + "/runs", { answer: "修改 No.3 问题组，点明是在刷新以后" })).statusCode, 202);
    for (let i = 0; i < 50 && store.task(task.id).status !== "awaiting_user"; i++) await delay(10);
    await app.close();
    store.close();
    store = new Store(database);
    app = openApp(store);
    assert.equal(store.task(task.id).status, "awaiting_user");
    assert.equal((await post(taskURL + "/runs", { answer: updatedFirst.runID })).statusCode, 202);
    const afterRestart = (await waitForRun(taskURL)).task.receipt;
    assert.equal(afterRestart.review.breakdown.revisedFrom, updatedFirst.runID);
    assert.equal((await post(taskURL + "/runs", { answer: "修改 No.3 问题组，点明是在刷新以后",
      reviewDraftRunID: afterRestart.runID })).statusCode, 202);
    const revisedFirst = (await waitForRun(taskURL)).task.receipt;
    assert.equal(revisedFirst.review.breakdown.revisedFrom, afterRestart.runID);
    assert.equal(revisedFirst.review.draftID, updatedFirst.review.draftID);
    assert.equal(revisedFirst.review.breakdown.sourceText, updatedFirst.review.breakdown.sourceText);
    const firstChangedGroup = revisedFirst.review.breakdown.groups[2];
    assert.equal(revisedFirst.review.segments[firstChangedGroup.startIndex].analysis, "刷新后如何恢复状态？");
    assert.deepEqual(store.reviewCandidates(task.id).find(({ id }) => id === latestSecond.runID)?.review, latestSecond.review);
    assert.equal((await post(taskURL + "/runs", { answer: "修改 No.3 问题组",
      reviewDraftRunID: updatedFirst.runID })).statusCode, 409);
    assert.equal((await post(memoryURL + "/" + updatedFirst.runID, { taskID: task.id, title: "过期草稿" })).statusCode, 409);
    assert.equal((await post(taskURL + "/runs", { answer: "确认" })).statusCode, 202);
    const confirmedFirst = await waitForRun(taskURL);
    assert.equal(confirmedFirst.task.receipt.savedReviewID, revisedFirst.runID);
    assert.equal(confirmedFirst.run.usage.requests, 0);
    assert.deepEqual((await get(memoryURL)).json().candidates.map(({ id }: { id: string }) => id), [latestSecond.runID]);
    assert.equal((await get(memoryURL)).json().saved.find(({ id }: { id: string }) => id === revisedFirst.runID)
      ?.review.summaryMarkdown, revisedFirst.review.summaryMarkdown);

    const originalMemory = (await get(memoryURL)).json().saved.find(({ id }: { id: string }) => id === revised.runID);
    const beforeCapabilityQuestion = (await get(memoryURL)).json();
    for (const answer of ["工具", "再看看"]) {
      assert.equal((await post(lookupURL + "/runs", { answer })).statusCode, 202);
      const inventory = await waitForRun(lookupURL);
      assert.equal(inventory.run.usage.requests, 0);
      assert.match(inventory.task.receipt.conclusion, /挂载了 7 个工具/);
      assert.match(inventory.task.receipt.conclusion, /update_interview_memory/);
    }
    for (const answer of ["目前是否有能够修改某一份面经的能力", "现在你应该可以保存好后，我再让你续写已保存的那一份了是吧"]) {
      assert.equal((await post(lookupURL + "/runs", { answer })).statusCode, 202);
      const capability = await waitForRun(lookupURL);
      assert.equal(capability.run.usage.requests, 0);
      assert.match(capability.task.receipt.conclusion, /续写面经『完整标题』.*确认.*更新原面经/);
      assert.match(capability.task.receipt.conclusion, /删除指定问题组.*待收录草稿可以按问题组修订/);
    }
    assert.deepEqual((await get(memoryURL)).json(), beforeCapabilityQuestion);

    const continuationURL = lookupURL;
    assert.equal((await post(continuationURL + "/runs", { answer: "续写面经『深信服二面复盘』" })).statusCode, 202);
    for (let i = 0; i < 50 && store.task(otherSession.json().id).status !== "awaiting_user"; i++) await delay(10);
    assert.equal(store.task(otherSession.json().id).receipt?.reviewAppendFrom, "saved:" + originalMemory.id);
    assert.equal((await post(continuationURL + "/runs", { answer: supplement })).statusCode, 202);
    const continuation = (await waitForRun(continuationURL)).task.receipt;
    assert.equal(continuation.review.breakdown.groups.at(-1).number, originalMemory.review.breakdown.groups.length + 1);
    assert.ok(continuation.review.summaryMarkdown.startsWith(originalMemory.review.summaryMarkdown + "\n\n"));
    const before = (await get(memoryURL)).json().saved;
    assert.equal(before.find(({ id }: { id: string }) => id === originalMemory.id).review.summaryMarkdown,
      originalMemory.review.summaryMarkdown);
    for (let retry = 0; retry < 2; retry++) {
      assert.equal((await post(continuationURL + "/runs", { answer: "确认" })).statusCode, 202);
      assert.equal((await waitForRun(continuationURL)).task.receipt.savedReviewID, originalMemory.id);
    }
    const after = (await get(memoryURL)).json();
    assert.equal(after.saved.length, before.length);
    assert.ok(!after.candidates.some(({ id }: { id: string }) => id === continuation.runID));
    const updatedMemory = after.saved.find(({ id }: { id: string }) => id === originalMemory.id);
    assert.equal(updatedMemory.review.summaryMarkdown, continuation.review.summaryMarkdown);
    assert.equal(updatedMemory.title, originalMemory.title);
    assert.equal(updatedMemory.interviewDate, originalMemory.interviewDate);

    assert.equal((await post(continuationURL + "/runs", { answer: "删除面经『深信服二面复盘』的第 2 组" })).statusCode, 202);
    const removal = (await waitForRun(continuationURL)).task.receipt;
    assert.match(removal.conclusion, /删除原第 2 组后的草稿/);
    const previousCount = updatedMemory.review.breakdown.groups.length;
    assert.deepEqual(removal.review.breakdown.groups.map(({ number }: { number: number }) => number),
      Array.from({ length: previousCount - 1 }, (_, index) => index + 1));
    assert.doesNotMatch(removal.review.summaryMarkdown, /刷新后如何恢复状态/);
    assert.deepEqual((await get(memoryURL)).json().saved, after.saved);
    assert.equal((await post(continuationURL + "/runs", { answer: "确认" })).statusCode, 202);
    assert.equal((await waitForRun(continuationURL)).task.receipt.savedReviewID, originalMemory.id);
    const afterRemoval = (await get(memoryURL)).json().saved;
    assert.equal(afterRemoval.length, after.saved.length);
    assert.equal(afterRemoval.find(({ id }: { id: string }) => id === originalMemory.id).review.summaryMarkdown, removal.review.summaryMarkdown);

    assert.equal((await post(continuationURL + "/runs", { answer: "给面经『深信服二面复盘』追加：" + supplement })).statusCode, 202);
    const added = (await waitForRun(continuationURL)).task.receipt;
    assert.equal(added.review.breakdown.groups.at(-1).number, previousCount);
    assert.deepEqual((await get(memoryURL)).json().saved, afterRemoval);
    assert.equal((await post(continuationURL + "/runs", { answer: "确认" })).statusCode, 202);
    assert.equal((await waitForRun(continuationURL)).task.receipt.savedReviewID, originalMemory.id);
    assert.equal((await get(memoryURL)).json().saved.find(({ id }: { id: string }) => id === originalMemory.id).review.summaryMarkdown,
      added.review.summaryMarkdown);

    const withoutSource = await post("/api/tasks", { mode: "review", prompt: "生成一份面试复盘总结" });
    const emptyID = withoutSource.json().id;
    assert.equal((await post("/api/tasks/" + emptyID + "/runs", {})).statusCode, 202);
    for (let i = 0; i < 50 && store.task(emptyID).status !== "awaiting_user"; i++) await delay(10);
    assert.equal(store.task(emptyID).status, "awaiting_user");
    assert.match(store.task(emptyID).receipt?.conclusion ?? "", /请贴上要复盘的面试转写/);
  } finally {
    await app.close();
    store.close();
  }
});
