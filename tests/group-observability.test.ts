import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { InMemorySpanExporter, NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import { RunTracing } from "../src/infra/langfuse.js";
import { fixtureModel, type PiModel } from "../src/infra/model.js";
import { createApp } from "../src/server.js";
import type { Task } from "../src/types.js";

test("two concurrent group turns correlate route, root, peer and final result", async () => {
  const fixture = fixtureModel({} as Task);
  const exporter = new InMemorySpanExporter();
  const tracerProvider = new NodeTracerProvider({ spanProcessors: [new LangfuseSpanProcessor({
    exporter, shouldExportSpan: () => true, publicKey: "pk-lf-test", secretKey: "sk-lf-test",
    exportMode: "immediate", mediaUploadEnabled: false,
  })] });
  const tracing = new RunTracing(tracerProvider);
  let routingCalls = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const model: PiModel = { ...fixture, async streamFn(model, context, options) {
    const routing = options?.maxTokens === 384;
    const clarify = context.messages.some((message) => message.role === "user" &&
      JSON.stringify(message.content).includes("PRIVATE_CLARIFY"));
    if (routing && !clarify) {
      if (++routingCalls === 2) release();
      await Promise.race([barrier, delay(1500)]);
      assert.equal(routingCalls, 2);
    }
    const content = !routing ? "PRIVATE_REPLY" : clarify ? '{"action":"clarify"}'
      : '{"action":"new_task","ownerId":"review","respondentIds":["review","resume"]}';
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "stop", message: {
      role: "assistant", content: [{ type: "text", text: content }],
      api: model.api, model: model.id, provider: model.provider, timestamp: Date.now(), stopReason: "stop",
      usage: { input: 8, output: 2, totalTokens: 10, cacheRead: 0, cacheWrite: 0,
        cost: { input: 0.001, output: 0.001, total: 0.002, cacheRead: 0, cacheWrite: 0 } },
    } });
    return stream;
  } };
  const store = new Store(":memory:");
  const app = createApp({ store, git: new GitWorkspace(), model, tracing });
  let serial = 0;
  const post = (url: string, payload: object, key = "turn-test-" + ++serial) =>
    app.inject({ method: "POST", url, payload, headers: { host: "127.0.0.1", "idempotency-key": key } });
  const get = (url: string) => app.inject({ method: "GET", url, headers: { host: "127.0.0.1" } });
  try {
    const group = (await post("/api/groups", { name: "观测", memberIDs: ["review", "resume"] })).json();
    const routeURL = "/api/groups/" + group.id + "/route";
    const messages = ["分别从两个角度给建议 PRIVATE_ONE", "分别从两个角度给建议 PRIVATE_TWO"];
    const routes = await Promise.all(messages.map(async (message, index) => {
      const response = await post(routeURL, { message }, "route-turn-" + index);
      assert.equal(response.statusCode, 200, response.body);
      return response.json();
    }));
    assert.notEqual(routes[0].turnID, routes[1].turnID);
    assert.deepEqual((await post(routeURL, { message: messages[0] }, "route-turn-0")).json(), routes[0]);
    assert.equal(routingCalls, 2);

    const runs = await Promise.all(routes.map(async (route, index) => {
      const task = (await post("/api/tasks", { groupID: group.id, mode: "review", prompt: messages[index] })).json();
      const url = "/api/tasks/" + task.id + "/runs";
      const payload = { autoClaim: true, turnID: route.turnID, mentions: route.respondentIds };
      const response = await post(url, payload);
      assert.equal(response.statusCode, 202, response.body);
      const retry = await post(url, payload);
      assert.equal(retry.statusCode, 202, retry.body);
      assert.equal(retry.json().id, response.json().id);
      for (let i = 0; i < 200 && !store.events(task.id, 0).some((event) => event.type === "run_stopped"); i++) await delay(10);
      const turn = (await get("/api/observability/turns/" + route.turnID)).json();
      assert.equal(turn.runID, response.json().id);
      assert.equal(turn.groupEvents.at(-1)?.status, "completed");
      assert.equal(turn.groupEvents.at(-1)?.turnID, route.turnID);
      return turn;
    }));

    const metadata = "langfuse.observation.metadata.";
    await tracerProvider.forceFlush();
    assert.notEqual(runs[0].traceID, runs[1].traceID);
    for (const turn of runs) {
      const own = exporter.getFinishedSpans().filter((span) => span.spanContext().traceId === turn.traceID);
      const routing = own.find((span) => span.name === "personal-dot.group.route")!;
      const root = own.find((span) => span.name === "personal-dot.review.review")!;
      const peer = own.find((span) => span.attributes[metadata + "parent_run_id"] === turn.runID)!;
      assert.equal(root.parentSpanContext?.spanId, routing.spanContext().spanId);
      assert.equal(own.filter((span) => span.attributes["langfuse.internal.is_app_root"]).length, 1);
      assert.equal(peer.attributes[metadata + "root_run_id"], turn.runID);
      const calls = own.filter((span) => span.name === "model.generate");
      assert.equal(calls.length, 3);
      assert.equal(calls.filter((span) => span.attributes[metadata + "phase"] === "group_route").length, 1);
      assert.equal(new Set(calls.map((span) => span.attributes[metadata + "model_request_id"])).size, 3);
      for (const call of calls) {
        assert.equal(JSON.parse(String(call.attributes["langfuse.observation.usage_details"])).total, 10);
        assert.equal(JSON.parse(String(call.attributes["langfuse.observation.cost_details"])).total, 0.002);
      }
      for (const span of [routing, root, peer, ...calls])
        assert.equal(span.attributes[metadata + "turn_id"], turn.turnID);
      assert.doesNotMatch(JSON.stringify(own.map((span) => span.attributes)), /PRIVATE_/);
    }

    const clarify = (await post(routeURL, { message: "PRIVATE_CLARIFY" })).json();
    const standalone = (await get("/api/observability/turns/" + clarify.turnID)).json();
    assert.equal(standalone.route.action, "clarify");
    assert.equal(standalone.runID, undefined);
    await tracerProvider.forceFlush();
    assert.equal(exporter.getFinishedSpans().filter((span) => span.spanContext().traceId === standalone.traceID).length, 2);
  } finally {
    await app.close();
    store.close();
  }
});
