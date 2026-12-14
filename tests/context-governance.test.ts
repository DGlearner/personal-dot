import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAssistantMessageEventStream, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import { fixtureModel } from "../src/infra/model.js";
import { createApp } from "../src/server.js";
import { compactContext, estimateContext, prepareRequestContext } from "../src/agents/session-context.js";
import { configuredRunBudgets, type RunBudgets } from "../src/agents/budget.js";
import type { Task } from "../src/types.js";

const user = { role: "user" as const, timestamp: 1, content: "只查入口，不要分析测试。" };
const result = (toolName: string, text: string, isError = false): Message => ({
  role: "toolResult", toolCallId: toolName, toolName, isError, timestamp: 2, content: [{ type: "text", text }],
});

test("under window pressure a failed submission survives even when code snippets have priority", () => {
  const err = result("record_evidence", "Invalid arguments: missing evidenceIDs in claims[0]", true);
  const read = result("read_repo_lines", JSON.stringify({ evidenceID: "E1", text: "source".repeat(2400) }));
  const messages = [user, read, err];
  const before = JSON.stringify(messages);
  const c = compactContext(messages, 900, ["read_repo_lines"]);
  assert.equal(c.messages.at(-1), err);
  assert.equal(c.messages[0], user);
  assert.ok(c.after <= 900);
  assert.match(JSON.stringify(c.messages[1]), /E1/);
  assert.equal(JSON.stringify(messages), before);
});

test("when nothing expendable fits, compaction reports the real size instead of erasing errors", () => {
  const messages = [user, result("search_repo", "failed".repeat(800), true)];
  const c = compactContext(messages, 80);
  assert.equal(c.after, estimateContext(messages));
  assert.deepEqual(c.messages, messages);
});

test("long tool JSON stays parseable after projection and tiny responses never grow", () => {
  const source = JSON.stringify({ headers: ["item"], rows: ["x".repeat(5000)] });
  const tiny = result("search_repo", "[]");
  const messages = [user, tiny, result("report", source)];
  const c = compactContext(messages, 250);
  const last = c.messages.at(-1);
  assert.ok(last?.role === "toolResult" && last.content[0]?.type === "text");
  const text = last.content[0].text;
  assert.doesNotThrow(() => JSON.parse(text));
  assert.ok(c.after <= 250);
  const small = compactContext([user, tiny], 1);
  assert.ok(small.after <= small.before);
  assert.deepEqual(small.messages[1], tiny);
});

async function runProbe(firstUsage: number, deep = false, budgets?: RunBudgets, contextWindow = 32_768,
    override?: { prompt: string; mode?: "inspect" | "review" }) {
  const prompt = override?.prompt ?? "请逐项查证源码 ORIG42, check only code inside src/a.ts, avoid tests and documentation. " +
    (deep ? "完整链路" : "") + "\n1. retry delay\n2. max retries";
  const task: Task = { id: "probe", dotID: "zhuma", mode: "inspect", repositoryID: "repo", baseCommitSha: "a".repeat(40),
    prompt, allowedPaths: [], worktreePath: null, writeAuthorized: false, createdAt: new Date().toISOString(), status: "created" };
  const store = new Store(":memory:");
  if (override?.mode === "review") {
    task.mode = task.dotID = "review";
    task.repositoryID = task.baseCommitSha = null;
  }
  store.saveTask(task);
  store.put("repository", { id: "repo", path: "fixture", name: "fixture", defaultRef: "HEAD" });
  const git = new GitWorkspace();
  git.search = async () => [];
  git.readLines = async (_repo, commitSha, path, startLine, endLine) => ({
    commitSha, path, startLine, endLine, text: "const retries = 3;\n".repeat(580) + "// FINAL_MARKER", contentDigest: "b".repeat(64),
  });
  const calls: Message[][] = [];
  const model = fixtureModel(task).model;
  const app = createApp({ store, git, budgets, model: { model: {
    ...model, id: "deepseek-v4-flash", baseUrl: "https://api.deepseek.com", provider: "deepseek", contextWindow,
  }, streamFn(m, context) {
    calls.push(context.messages);
    const content: AssistantMessage["content"] = calls.length === 1
      ? [deep ? { type: "toolCall", id: "read", name: "read_repo_lines", arguments: { path: "src/a.ts", startLine: 1, endLine: 100 } }
        : { type: "toolCall", id: "find", name: "find_repo_evidence", arguments: { query: "Retry" } }]
      : calls.length === 2 && deep
        ? [{ type: "toolCall", id: "submit", name: "record_evidence", arguments: { claims: [{}] } }]
        : [{ type: "text", text: "stop" }];
    const totalTokens = calls.length === 1 ? firstUsage : 66;
    const reason = content[0]?.type === "toolCall" ? "toolUse" : "stop";
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason, message: { role: "assistant", content, timestamp: Date.now(),
      api: m.api, provider: m.provider, model: m.id, stopReason: reason, usage: {
        input: totalTokens - 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      } } });
    return stream;
  } } });
  try {
    const res = await app.inject({ method: "POST", url: "/api/tasks/probe/runs",
      headers: { host: "localhost", "idempotency-key": "probe-request" }, payload: {} });
    assert.equal(res.statusCode, 202, res.body);
    for (let n = 0; n < 200 && !store.task(task.id).receipt; n++) await delay(10);
    assert.ok(store.task(task.id).receipt);
    return { calls, events: store.events(task.id, 0), task: store.task(task.id) };
  } finally {
    await app.close();
    store.close();
  }
}

test("stage instructions never replace the actual user question, even near the locate allowance", async () => {
  for (const reported of [1700, 2300, 2400]) {
    const { calls, events } = await runProbe(reported);
    assert.ok(calls.every(messages => JSON.stringify(messages).includes("ORIG42")), String(reported));
    assert.ok(!events.some(e => e.type === "context_compacted"));
    if (reported === 1700) assert.equal(calls.length, 2);
    if (calls.length === 1) assert.ok(events.some(e => e.type === "budget_stop" && e.data.detail === "phase_budget"));
  }
});

test("low stage allowance stops before sending instead of shrinking a small prompt", async () => {
  const { calls, events } = await runProbe(3900);
  assert.equal(calls.length, 1);
  assert.ok(events.some(e => e.type === "budget_stop" && e.data.detail === "phase_budget"));
  assert.ok(!events.some(e => e.type === "context_compacted"));
});

test("a deep investigation keeps source and validation feedback while the window has room", async () => {
  const { calls, events } = await runProbe(1500, true);
  assert.ok(calls.length >= 3);
  assert.match(JSON.stringify(calls[1]), /FINAL_MARKER/);
  assert.ok(calls[2]?.some(m => m.role === "toolResult" && m.isError && JSON.stringify(m).includes("claims")));
  assert.ok(!events.some(e => e.type === "context_compacted"));
});

test("when pressure is real, projection reserves the stage message and removes whole old turns only", () => {
  const old: Message = { ...user, content: "X".repeat(1000) };
  const recent: Message = { ...user, content: "recent" };
  const error = result("search", "lookup failed", true);
  const messages = [old, result("old", "ok"), recent, user, error];
  const compacted = prepareRequestContext(messages, { inputLimit: 200, inputMultiplier: 2, instruction: "finish" });
  assert.equal(compacted.limit, 100);
  assert.equal(compacted.after, estimateContext(compacted.messages));
  assert.equal(compacted.droppedHistory, 2);
  assert.equal(compacted.protectedErrors, 1);
  assert.deepEqual(compacted.messages.slice(0, -1), [recent, user, error]);
  assert.equal(compacted.messages.at(-1)?.content, "finish");
  const tooLarge = prepareRequestContext([user, error], { inputLimit: 1, inputMultiplier: 1, instruction: "finish" });
  assert.ok(tooLarge.after > tooLarge.limit);
  assert.equal(tooLarge.messages[0], user);
  assert.equal(tooLarge.messages[1], error);
});

test("a small model window compacts once per request and emits size-only telemetry", async () => {
  const { events } = await runProbe(1150, true, {}, 4096);
  const projections = events.filter(e => e.type === "context_compacted");
  assert.ok(projections.length > 0);
  assert.equal(new Set(projections.map(e => e.data.request)).size, projections.length);
  for (const { data } of projections) {
    assert.equal(data.reason, "context_window");
    assert.ok(Number(data.before) > Number(data.limit) && Number(data.after) <= Number(data.limit));
    assert.doesNotMatch(JSON.stringify(data), /ORIG42|FINAL_MARKER/);
  }
});

test("only research scenarios opt into a larger ceiling, without changing subsequent defaults", async () => {
  const large = configuredRunBudgets({ PERSONAL_DOT_RESEARCH_MAX_TOKENS: "96000" });
  const normal = await runProbe(1700, false, large);
  assert.ok(!normal.events.some(e => e.type === "budget_changed"));
  const extended = await runProbe(1500, true, large);
  assert.deepEqual(extended.events.find(e => e.type === "budget_changed")?.data.limits, { tokens: 96000, requests: 12 });
  const base = await runProbe(1500, true);
  assert.deepEqual(base.events.find(e => e.type === "budget_changed")?.data.limits, { tokens: 48000, requests: 12 });
  for (const value of ["0", "23999", "96001", "Infinity", "1.2"]) {
    assert.throws(() => configuredRunBudgets({ PERSONAL_DOT_RESEARCH_MAX_TOKENS: value }), /INVALID/);
  }
});

test("an optional DeepSeek cost cap blocks before dispatch and never rewrites the question", async () => {
  const { calls, events } = await runProbe(1500, true, { deepSeekMaxUSD: 0.000001 });
  assert.equal(calls.length, 0);
  assert.ok(events.some(e => e.type === "budget_stop" && e.data.detail === "cost_budget"));
  assert.ok(!events.some(e => e.type === "context_compacted" || e.type === "model_requested"));
  assert.throws(() => configuredRunBudgets({ PERSONAL_DOT_DEEPSEEK_RUN_USD: "-0.1" }), /INVALID/);
});

test("a blocked routing request is not reported as a provider outage", async () => {
  const { calls, events, task } = await runProbe(1500, false, { deepSeekMaxUSD: 0.000001 }, 32_768,
    { prompt: "请查证 fixture 函数的实际行为" });
  assert.equal(calls.length, 0);
  assert.ok(events.some(e => e.type === "budget_stop" && e.data.phase === "route"));
  assert.equal(events.find(e => e.type === "run_stopped")?.data.reason, "BUDGET_EXHAUSTED");
  assert.match(task.receipt!.conclusion, /费用/);
});

test("an unaffordable review batch uses rule preview without phantom model calls", async () => {
  const { calls, events, task } = await runProbe(1500, false, { deepSeekMaxUSD: 0.000001 }, 32_768,
    { mode: "review", prompt: "面试官：如何处理缓存击穿？候选人：通过互斥锁合并回源。" });
  assert.equal(calls.length, 0);
  assert.ok(events.some(e => e.type === "budget_stop" && e.data.phase === "extract"));
  assert.ok(!events.some(e => e.type === "model_requested"));
  assert.ok(task.receipt?.review);
  assert.match(JSON.stringify(task.receipt?.gaps), /费用/);
});

test("a large explicit checklist starts with the research allowance even without keyword hints", async () => {
  const { events } = await runProbe(1700, false, {}, 32_768, {
    prompt: "请逐项核对项目源码\n1. 状态码\n2. 上限\n3. 入口\n4. 默认端口\n5. 测试预期",
  });
  const upgraded = events.filter(e => e.type === "budget_changed");
  assert.equal(upgraded.length, 1);
  assert.equal(upgraded[0]?.data.reason, "multi_target_investigation");
  assert.deepEqual(upgraded[0]?.data.limits, { tokens: 48000, requests: 12 });
});

test("if a stale exchange alone can be evicted, the active tool output stays intact", () => {
  const old: Message = { ...user, content: "old".repeat(1600) };
  const recent: Message = { ...user, content: "recent" };
  const read = result("read_repo_lines", JSON.stringify({ evidenceID: "E1", text: "def".repeat(950) }));
  const current = [recent, user, read];
  const c = compactContext([old, ...current], estimateContext(current), ["read_repo_lines"]);
  assert.deepEqual(c.messages, current);
});

test("a projection is always derived from original tool output and never from another preview", () => {
  const source = JSON.stringify({ matches: "x".repeat(8000) });
  const c = compactContext([user, result("search_repo", source)], 250);
  const last = c.messages.at(-1);
  assert.ok(last?.role === "toolResult" && last.content[0]?.type === "text");
  assert.ok(source.startsWith(JSON.parse(last.content[0].text).preview));
});

test("an oversized active request stops before the provider and never silently loses constraints", async () => {
  const { calls, events, task } = await runProbe(1700, false, {}, 4096, {
    prompt: "请逐项查证源码 " + "RULE42 ".repeat(2000) + "\n1. 入口\n2. 调用",
  });
  assert.equal(calls.length, 0);
  assert.ok(events.some(e => e.type === "context_blocked"));
  assert.equal(events.find(e => e.type === "run_stopped")?.data.reason, "CONTEXT_LIMIT");
  assert.ok(!events.some(e => e.type === "model_requested"));
  assert.match(JSON.stringify(task.receipt), /上下文/);
});

test("structured source projection retains the original range and both ends of a long excerpt", () => {
  const source = { evidenceID: "E1", path: "src/jobs.ts", startLine: 1, endLine: 79,
    text: "function retry() {\n" + "x".repeat(8200) + "\nreturn maxRetry; }" };
  const read = result("read_repo_lines", JSON.stringify(source));
  const projected = prepareRequestContext([user, read], { inputMultiplier: 1, inputLimit: 850,
    preserveToolResults: ["read_repo_lines"] });
  const last = projected.messages.at(-1);
  assert.ok(last?.role === "toolResult" && last.content[0]?.type === "text");
  const excerpt = JSON.parse(last.content[0].text);
  assert.equal(excerpt.evidenceID, source.evidenceID);
  assert.equal(excerpt.path, source.path);
  assert.equal(excerpt.startLine, 1);
  assert.equal(excerpt.endLine, 79);
  assert.equal(excerpt.truncated, true);
  assert.match(excerpt.text, /function retry/);
  assert.match(excerpt.text, /return maxRetry/);
  assert.strictEqual(prepareRequestContext([user, read], { inputMultiplier: 1, inputLimit: 5000 }).messages[1], read);
});
