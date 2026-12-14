import assert from "node:assert/strict";
import { RunCheckpoints, type CheckpointSpec } from "../../src/agents/checkpoint.js";
import { TaskPlan } from "../../src/agents/task-plan.js";
import type { Run } from "../../src/types.js";
import { syntheticTask, withStore, type RunCase } from "./support.js";

export async function frameworkCases(runCase: RunCase) {
  for (const scenario of ["resume", "cancelled", "old-version", "foreign-task"] as const) {
    await runCase("通用断点", "checkpoint-" + scenario, "生产模块", () => withStore(async store => {
      const task = syntheticTask("inspect", "checkpoint");
      const previous: Run = { id: "first", taskID: task.id, createdAt: task.createdAt,
        status: "executing", configuration: "offline" };
      const spec: CheckpointSpec<{ cursor: number }> = { kind: "sample_checkpoint", version: 1,
        dotID: task.dotID, valid: data => Number.isInteger(data.cursor) };
      const signal = new AbortController().signal;
      store.saveTask({ ...task, runID: previous.id, status: "executing" });
      new RunCheckpoints(store, task, previous, signal).open(spec).save({ cursor: 3 });
      store.put("run", { ...previous, status: "failed", taskID: scenario === "foreign-task" ? "other" : task.id,
        reason: scenario === "cancelled" ? "RUN_CANCELLED" : "RUN_INTERRUPTED" });
      const current = { ...previous, id: "second" };
      store.saveTask({ ...task, runID: current.id, status: "executing" });
      const recovery = new RunCheckpoints(store, { ...task, status: "awaiting_user", runID: previous.id }, current, signal);
      const entry = recovery.open({ ...spec, version: scenario === "old-version" ? 2 : 1 }).load();
      assert.equal(entry?.cursor, scenario === "resume" ? 3 : undefined);
    }));
  }
  for (const complete of [false, true]) {
    await runCase("通用任务计划", complete ? "plan-complete" : "plan-false-done", "生产模块", () => {
      const plan = new TaskPlan(["查实现", "核对断言"]);
      plan.update(1, "completed");
      if (complete) plan.update(2, "completed");
      const outcome = plan.finalize({ status: "completed", receipt: { runID: "sample", conclusion: "已完成", citations: [], gaps: [] } });
      assert.equal(outcome.status, complete ? "completed" : "awaiting_user");
      if (!complete) assert.match(outcome.receipt.gaps.join(" "), /核对断言/);
    });
  }
}
