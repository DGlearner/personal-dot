import assert from "node:assert/strict";
import { test } from "node:test";
import { TaskPlan } from "../src/agents/task-plan.js";
import type { TaskPlanSnapshot } from "../src/types.js";

const receipt = { runID: "run", conclusion: "已完成", citations: [], gaps: [] };

test("plans track goals out of order and ignore duplicate or regressive progress", () => {
  const events: TaskPlanSnapshot[] = [];
  const plan = new TaskPlan(["整理资料", "核对来源"], snapshot => events.push(snapshot));
  plan.update(2, "completed");
  plan.update(2, "blocked", "重复反馈");
  plan.update(1, "running");
  plan.update(1, "running");
  plan.update(1, "blocked", "缺少转写");
  assert.equal(events.length, 4);
  assert.equal(events[0]?.steps[1]?.status, "pending");
  assert.equal(plan.stalled, true);
  assert.equal(plan.completed, false);
  const partial = plan.finalize({ status: "completed", receipt, commit: () => assert.fail("premature commit") });
  assert.equal(partial.status, "awaiting_user");
  assert.equal(partial.reason, "PLAN_INCOMPLETE");
  assert.equal(partial.commit, undefined);
  assert.match(partial.receipt.conclusion, /整理资料.*缺少转写/);
  plan.update(1, "completed");
  assert.equal(plan.stalled, false);
  assert.equal(plan.completed, true);
  assert.equal(plan.finalize({ status: "completed", receipt }).status, "completed");
  assert.equal(partial.receipt.taskPlan?.steps[0]?.status, "blocked");
});

test("invalid steps are rejected and budget or cancellation outcomes keep their original reason", () => {
  for (const labels of [[], [" "], ["a", "Ａ"], ["x".repeat(101)], Array.from({length: 9}, (_, i) => String(i))])
    assert.throws(() => new TaskPlan(labels), /INVALID_TASK_PLAN/);
  const plan = new TaskPlan(["A", "B"]);
  assert.throws(() => plan.update(3, "completed"), /INVALID_PLAN_STEP/);
  assert.throws(() => plan.update(1, "blocked", " "), /PLAN_BLOCK_REASON_REQUIRED/);
  for (const [status, reason] of [["cancelled", "RUN_CANCELLED"], ["awaiting_user", "BUDGET_EXHAUSTED"]] as const) {
    const result = plan.finalize({ status, reason, receipt });
    assert.equal(result.reason, reason);
    assert.equal(result.status, status);
    assert.equal(result.receipt.taskPlan?.steps.length, 2);
  }
});
