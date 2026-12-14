import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { test } from "node:test";
import { createAssistantMessageEventStream, normalizeContext, type AssistantMessage } from "@earendil-works/pi-ai";
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node";
import { demoRepo } from "../scripts/demo-repo.js";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import { configuredTracing, RunTracing } from "../src/infra/langfuse.js";
import { fixtureModel } from "../src/infra/model.js";
import { LangfuseReader } from "../src/infra/langfuse-reader.js";
import { createApp } from "../src/server.js";
import type { Task } from "../src/types.js";

test("generation records only the first visible text delta as completion start", async (t) => {
  const exporter = new InMemorySpanExporter();
  const tracer = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const tracing = new RunTracing(tracer);
  t.after(() => tracing.close());
  const fixture = fixtureModel({} as Task);
  const context = normalizeContext({ messages: [] });
  const original = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant", api: fixture.model.api, provider: fixture.model.provider, model: fixture.model.id,
    content: [{ type: "text", text: "private-visible-output" }], timestamp: Date.now(), stopReason: "stop",
    usage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 6,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
  const first = Date.now() + 100;
  let clock = first - 50;
  t.mock.method(Date, "now", () => clock);
  const traced = tracing.model({ ...fixture, streamFn: () => original }, undefined, () => ({}));
  const stream = await traced.streamFn(traced.model, context);
  const events = stream[Symbol.asyncIterator]();
  original.push({ type: "thinking_delta", contentIndex: 0, delta: "private-thinking", partial: message });
  assert.equal((await events.next()).value?.type, "thinking_delta");
  original.push({ type: "toolcall_delta", contentIndex: 0, delta: "private-tool-args", partial: message });
  assert.equal((await events.next()).value?.type, "toolcall_delta");
  original.push({ type: "text_delta", contentIndex: 0, delta: "  ", partial: message });
  assert.equal((await events.next()).value?.type, "text_delta");
  clock = first;
  original.push({ type: "text_delta", contentIndex: 0, delta: "private-visible", partial: message });
  assert.equal((await events.next()).value?.type, "text_delta");
  clock += 100;
  original.push({ type: "text_delta", contentIndex: 0, delta: "-output", partial: message });
  original.push({ type: "done", reason: "stop", message });
  assert.equal((await stream.result()).usage.totalTokens, 6);

  const noDeltas = createAssistantMessageEventStream();
  const doneOnly = tracing.model({ ...fixture, streamFn: () => noDeltas }, undefined, () => ({}));
  const doneStream = await doneOnly.streamFn(doneOnly.model, context);
  noDeltas.push({ type: "done", reason: "stop", message });
  assert.equal((await doneStream.result()).stopReason, "stop");
  await tracer.forceFlush();
  const [withText, withoutText] = exporter.getFinishedSpans();
  assert.equal(withText?.attributes["langfuse.observation.completion_start_time"], new Date(first).toISOString());
  assert.equal(withoutText?.attributes["langfuse.observation.completion_start_time"], undefined);
  assert.doesNotMatch(JSON.stringify([withText?.attributes, withoutText?.attributes]), /private-/);
});

test("the observability API reads Langfuse details without returning inputs or outputs", async () => {
  const traceId = "a".repeat(32);
  const root = {
    id: "root", traceId, parentObservationId: null, isRootObservation: true,
    name: "personal-dot.zhuma.inspect", type: "AGENT",
    startTime: "2026-12-07T12:00:00Z", endTime: "2026-12-07T12:00:02Z",
    metadata: { status: "completed", model_requests: 1, total_tokens: 24,
      group_id: "group", task_id: "task", run_id: "run" },
    input: "private-content", output: "private-content",
  };
  let auth: string | undefined;
  const receiver = createServer((request, response) => {
    auth = request.headers.authorization;
    const url = new URL(request.url!, "http://localhost");
    if (url.pathname !== "/api/public/v2/observations") {
      response.writeHead(404).end();
      return;
    }
    let body;
    if (url.searchParams.has("cursor")) {
      body = { data: [{
        ...root, id: "model", name: "model.generate", type: "GENERATION",
        isRootObservation: false, parentObservationId: root.id, usageDetails: { total: 24 },
      }] };
    } else if (url.searchParams.get("traceId") === traceId) {
      body = { data: [root], meta: { cursor: "next-page" } };
    } else {
      body = { data: [root, { ...root, name: "another-app" }] };
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const address = receiver.address();
  assert.ok(address && typeof address === "object");
  const store = new Store(":memory:");
  store.event("task", "run", "run_started", { autoClaim: true, answer: "private-content" });
  store.event("task", "run", "dot_question", { requestID: "exchange", from: "zhuma", to: "review", question: "private-content" });
  store.event("task", "run", "dot_answer", { requestID: "exchange", from: "review", to: "zhuma", status: "completed", answer: "private-content" });
  store.event("task", "run", "run_stopped", { status: "completed", receipt: { conclusion: "private-content" } });
  store.event("task", "other-run", "run_stopped", { status: "completed" });
  const app = createApp({ store, git: new GitWorkspace(), langfuseReader: new LangfuseReader({
    baseUrl: "http://127.0.0.1:" + address.port, publicKey: "test-public", secretKey: "test-secret",
  }) });
  const get = (url: string) => app.inject({ method: "GET", url, headers: { host: "127.0.0.1" } });
  try {
    assert.match((await get("/observability")).body, /\/assets\/observability\.js/);
    const recent = await get("/api/observability/runs");
    assert.equal(recent.statusCode, 200, recent.body);
    assert.equal(recent.json().runs.length, 1);
    assert.equal(recent.json().runs[0].durationMs, 2000);
    const detail = await get("/api/observability/runs/" + traceId);
    assert.equal(detail.statusCode, 200, detail.body);
    assert.equal(detail.json().observations[1].parentObservationId, root.id);
    const events = detail.json().groupEvents;
    assert.deepEqual(events.map(({ type }: { type: string }) => type), ["run_started", "dot_question", "dot_answer", "run_stopped"]);
    assert.equal(events[0].autoClaim, 1);
    assert.equal(events[1].delegationID, events[2].delegationID);
    assert.equal(events[3].replyRecorded, 1);
    assert.doesNotMatch(recent.body + detail.body, /private-content|test-secret/);
    assert.equal(auth, "Basic " + Buffer.from("test-public:test-secret").toString("base64"));
  } finally {
    await app.close();
    store.close();
    receiver.close();
  }
});

test("a real OTLP export groups Agent spans and omits task contents", async () => {
  const requests: { url?: string; body: string }[] = [];
  const receiver = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    requests.push({
      url: request.url,
      body: (request.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body).toString(),
    });
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const address = receiver.address();
  assert.ok(address && typeof address === "object");
  const tracing = configuredTracing({
    LANGFUSE_BASE_URL: "http://127.0.0.1:" + address.port,
    LANGFUSE_PUBLIC_KEY: "pk-lf-test",
    LANGFUSE_SECRET_KEY: "sk-lf-test",
  })!;
  const store = new Store(":memory:");
  const directory = await mkdtemp(join(tmpdir(), "personal-dot-otel-"));
  const app = createApp({ store, git: new GitWorkspace(join(directory, "private")), tracing });
  const prompt = "查证答案常量 private-task-sentinel";
  const headers = { host: "127.0.0.1", "content-type": "application/json" };
  let taskID = "";
  let runID = "";
  try {
    const registered = await app.inject({
      method: "POST", url: "/api/repositories",
      headers: { ...headers, "idempotency-key": "langfuse-repo" },
      payload: { path: demoRepo(directory) },
    });
    assert.equal(registered.statusCode, 200, registered.body);
    const created = await app.inject({
      method: "POST", url: "/api/tasks",
      headers: { ...headers, "idempotency-key": "langfuse-task" },
      payload: { mode: "inspect", prompt, repositoryID: registered.json().repository.id },
    });
    assert.equal(created.statusCode, 200, created.body);
    taskID = created.json().id;
    const started = await app.inject({
      method: "POST", url: "/api/tasks/" + taskID + "/runs",
      headers: { ...headers, "idempotency-key": "langfuse-run" },
      payload: {},
    });
    assert.equal(started.statusCode, 202, started.body);
    runID = started.json().id;
    for (let attempt = 0; store.task(taskID).status !== "completed" && attempt < 100; attempt++)
      await delay(20);
    assert.ok(store.task(taskID).receipt?.citations.length);
  } finally {
    try {
      await app.close();
    } finally {
      store.close();
      receiver.close();
      await rm(directory, { recursive: true, force: true });
    }
  }

  assert.ok(requests.length > 0);
  const spans = requests.flatMap(({ url, body }) => {
    assert.equal(url, "/api/public/otel/v1/traces");
    assert.doesNotMatch(body, /private-task-sentinel|TODO personal-dot fixture|sk-lf-test/);
    return JSON.parse(body).resourceSpans.flatMap((resource: any) =>
      resource.scopeSpans.flatMap((scope: any) => scope.spans));
  });
  const root = spans.find(({ name }) => name === "personal-dot.zhuma.inspect");
  assert.ok(root);
  const attributes = JSON.stringify(root.attributes);
  assert.ok(attributes.includes(taskID) && attributes.includes(runID));
  assert.match(attributes, /session\.id/);
  assert.match(attributes, /completed/);
  const generation = spans.find(({ name }) => name === "model.generate");
  const tool = spans.find(({ name }) => name === "read_repo_lines");
  assert.ok(generation && tool, JSON.stringify(spans.map(({ name }) => name)));
  for (const child of [generation, tool]) {
    assert.equal(child.traceId, root.traceId);
    assert.equal(child.parentSpanId, root.spanId);
  }
  assert.match(JSON.stringify(generation.attributes), /usage_details/);
  assert.match(JSON.stringify(generation.attributes), /metadata\.history_scope/);
  assert.match(JSON.stringify(generation.attributes), /metadata\.history_truncated/);
  assert.match(JSON.stringify(generation.attributes), /metadata\.history_messages/);
  assert.doesNotMatch(JSON.stringify(generation.attributes), /excerptThrough/);
});
