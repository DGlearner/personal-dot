import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { LangfuseRateLimit, LangfuseReader } from "../src/infra/langfuse-reader.js";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import { RunTracing } from "../src/infra/langfuse.js";
import { fixtureModel } from "../src/infra/model.js";
import { createApp } from "../src/server.js";
import type { Task } from "../src/types.js";

const settings = { baseUrl: "http://127.0.0.1:3000", publicKey: "test", secretKey: "test" };
const now = new Date("2026-12-09T12:00:00Z");
const root = (index: number) => ({
  id: "root-" + index, traceId: "trace-" + index, startTime: now.toISOString(),
  name: "personal-dot.review.review", parentObservationId: null, type: "AGENT",
});
const child = (index: number) => ({
  ...root(0), id: "child-" + index, parentObservationId: "root-0", type: "GENERATION",
});
const result = (data: unknown[], cursor?: string) => Response.json({ data, meta: { cursor } });

test("dashboard shares pending reads, caches each window briefly, and backs off after 429", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const requests: URL[] = [];
  let limited = true;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests.push(new URL(url));
    return limited
      ? new Response(null, { status: 429, headers: { "Retry-After": "3" } })
      : result([]);
  });
  const reader = new LangfuseReader(settings);
  const first = reader.dashboard(7);
  assert.equal(reader.dashboard(7), first);
  await assert.rejects(first, (error) => error instanceof LangfuseRateLimit && error.retryAfter === 3);
  await assert.rejects(reader.dashboard(30), LangfuseRateLimit);
  assert.equal(requests.length, 1);

  limited = false;
  t.mock.timers.tick(3000);
  const seven = await reader.dashboard(7);
  assert.equal(requests[1]!.searchParams.get("fromStartTime"), seven.window.from);
  assert.equal(requests[1]!.searchParams.get("toStartTime"), seven.window.to);
  assert.equal(Date.parse(seven.window.to) - Date.parse(seven.window.from), 7 * 86_400_000);
  assert.equal(await reader.dashboard(7), seven);
  assert.notEqual(await reader.dashboard(30), seven);
  assert.equal(requests.length, 3);
  t.mock.timers.tick(10_001);
  assert.notEqual(await reader.dashboard(7), seven);
  assert.equal(requests.length, 4);
});

test("dashboard caps roots and children globally and reports each incomplete scan", async (t) => {
  let rootPages = 0;
  let childPages = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const query = new URL(url).searchParams;
    if (query.get("isRootObservation")) {
      rootPages++;
      return result(Array.from({ length: 200 }, (_, index) => root(index)), "more-roots");
    }
    childPages++;
    assert.equal(JSON.parse(query.get("filter")!)[0].value.length <= 30, true);
    return result(Array.from({ length: 200 }, (_, index) => child(index + (childPages - 1) * 200)), "child-" + childPages);
  });
  const dashboard = await new LangfuseReader(settings).dashboard();
  assert.equal(rootPages, 1);
  assert.equal(childPages, 10);
  assert.equal(dashboard.runs.length, 200);
  assert.equal(dashboard.observations.length, 2000);
  assert.equal(dashboard.rootsTruncated, true);
  assert.equal(dashboard.childrenTruncated, true);
  assert.equal(dashboard.truncated, true);
});

test("an exact limit on a final page is complete, while sparse pages still hit the page cap", async (t) => {
  let requests = 0;
  let sparse = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests++;
    const query = new URL(url).searchParams;
    if (sparse) return result([], String(requests));
    if (query.get("isRootObservation")) return result(Array.from({ length: 200 }, (_, index) => root(index)));
    return result([]);
  });
  const complete = await new LangfuseReader(settings).dashboard();
  assert.equal(complete.runs.length, 200);
  assert.equal(complete.truncated, false);
  assert.equal(requests, 8);
  sparse = true;
  requests = 0;
  const incomplete = await new LangfuseReader(settings).dashboard();
  assert.equal(requests, 8);
  assert.equal(incomplete.rootsTruncated, true);
  assert.equal(incomplete.childrenTruncated, false);
});

test("the child page cap applies across trace batches", async (t) => {
  let childPages = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const query = new URL(url).searchParams;
    if (query.get("isRootObservation")) return result(Array.from({ length: 61 }, (_, index) => root(index)));
    childPages++;
    const batch = JSON.parse(query.get("filter")!)[0].value;
    const page = Number(query.get("cursor") ?? 0);
    return result([], batch.includes("trace-0") && page === 6 ? undefined : String(page + 1));
  });
  const dashboard = await new LangfuseReader(settings).dashboard();
  assert.equal(childPages, 12);
  assert.equal(dashboard.rootsTruncated, false);
  assert.equal(dashboard.childrenTruncated, true);
});

test("the dashboard HTTP endpoint validates the window and returns the retry delay", async (t) => {
  const store = new Store(":memory:");
  const app = createApp({ store, git: new GitWorkspace(), langfuseReader: new LangfuseReader(settings) });
  t.after(async () => { await app.close(); store.close(); });
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    new Response(null, { status: 429, headers: { "Retry-After": "10" } }));
  const get = (days: string) => app.inject({ url: "/api/observability/dashboard?days=" + days, headers: { host: "127.0.0.1" } });
  assert.equal((await get("500")).statusCode, 400);
  const responses = await Promise.all([get("1"), get("1")]);
  for (const response of responses) {
    assert.equal(response.statusCode, 429);
    assert.equal(response.headers["retry-after"], "10");
    assert.equal(response.json().error, "LANGFUSE_RATE_LIMITED");
  }
  assert.equal(fetch.mock.callCount(), 1);
});

test("the resume PDF cleanup endpoint traces the model request without resume text", async (t) => {
  const exporter = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const fixture = fixtureModel({} as Task);
  const store = new Store(":memory:");
  const app = createApp({ store, git: new GitWorkspace(), tracing: new RunTracing(provider), model: {
    ...fixture,
    streamFn(model) {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "stop", message: {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: "stop",
        content: [{ type: "text", text: JSON.stringify({
          education: [], experience: [], projects: [], skills: ["PRIVATE_RESUME"], other: [],
        }) }],
        usage: { input: 12, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
          cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
      } });
      return stream;
    },
  } });
  t.after(async () => { await app.close(); store.close(); });
  const response = await app.inject({
    method: "POST", url: "/api/resume/pdf/cleanup", headers: { host: "127.0.0.1" },
    payload: { sections: [{ title: "技能", text: "PRIVATE_RESUME" }] },
  });
  assert.equal(response.statusCode, 200, response.body);
  await provider.forceFlush();
  const spans = exporter.getFinishedSpans();
  assert.deepEqual(spans.map(({ name }) => name), ["model.generate", "personal-dot.resume.pdf"]);
  const [generation, root] = spans;
  assert.equal(generation!.parentSpanContext?.spanId, root!.spanContext().spanId);
  assert.equal(JSON.parse(String(generation!.attributes["langfuse.observation.usage_details"])).total, 20);
  assert.doesNotMatch(JSON.stringify(spans.map(({ attributes }) => attributes)), /PRIVATE_RESUME/);
});
