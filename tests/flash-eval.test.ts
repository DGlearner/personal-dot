import { test } from "node:test";
import assert from "node:assert/strict";
import { flashCases, grade, requestMeter } from "../scripts/eval/flash-suite.js";
import { interviewReview } from "../src/agents/interview-review/index.js";
import { syntheticTask, withStore } from "../scripts/eval/support.js";
import { GitWorkspace } from "../src/infra/git.js";

test("explicit single answer feedback can use record_review without creating a transcript draft", () =>
  withStore(async store => {
    const task = syntheticTask("review", "single");
    task.prompt = flashCases.find(q => q.id === "review-quote")!.prompt;
    store.saveTask(task);
    const result = await interviewReview.prepare({ task, store, git: new GitWorkspace(), modelAvailable: true,
      run: { id: "r", taskID: task.id, status: "planning", createdAt: task.createdAt, configuration: "fixture" },
      runWorkflow: async () => { throw new Error("UNEXPECTED_BREAKDOWN"); },
      signal: new AbortController().signal, event() {} });
    assert.ok("tools" in result && result.tools.some(t => t.name === "record_review"));
  }));

test("flash eval keeps each question within its request budget, without retries or redirects", async () => {
  assert.equal(flashCases.reduce((n, q) => n + q.limit, 0), 12);
  let calls = 0;
  const meter = requestMeter(1, async (_, opts) => {
    assert.equal(opts?.redirect, "error");
    ++calls;
    return new Response("", { status: 429 });
  });
  await assert.rejects(meter.fetch("https://example.com"), /INVALID_ORIGIN/);
  await meter.fetch("https://api.deepseek.com/chat/completions");
  await assert.rejects(meter.fetch("https://api.deepseek.com/chat/completions"), /REQUEST_CAP/);
  assert.equal(calls, 1);
  assert.equal(meter.requests, 1);
});

test("flash grades require exact group membership, retained context and clean resume facts", () => {
  const score = (id: string, values: Parameters<typeof grade>[1]) =>
    Object.values(grade(flashCases.find(q => q.id === id)!, values)).every(Boolean);
  assert.ok(score("group-owner", { route: { action: "new_task", ownerId: "editor" } }));
  assert.ok(!score("group-owner", { route: { action: "new_task", ownerId: "editor", respondentIds: ["editor", "tester"] } }));
  assert.ok(score("chat-recall", { texts: ["收到", "LIME-47"] }));
  assert.ok(!score("chat-recall", { texts: ["收到", "LIME-48"] }));
  assert.ok(!score("resume-facts", { receipt: { runID: "r", conclusion: "降低 80%", citations: [], gaps: [] } }));
});
