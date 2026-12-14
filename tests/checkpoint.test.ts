import { test } from "node:test";
import assert from "node:assert/strict";
import { RunCheckpoints, type CheckpointSpec } from "../src/agents/checkpoint.js";
import { investigationSpec } from "../src/agents/zhuma/checkpoint.js";
import { Store } from "../src/infra/db.js";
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
