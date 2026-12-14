import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { RunCheckpoints, type CheckpointSpec } from "../src/agents/checkpoint.js";
import { transcriptSpec } from "../src/agents/interview-review/checkpoint.js";
import { investigationSpec } from "../src/agents/zhuma/checkpoint.js";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import { fixtureModel, type PiModel } from "../src/infra/model.js";
import { createApp } from "../src/server.js";
import type { Run, Task } from "../src/types.js";

const task: Task = { id: "example", dotID: "review", mode: "review", prompt: "整理面试",
  status: "awaiting_user", runID: "previous", createdAt: new Date().toISOString(), repositoryID: null,
  baseCommitSha: null, allowedPaths: [], worktreePath: null, writeAuthorized: false };
const run: Run = { id: "next", taskID: task.id, status: "planning", createdAt: task.createdAt, configuration: "test" };

test("shared checkpoint ownership, rollback, version and cancellation boundaries", () => {
  const store = new Store(":memory:");
  const spec: CheckpointSpec<{ cursor: number }> = {
    kind: "example_checkpoint", version: 1, dotID: "review", valid: value => Number.isInteger(value.cursor),
  };
  const signal = new AbortController();
  try {
    const old = { ...run, id: "previous", status: "failed", reason: "RUN_INTERRUPTED" };
    store.put("run", old);
    store.saveTask({ ...task, runID: run.id, status: "executing" });
    store.put(spec.kind, { id: task.id, runID: old.id, cursor: 7, version: 1, dotID: task.dotID });
    const manager = new RunCheckpoints(store, task, run, signal.signal);
    const slot = manager.open(spec);
    assert.equal(slot.load()?.cursor, 7);
    assert.equal(manager.open({ ...spec, version: 2 }).load(), undefined);
    assert.equal(manager.open({ ...spec, dotID: "resume" }).load(), undefined);
    assert.equal(new RunCheckpoints(store, { ...task, groupID: "g" }, run, signal.signal).open(spec).load(), undefined);
    store.put("run", { ...old, reason: "RUN_CANCELLED" });
    assert.equal(manager.open(spec).load(), undefined);
    slot.save({ cursor: 8 });
    assert.throws(() => store.transaction(() => { manager.finish(); throw new Error("rollback"); }), /rollback/);
    assert.equal(store.require<{ cursor: number }>(spec.kind, task.id).cursor, 8);
    store.saveTask({ ...task, runID: "newer", status: "executing" });
    assert.throws(() => slot.save({ cursor: 9 }), /CHECKPOINT_STALE/);
    signal.abort();
    assert.throws(() => slot.save({ cursor: 10 }), /abort/i);
  } finally { store.close(); }
});

test("pre-framework investigation record can still be loaded after an interruption", () => {
  const store = new Store(":memory:");
  try {
    const original: Task = { ...task, dotID: "zhuma", mode: "inspect" };
    store.saveTask({ ...original, runID: run.id, status: "executing" });
    store.put("run", { ...run, id: "previous", status: "failed", reason: "RUN_INTERRUPTED" });
    store.put(investigationSpec.kind, { id: task.id, version: 1, runID: "previous",
      source: { repositoryID: "repo", commitSha: "sha", readScope: "." }, question: "legacy", nextChecks: [], guide: false });
    const manager = new RunCheckpoints(store, original, run, new AbortController().signal);
    assert.equal(manager.open(investigationSpec).load()?.question, "legacy");
  } finally { store.close(); }
});

test("restart resumes the first unread interview chunk, keeps offsets, and commits only a draft", async t => {
  const root = await mkdtemp(join(tmpdir(), "dot-review-resume-"));
  const path = join(root, "review.sqlite");
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const source = "面试官：如何恢复任务？" + "甲".repeat(1510) + "面试官：如何验证进度？" + "乙".repeat(230);
  const calls: string[] = [];
  let captured: { offset: number; id: string } | undefined;
  let store = new Store(path);
  const fixture = fixtureModel(task);
  const model: PiModel = { ...fixture, streamFn(model, context) {
    const last = context.messages.at(-1)!;
    assert.equal(last.role, "user");
    const { text } = JSON.parse(String(last.content));
    calls.push(text);
    if (calls.length === 2) captured = store.require(transcriptSpec.kind, task.id);
    const quote = text.slice(0, 10);
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "toolUse", message: {
      role: "assistant", api: model.api, model: model.id, provider: model.provider,
      stopReason: "toolUse", timestamp: Date.now(),
      usage: { input: 10, output: 10, totalTokens: 20, cacheRead: 0, cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "toolCall", id: "extract", name: "record_interview_segments", arguments: {
        segments: [{ kind: "question", startQuote: quote, endQuote: quote, topic: "任务恢复", analysis: "验证进度" }],
      } }],
    } });
    return stream;
  } };
  const git = new GitWorkspace();
  let app = createApp({ store, git, model });
  const headers = { host: "localhost", "idempotency-key": "first-run" };
  const waitForStop = async () => {
    for (let i = 0; i < 200 && ["planning", "executing"].includes(store.task(task.id).status); ++i) await delay(10);
    assert.equal(store.task(task.id).status, "completed");
  };
  try {
    store.saveTask({ ...task, prompt: source, runID: undefined, status: "created" });
    const url = "/api/tasks/" + task.id + "/runs";
    // Capture a real in-flight checkpoint and replay its durable state after reopening.
    const first = await app.inject({ method: "POST", url, headers, payload: {} });
    assert.equal(first.statusCode, 202, first.body);
    await waitForStop();
    assert.equal(calls.length, 2);
    assert.ok(captured);
    assert.equal(captured.offset, calls[0]!.length);
    assert.equal(store.get(transcriptSpec.kind, task.id), undefined);
    const interrupted = store.require<Run>("run", first.json().id);
    await app.close();
    store.close();
    store = new Store(join(root, "restart.sqlite"));
    store.saveTask({ ...task, prompt: source, status: "executing", runID: interrupted.id });
    store.put("run", { ...interrupted, status: "executing" });
    store.put(transcriptSpec.kind, captured);
    store.close();
    store = new Store(join(root, "restart.sqlite"));
    app = createApp({ store, git, model });
    await app.ready();
    assert.equal(calls.length, 2);
    const result = await app.inject({ method: "POST", url, headers: { ...headers, "idempotency-key": "resume-run" },
      payload: { answer: "继续" } });
    assert.equal(result.statusCode, 202, result.body);
    await waitForStop();
    assert.equal(calls.length, 3);
    assert.equal(calls[2], calls[1]);
    const receipt = store.task(task.id).receipt!;
    assert.equal(receipt.review?.breakdown?.sourceText, source);
    assert.deepEqual(receipt.review?.segments?.map(s => s.start), [0, captured.offset]);
    assert.equal(store.get(transcriptSpec.kind, task.id), undefined);
    assert.equal(store.list("workspace_review").length, 0);
  } finally { await app.close(); store.close(); }
});
