import assert from "node:assert/strict";
import { test } from "node:test";
import { createAssistantMessageEventStream, normalizeContext, type AssistantMessage } from "@earendil-works/pi-ai";
import { deepSeekUsage, withDeepSeekUsage } from "../src/infra/deepseek-usage.js";
import { fixtureModel, recordModelUsage } from "../src/infra/model.js";
import type { RunUsage, Task } from "../src/types.js";

test("DeepSeek raw usage survives the terminal event and aggregates without counting cache twice", async () => {
  const { model } = fixtureModel({} as Task);
  const usage: RunUsage = {
    source: "provider", requests: 3, reportedRequests: 0, input: 0, output: 0,
    cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  };
  const responses = [
    { prompt_tokens: 100, completion_tokens: 12, total_tokens: 113,
      prompt_cache_hit_tokens: 72, prompt_cache_miss_tokens: 28 },
    { prompt_tokens: 30, completion_tokens: 4, total_tokens: 34, prompt_cache_hit_tokens: 0 },
    undefined,
  ];
  const next = withDeepSeekUsage(async (_model, _context, options) => {
    const raw = responses.shift();
    const stream = createAssistantMessageEventStream();
    await options?.onProviderStreamEvent?.({ choices: [] }, model);
    if (raw) await options?.onProviderStreamEvent?.({ choices: [], usage: raw }, model);
    const message: AssistantMessage = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id,
      content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: Date.now(),
      usage: { input: 999, output: 999, cacheRead: 0, cacheWrite: 0, totalTokens: 1998,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    stream.push({ type: "done", reason: "stop", message });
    return stream;
  });
  for (let index = 0; index < usage.requests; index++) {
    const stream = await next(model, normalizeContext({ messages: [] }));
    for await (const event of stream) {
      assert.equal(event.type, "done");
      assert.deepEqual(event.message.usage, (await stream.result()).usage);
    }
    const message = await stream.result();
    if (index === 2) assert.equal(deepSeekUsage(message.usage), null);
    recordModelUsage(usage, message.usage);
  }
  assert.equal(usage.reportedRequests, 2);
  assert.equal(usage.totalTokens, 147);
  assert.equal(usage.input + usage.cacheRead + usage.cacheWrite, 130);
  assert.equal(usage.cacheRead, 72);
  assert.equal(usage.output, 16);
});
