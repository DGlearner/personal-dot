import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import { normalizeContext } from "@earendil-works/pi-ai";
import { withDeepSeekUsage } from "../src/infra/deepseek-usage.js";
import { createApp } from "../src/server.js";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import { LangfuseReader } from "../src/infra/langfuse-reader.js";
import { fixtureModel } from "../src/infra/model.js";
import type { Task } from "../src/types.js";
import { syntheticTask } from "../scripts/eval/support.js";
import { evaluationTracing } from "../scripts/eval/tracing.js";

const info = { name: "live-test-batch", code: "abcd1234", revision: "123abcd" };
const settings = { baseUrl: "http://127.0.0.1:3000", publicKey: "test", secretKey: "test" };
const spec = { ...info, runner: "flash", id: "chat-recall", dot: "chat" } as const;

async function collector(t: TestContext) {
  const bodies: string[] = [];
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const chunk of request) parts.push(chunk);
    const body = Buffer.concat(parts);
    bodies.push((request.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body).toString());
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    env: { LANGFUSE_BASE_URL: "http://127.0.0.1:" + address.port,
      LANGFUSE_PUBLIC_KEY: "pk-lf-test", LANGFUSE_SECRET_KEY: "sk-lf-test" },
    spans() {
      assert.doesNotMatch(JSON.stringify(bodies), /DO_NOT_EXPORT|sk-lf-test/);
      return bodies.flatMap(body => JSON.parse(body).resourceSpans.flatMap((r: any) =>
        r.scopeSpans.flatMap((s: any) => s.spans.map((span: any) => ({ ...span,
          attrs: Object.fromEntries(span.attributes.map((entry: any) => [entry.key, Object.values(entry.value)[0]])),
        }))))) as { name: string; traceId: string; parentSpanId?: string; spanId: string; attrs: Record<string, unknown> }[];
    },
  };
}

test("evaluation dashboard requests are isolated from daily traffic, including the cached window", async t => {
  const daily = { id: "a", name: "personal-dot.chat.chat", traceId: "1".repeat(32),
    type: "AGENT", startTime: new Date().toISOString(), parentObservationId: null };
  const evaluation = { ...daily, id: "b", traceId: "2".repeat(32), name: "personal-dot-eval.chat.chat-recall",
    metadata: { eval_case: spec.id, eval_batch: spec.name, matched: 2, goals: 2, input: "DO_NOT_EXPORT" } };
  const child = { ...evaluation, id: "c", parentObservationId: "b", type: "GENERATION", name: "model.generate",
    completionStartTime: new Date(Date.parse(daily.startTime) + 180).toISOString(),
    metadata: { eval_turn: 2, eval_request: 1 }, usageDetails: { input: 1000, input_cached_tokens: 900 } };
  const filters: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const query = new URL(url).searchParams;
    if (query.has("isRootObservation")) filters.push(JSON.parse(query.get("filter")!)[0].value);
    return Response.json({ data: query.has("isRootObservation") ? [evaluation, daily] : [evaluation, child, daily] });
  });
  const reader = new LangfuseReader(settings);
  const store = new Store(":memory:");
  const app = createApp({ store, git: new GitWorkspace(), langfuseReader: reader });
  t.after(async () => { await app.close(); store.close(); });
  const get = (query: string) => app.inject({ url: "/api/observability/dashboard" + query, headers: { host: "127.0.0.1" } });
  assert.deepEqual((await get("")).json().runs.map((r: typeof daily) => r.id), ["a"]);
  const resp = await get("?scope=evaluation");
  const board = resp.json();
  assert.deepEqual(board.runs.map((r: typeof evaluation) => r.id), ["b"]);
  assert.equal(board.runs[0].evalCase, spec.id);
  assert.equal(board.runs[0].evalBatch, spec.name);
  assert.equal(board.runs[0].matched, 2);
  assert.equal(board.observations[0].evalTurn, 2);
  assert.equal(board.observations[0].evalRequest, 1);
  assert.equal(board.observations[0].firstTextMs, 180);
  assert.equal(board.observations[0].cachedTokens, 900);
  assert.doesNotMatch(resp.body, /DO_NOT_EXPORT/);
  assert.deepEqual(filters, ["personal-dot.", "personal-dot-eval."]);
  assert.equal((await get("?scope=bogus")).statusCode, 400);
  assert.equal((await reader.detail(evaluation.traceId)).observations.length, 2);
});

test("an API reporting only cache misses yields the same hit count in tracing as in evaluation, absent data remains unknown", async t => {
  const receiver = await collector(t);
  const tracing = evaluationTracing(spec, receiver.env)!;
  const base = fixtureModel({ mode: "chat" } as Task);
  const usage = { prompt_tokens: 100, completion_tokens: 8, total_tokens: 108 };
  const responses = [{ ...usage, prompt_cache_miss_tokens: 30 }, usage];
  const measured = withDeepSeekUsage(async (model, context, options) => {
    await options?.onProviderStreamEvent?.({ choices: [], usage: responses.shift() }, model);
    return base.streamFn(model, context, options);
  });
  const wrapped = tracing.model({ ...base, streamFn: measured }, undefined, () => ({}));
  try {
    for (let i = 0; i < 2; ++i) {
      const stream = await wrapped.streamFn(wrapped.model, normalizeContext({ messages: [] }));
      await stream.result();
    }
    tracing.score({ goals: 1, matched: 1, requests: 2, tools: 0, passed: true });
  } finally {
    await tracing.close();
  }
  const models = receiver.spans().filter(s => s.name === "model.generate");
  assert.deepEqual(models.map(s => Number(s.attrs["langfuse.observation.metadata.eval_request"])), [1, 2]);
  const hits = models.map(s => JSON.parse(String(s.attrs["langfuse.observation.usage_details"])).input_cached_tokens);
  assert.deepEqual(hits, [70, undefined]);
});

test("a synthetic case exports one scored trace with separate turns and a shared batch session", async t => {
  const receiver = await collector(t);
  const tracing = evaluationTracing(spec, receiver.env)!;
  const model = fixtureModel({ mode: "chat", prompt: "DO_NOT_EXPORT" } as Task);
  const store = new Store(":memory:");
  const app = createApp({ store, git: new GitWorkspace(), tracing, model });
  const post = (url: string, payload: object, key: string) => app.inject({ method: "POST", url, payload,
    headers: { host: "127.0.0.1", "idempotency-key": "test-eval-" + key } });
  try {
    store.saveTask({ ...syntheticTask("review", "demo"), mode: "chat", dotID: "chat", prompt: "DO_NOT_EXPORT" });
    for (const turn of [1, 2]) {
      tracing.turn = turn;
      const started = await post("/api/tasks/demo/runs",
        turn === 1 ? {} : { answer: "DO_NOT_EXPORT" }, "turn-" + turn);
      assert.equal(started.statusCode, 202, started.body);
      for (let i = 0; i < 100 && store.task("demo").receipt?.runID !== started.json().id; i++)
        await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(store.task("demo").status, "completed");
    }
    tracing.score({ passed: true, goals: 2, matched: 2, requests: 2, tools: 0 });
  } finally {
    await app.close();
    store.close();
  }
  const spans = receiver.spans();
  const roots = spans.filter(s => !s.parentSpanId);
  assert.equal(roots.length, 1);
  const root = roots[0]!;
  assert.equal(root.name, "personal-dot-eval.chat.chat-recall");
  assert.equal(root.traceId, tracing.traceID);
  assert.equal(root.attrs["session.id"], spec.name);
  assert.equal(root.attrs["langfuse.observation.metadata.eval_case"], spec.id);
  assert.equal(root.attrs["langfuse.observation.metadata.status"], "completed");
  assert.equal(Number(root.attrs["langfuse.observation.metadata.matched"]), 2);
  assert.equal(root.attrs["langfuse.observation.metadata.eval_code"], spec.code);
  assert.ok(spans.every(s => s.traceId === root.traceId && s.attrs["langfuse.environment"] === "evaluation"));
  const runs = spans.filter(s => s.name === "personal-dot.chat.chat");
  assert.equal(runs.length, 2);
  assert.ok(runs.every(s => s.parentSpanId === root.spanId && !s.attrs["session.id"]));
  const models = spans.filter(s => s.name === "model.generate");
  assert.deepEqual(models.map(s => Number(s.attrs["langfuse.observation.metadata.eval_turn"])).sort(), [1, 2]);
  assert.deepEqual(models.map(s => Number(s.attrs["langfuse.observation.metadata.eval_request"])), [1, 1]);
  assert.ok(models.every(s => runs.some(r => r.spanId === s.parentSpanId)));
});

test("a first-turn lookup beyond the recent scan exports recall counts without the recovered material", async t => {
  const receiver = await collector(t);
  const tracing = evaluationTracing(spec, receiver.env)!;
  const store = new Store(":memory:");
  const task: Task = { ...syntheticTask("review", "long"), mode: "chat", dotID: "chat",
    prompt: "紫杉限流阈值为 DO_NOT_EXPORT_430。", status: "completed" };
  store.saveTask(task);
  for (let i = 0; i < 100; i++) {
    store.event(task.id, "prior-" + i, "run_started", { answer: i ? "历史话题 " + i : undefined });
    store.event(task.id, "prior-" + i, "run_stopped", { status: "completed",
      receipt: { conclusion: "历史回复。".repeat(140) } });
  }
  let sent = "";
  const fixture = fixtureModel(task);
  const app = createApp({ store, git: new GitWorkspace(), tracing, model: {
    ...fixture, streamFn(m, context, opts) {
      sent = JSON.stringify(context.messages.at(-1));
      return fixture.streamFn(m, context, opts);
    },
  } });
  try {
    const res = await app.inject({ method: "POST", url: "/api/tasks/long/runs",
      headers: { host: "localhost", "idempotency-key": "long-recall" },
      payload: { answer: "最开始的紫杉限流阈值是什么？" } });
    assert.equal(res.statusCode, 202);
    for (let i = 0; i < 100 && store.task(task.id).receipt?.runID !== res.json().id; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(store.task(task.id).status, "completed");
    assert.match(sent, /DO_NOT_EXPORT_430/);
    tracing.score({ passed: true, matched: 1, goals: 1, requests: 1, tools: 0 });
  } finally { await app.close(); store.close(); }
  const spans = receiver.spans();
  const attrs = spans.find(s => s.name === "model.generate")!.attrs;
  assert.equal(Number(attrs["langfuse.observation.metadata.history_recalled_passages"]), 1);
  assert.ok(Number(attrs["langfuse.observation.metadata.history_recalled_tokens"]) > 0);
  assert.doesNotMatch(JSON.stringify(spans), /紫杉|DO_NOT_EXPORT/);
});

test("the evaluation board weights cache by input and separates first requests from same-turn work", async () => {
  const { summarizeRuns } = await import(pathToFileURL(resolve("web/observability-stats.js")).href);
  const root = { traceId: "abc", id: "eval", dotID: "chat", evalCase: "chat-recall" };
  const model = { traceId: "abc", parentObservationId: "eval", type: "GENERATION", evalTurn: 1, evalRequest: 1 };
  const calls = [
    { ...model, id: "a", inputTokens: 900, cachedTokens: 0 },
    { ...model, id: "b", evalRequest: 2, inputTokens: 1200, cachedTokens: 400 },
    { ...model, id: "c", evalTurn: 2, inputTokens: 1500, cachedTokens: 1300 },
    { ...model, id: "d", evalTurn: 3, inputTokens: 500, cachedTokens: 100 },
    { ...model, id: "e", evalTurn: 4, inputTokens: 600 },
  ];
  const { cacheStages } = summarizeRuns([root], [...calls.reverse(), calls[0]]);
  assert.deepEqual(cacheStages.first, { cached: 0, input: 900, count: 1, missing: 0 });
  assert.deepEqual(cacheStages.followUp, { cached: 1400, input: 2000, count: 2, missing: 1 });
  assert.deepEqual(cacheStages.additional, { cached: 400, input: 1200, count: 1, missing: 0 });
});

test("a standalone group evaluation keeps routing and generation under its root, even on failed grading", async t => {
  const receiver = await collector(t);
  const trace = evaluationTracing({ ...spec, id: "group-owner", dot: "group" }, receiver.env)!;
  const fixture = fixtureModel({ mode: "chat" } as Task);
  try {
    await trace.route("turn", "room", fixture, async provider => {
      const stream = await provider!.streamFn(provider!.model, normalizeContext({ messages: [] }));
      await stream.result();
      return { action: "clarify" };
    });
    trace.score({ passed: false, goals: 2, matched: 1, requests: 1, tools: 0 });
  } finally {
    await trace.close();
  }
  const spans = receiver.spans();
  const root = spans.find(s => !s.parentSpanId)!;
  const route = spans.find(s => s.name === "personal-dot.group.route")!;
  assert.equal(root.attrs["langfuse.observation.metadata.status"], "failed");
  assert.equal(route.parentSpanId, root.spanId);
  assert.equal(route.attrs["session.id"], undefined);
  assert.equal(spans.find(s => s.name === "model.generate")?.parentSpanId, route.spanId);
});

test("evaluation tracing is optional and unfinished cases are never scored as successful", async t => {
  const receiver = await collector(t);
  assert.equal(evaluationTracing(spec, {}), undefined);
  assert.equal(evaluationTracing(spec, { ...receiver.env, PERSONAL_DOT_EVAL_TRACING: "0" }), undefined);
  const tracing = evaluationTracing(spec, receiver.env)!;
  await tracing.close();
  assert.equal(receiver.spans()[0]?.attrs["langfuse.observation.metadata.status"], "failed");
});
