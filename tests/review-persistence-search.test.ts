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
