import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { cacheProtocol } from "../scripts/eval/cache-probe.js";
import { syntheticTask, withStore } from "../scripts/eval/support.js";
import { GitWorkspace } from "../src/infra/git.js";
import { configuredModel } from "../src/infra/model.js";
import { createApp } from "../src/server.js";

test("Pi serializes the ten-turn review probe with a stable prefix after a draft rename", async () => {
  const { questions, expected } = cacheProtocol(["--long", "review"]);
  const provider = configuredModel({ PERSONAL_DOT_MODEL: "deepseek-v4-flash",
    PERSONAL_DOT_MODEL_URL: "http://127.0.0.1:1/v1", PERSONAL_DOT_PROVIDER_FLAVOR: "deepseek",
    PERSONAL_DOT_API_KEY: "local-test" })!;
  const requests: { messages: unknown[]; tools: unknown }[] = [];
  // Intercept after Pi serialization. No credentials, network or simulated cache hits.
  const model = { ...provider, streamFn: ((m, context, options) => provider.streamFn(m, context, {
    ...options, maxRetries: 0, fetch: async (_url, init) => {
      const content = expected[requests.length];
      requests.push(JSON.parse(String(init?.body)));
      const chunk = { id: "local", object: "chat.completion.chunk", created: 1, model: m.id,
        choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };
      return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } });
    },
  })) satisfies typeof provider.streamFn };
  await withStore(async store => {
    const task = syntheticTask("review", "probe");
    store.saveTask({ ...task, prompt: "整理这份面试问答。", status: "completed" });
    store.event(task.id, "draft", "run_stopped", { status: "completed", receipt: {
      runID: "draft", conclusion: "已整理问答", citations: [], gaps: [],
      review: { draftID: "draft", summaryTitle: "PRIVATE-TITLE", summaryMarkdown: "PRIVATE-BODY" },
    } });
    const app = createApp({ store, git: new GitWorkspace(), model });
    try {
      for (const [turn, answer] of questions.entries()) {
        if (turn === 1) store.put("workspace_review_title", { id: "draft", title: "PRIVATE-RENAME" });
        const res = await app.inject({ method: "POST", url: "/api/tasks/probe/runs", payload: { answer },
          headers: { host: "localhost", "idempotency-key": "wire-review-" + turn } });
        assert.equal(res.statusCode, 202);
        for (let n = 0; n < 500 && store.task(task.id).receipt?.runID !== res.json().id; n++) await delay(5);
        assert.equal(store.task(task.id).status, "completed");
        assert.equal(requests.length, turn + 1);
        const { messages, tools } = requests[turn]!;
        assert.doesNotMatch(JSON.stringify(messages), /PRIVATE-/);
        if (!turn) continue;
        assert.ok(JSON.stringify(messages).includes(expected[turn]!), "missing evidence at turn " + (turn + 1));
        const previous = requests[turn - 1]!;
        assert.equal(messages.length, previous.messages.length + 2);
        assert.deepEqual(messages.slice(0, -2), previous.messages);
        assert.deepEqual(tools, previous.tools);
      }
    } finally { await app.close(); }
  });
});
