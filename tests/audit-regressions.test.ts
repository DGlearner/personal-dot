import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { createAssistantMessageEventStream, normalizeContext } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { demoRepo } from "../scripts/demo-repo.js";
import { routeGroupMessage } from "../src/agents/group-routing.js";
import { lookupSavedInterviewReviews } from "../src/agents/interview-review/lookup-memory.js";
import { continueSavedReview, groupNumber } from "../src/agents/interview-review/memory.js";
import { buildTextDraft } from "../src/agents/interview-review/text-structure.js";
import { resolveInterviewRequest } from "../src/agents/interview-review/tools/resolve-interview-request.js";
import { editResumeMemory } from "../src/agents/resume/memory.js";
import { parseResumeContact } from "../src/agents/resume/structure.js";
import { compactContext } from "../src/agents/session-context.js";
import { citeRead } from "../src/agents/zhuma/tools/read-repo-lines.js";
import { recordEvidence } from "../src/agents/zhuma/tools/record-evidence.js";
import { Store } from "../src/infra/db.js";
import { withDeepSeekUsage } from "../src/infra/deepseek-usage.js";
import { GitWorkspace } from "../src/infra/git.js";
import { LangfuseReader } from "../src/infra/langfuse-reader.js";
import { fixtureModel } from "../src/infra/model.js";
import { SandboxManager } from "../src/infra/sandbox.js";
import { createApp } from "../src/server.js";
import type { Citation, ReviewMemory, Task } from "../src/types.js";

test("lookupSavedInterviewReviews is immune to exponential ReDoS", () => {
  const store = new Store(":memory:");
  try {
    const start = performance.now();
    const result = lookupSavedInterviewReviews(store, "有" + "已收录".repeat(40) + "x", []);
    const elapsedMs = performance.now() - start;
    assert.equal(result, undefined);
    assert.ok(elapsedMs < 50, `Expected < 50ms, got ${elapsedMs}ms`);
  } finally {
    store.close();
  }
});

test("withDeepSeekUsage converts upstream stream errors into clean error events", async () => {
  const base = fixtureModel({ dotID: "chat", mode: "chat" } as Task);
  const wrapped = withDeepSeekUsage(async () => {
    const stream = createAssistantMessageEventStream();
    async function* fail() {
      yield { type: "start" as const, partial: {} as never };
      throw new Error("UPSTREAM_STREAM_DROP");
    }
    return {
      [Symbol.asyncIterator]: () => fail(),
      result: async () => { throw new Error("UPSTREAM_STREAM_DROP"); },
    } as unknown as ReturnType<typeof base.streamFn>;
  });
  const stream = await wrapped(base.model, normalizeContext({ systemPrompt: "", messages: [] }));
  const events = [];
  for await (const event of stream) events.push(event);
  assert.equal(events.at(-1)?.type, "error");
  const final = await stream.result();
  assert.equal(final.stopReason, "error");
  assert.equal(final.errorMessage, "UPSTREAM_STREAM_DROP");
});

test("server error handler classifies 500, 404 FILE_NOT_FOUND, 429 Retry-After, and cursor validation", async (t) => {
  const store = new Store(":memory:");
  const reader = new LangfuseReader({ baseUrl: "http://127.0.0.1:3000", publicKey: "pk", secretKey: "sk" });
  const app = createApp({ store, git: new GitWorkspace(), langfuseReader: reader });
  app.get("/api/test-crash", async () => {
    throw new TypeError("unexpected internal crash");
  });
  app.get("/api/test-file-missing", async () => {
    throw new Error("FILE_NOT_FOUND");
  });
  t.after(async () => {
    await app.close();
    store.close();
  });

  const crash = await app.inject({ url: "/api/test-crash", headers: { host: "127.0.0.1" } });
  assert.equal(crash.statusCode, 500);
  assert.equal(crash.json().error, "REQUEST_FAILED");

  const missing = await app.inject({ url: "/api/test-file-missing", headers: { host: "127.0.0.1" } });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error, "FILE_NOT_FOUND");

  t.mock.method(globalThis, "fetch", async () =>
    new Response(null, { status: 429, headers: { "Retry-After": "12" } }));
  const limited = await app.inject({ url: "/api/observability/runs", headers: { host: "127.0.0.1" } });
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers["retry-after"], "12");

  const task = store.saveTask({
    id: "cursor-task", dotID: "chat", mode: "chat", repositoryID: null, baseCommitSha: null,
    allowedPaths: [], worktreePath: null, prompt: "hi", status: "created", writeAuthorized: false,
    createdAt: new Date().toISOString(),
  });
  store.event(task.id, null, "task_created", { status: "created" });
  store.event(task.id, null, "assistant", { text: "hello" });

  const withEmptyHeader = await app.inject({
    url: `/api/tasks/${task.id}/events?after=1`,
    headers: { host: "127.0.0.1", "last-event-id": "" },
  });
  assert.equal(withEmptyHeader.statusCode, 200);
  assert.equal(withEmptyHeader.json().length, 1);

  const emptyAfter = await app.inject({
    url: `/api/tasks/${task.id}/events?after=`,
    headers: { host: "127.0.0.1" },
  });
  assert.equal(emptyAfter.statusCode, 400);
  assert.equal(emptyAfter.json().error, "INVALID_CURSOR");
});

test("compactContext compacts preserved evidence down to placeholder under tight limits", () => {
  const bigEvidence = JSON.stringify({
    evidence: Array.from({ length: 12 }, (_, index) => ({
      evidenceID: "ev-" + index,
      path: `src/module-${index}/very-long-file-name.ts`,
      startLine: 1,
      endLine: 40,
      commitSha: "a".repeat(40),
      contentDigest: "b".repeat(64),
      kind: "implementation",
      text: "const value = 42;\n".repeat(30),
    })),
  });
  const messages: AgentMessage[] = [
    { role: "user", content: "请回答", timestamp: 1 },
    {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "find_repo_evidence",
      content: [{ type: "text", text: bigEvidence }],
      isError: false,
      timestamp: 2,
    },
  ];
  const compacted = compactContext(messages, 80, ["find_repo_evidence"]);
  assert.ok(compacted.after <= 80, `Expected <= 80 tokens, got ${compacted.after}`);
  const result = compacted.messages[1];
  assert.equal(result?.role, "toolResult");
  if (result?.role === "toolResult" && result.content[0]?.type === "text") {
    assert.equal(result.content[0].text, "[工具输出已压缩，需要时重新查证]");
  }
});

test("zhuma preserves observed citations on insufficient claims and deduplicates exact subrange reads", async () => {
  const observed = new Map<string, Citation>();
  const sha = "a".repeat(40);
  const wide = citeRead({ path: "src/a.ts", startLine: 1, endLine: 50, text: "line\n".repeat(50), commitSha: sha, contentDigest: "d1" }, observed);
  const sub1 = citeRead({ path: "src/a.ts", startLine: 10, endLine: 20, text: "sub", commitSha: sha, contentDigest: "d2" }, observed);
  const sub2 = citeRead({ path: "src/a.ts", startLine: 10, endLine: 20, text: "sub", commitSha: sha, contentDigest: "d2" }, observed);
  assert.notEqual(sub1.evidenceID, wide.evidenceID);
  assert.equal(sub2.evidenceID, sub1.evidenceID);
  assert.equal(observed.size, 2);

  let saved: { citations: Citation[]; conclusion: string } | undefined;
  const tool = recordEvidence(observed, (findings) => { saved = findings; });
  await tool.execute("call-1", {
    claims: [{ conclusion: "目前证据不足以确认调用链。", support: "insufficient", evidenceIDs: [] }],
    gaps: ["仍需确认调用方。"],
  } as never);
  assert.equal(saved?.citations.length, 0);
  assert.equal(saved?.conclusion, "目前证据不足以确认调用链。");
});

test("interview-review fixes: continuation drafts excluded, groupNumber strict, and text-structure roles", async () => {
  assert.ok(Number.isNaN(groupNumber("一一")));
  assert.ok(Number.isNaN(groupNumber("零")));
  assert.equal(groupNumber("十二"), 12);

  const draft = buildTextDraft("Interviewer: How do you handle retries?\n面试者：使用幂等键去重。");
  assert.equal(draft.units[0]?.role, "interviewer");
  assert.equal(draft.units[1]?.role, "candidate");

  const store = new Store(":memory:");
  try {
    const task = store.saveTask({
      id: "review-task", dotID: "review", mode: "review", repositoryID: null, baseCommitSha: null,
      allowedPaths: [], worktreePath: null, prompt: "复盘", status: "completed", writeAuthorized: false,
      createdAt: new Date().toISOString(),
    });
    const saved: ReviewMemory = {
      id: "saved-1", taskID: task.id, title: "原面经", reviewedAt: "2026-12-01T00:00:00Z", savedAt: "2026-12-01T00:01:00Z",
      review: { quote: "", feedback: "ok", practice: "", summaryMarkdown: "### 一、问题" },
    };
    store.put("workspace_review", saved);
    const continued = continueSavedReview({
      draftID: "saved:saved-1", quote: "", feedback: "已补充", practice: "",
      breakdown: { sourceText: "仅新增片段", mode: "model", groups: [{ number: 1, startIndex: 0, endIndex: 2 }] },
    }, saved);
    store.event(task.id, "cont-run-1", "run_stopped", { status: "completed", receipt: { runID: "cont-run-1", review: continued } });
    let captured: { conclusion: string } | undefined;
    const resolver = resolveInterviewRequest({
      task, run: { id: "r2", taskID: task.id, status: "executing", configuration: "x", createdAt: new Date().toISOString() },
      store, git: new GitWorkspace(), signal: new AbortController().signal, event() {}, answer: "整理面经",
    }, (receipt) => { captured = receipt; });
    await resolver.execute("c1", { action: "draft_review" });
    assert.match(captured?.conclusion ?? "", /请贴上要复盘的面试转写/);
  } finally {
    store.close();
  }
});

test("resume fixes: editResumeMemory normalizes CRLF and parseResumeContact isolates fields cleanly", () => {
  const entry = {
    id: "res-1", taskID: "t1", title: "测试简历", savedAt: "2026-12-01T00:00:00Z",
    draft: {
      project: "Demo", target: "后端", overview: "高并发队列", period: "2026.01", techStack: ["Node"],
      highlights: [
        { title: "架构", text: "第一行\r\n第二行", contributionQuote: "第一行", evidenceIDs: ["ev1"] },
        { title: "性能", text: "延迟降低 30%", contributionQuote: "延迟降低 30%", evidenceIDs: ["ev2"] },
      ],
    },
    citations: [
      { evidenceID: "ev1", path: "a.ts", startLine: 1, endLine: 2, commitSha: "a".repeat(40), contentDigest: "x" },
      { evidenceID: "ev2", path: "b.ts", startLine: 1, endLine: 2, commitSha: "a".repeat(40), contentDigest: "y" },
    ],
  };
  const edited = editResumeMemory(entry, { highlightEdits: [{ index: 0, text: "已修改" }] });
  assert.equal(edited.verification?.status, "partially_edited");
  const reverted = editResumeMemory(edited, { highlightEdits: [{ index: 0, text: "第一行\n第二行" }] });
  assert.equal(reverted.verification?.status, "original");
  assert.deepEqual(reverted.draft.highlights[0]?.evidenceIDs, ["ev1"]);

  const contact = parseResumeContact("姓名：Li 电话：138-0013-8000 邮箱：li@example.com LinkedIn: /in/li");
  assert.equal(contact.name, "Li");
  assert.equal(contact.phone, "138-0013-8000");
  assert.equal(contact.email, "li@example.com");
  assert.match(contact.other, /LinkedIn: \/in\/li/);
});

test("routeGroupMessage strips fenced JSON and SandboxManager rejects leading-dash images", async () => {
  const base = fixtureModel({ dotID: "chat", mode: "chat" } as Task);
  const fencedModel = {
    ...base,
    streamFn(model: typeof base.model) {
      const stream = createAssistantMessageEventStream();
      stream.push({
        type: "done",
        reason: "stop",
        message: {
          role: "assistant", api: model.api, provider: model.provider, model: model.id,
          stopReason: "stop", timestamp: Date.now(),
          content: [{ type: "text", text: "```json\n{\"action\":\"new_task\",\"ownerId\":\"review\"}\n```" }],
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        },
      });
      return stream;
    },
  };
  const route = await routeGroupMessage(
    "帮我看看这道题怎么回答",
    [{ id: "resume", name: "简历", role: "简历" }, { id: "review", name: "复盘", role: "面试" }],
    undefined,
    fencedModel,
  );
  assert.deepEqual(route, { action: "new_task", ownerId: "review" });

  const directory = await mkdtemp(join(tmpdir(), "personal-dot-sandbox-test-"));
  try {
    const repoPath = demoRepo(directory);
    const git = new GitWorkspace();
    const head = await git.resolveCommit({ path: repoPath }, "HEAD");
    const sandbox = new SandboxManager(git);
    const bad = await sandbox.run({
      id: "t", dotID: "zhuma", mode: "edit", repositoryID: null, baseCommitSha: head,
      allowedPaths: ["answer.mjs"], worktreePath: repoPath, prompt: "test", status: "executing",
      writeAuthorized: true, createdAt: new Date().toISOString(),
      verification: {
        image: "-v@sha256:" + "a".repeat(64),
        executable: "node",
        args: ["--test"],
        timeoutSeconds: 10,
      },
    }, "test", new AbortController().signal);
    assert.equal(bad.status, "unavailable");
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});
