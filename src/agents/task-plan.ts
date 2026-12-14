import type { PlanStep, TaskPlanSnapshot } from "../types.js";
import type { RunOutcome } from "./definition.js";

export const maxPlanSteps = 8;

// Numbering stays stable for the entire run. Dots decide what constitutes proof.
export class TaskPlan {
  private readonly steps: PlanStep[];

  constructor(objectives: readonly string[], private readonly changed?: (plan: TaskPlanSnapshot) => void) {
    const labels = objectives.map(label => label.trim());
    if (!labels.length || labels.length > maxPlanSteps || labels.some(label => !label || label.length > 100) ||
        new Set(labels.map(label => label.normalize("NFKC").toLowerCase())).size !== labels.length)
      throw new Error("INVALID_TASK_PLAN");
    this.steps = labels.map((objective, index) => ({ id: index + 1, objective, status: "pending" }));
    changed?.(this.snapshot());
  }

  snapshot(): TaskPlanSnapshot {
    return { steps: this.steps.map(step => ({ ...step })) };
  }

  get unfinished() {
    return this.snapshot().steps.filter(step => step.status !== "completed");
  }

  get completed() {
    return this.steps.every(step => step.status === "completed");
  }

  get stalled() {
    return !this.completed && this.steps.every(step => step.status === "blocked" || step.status === "completed");
  }

  update(id: number, status: "running" | "blocked" | "completed", reason?: string) {
    const step = this.steps[id - 1];
    if (!Number.isInteger(id) || !step) throw new Error("INVALID_PLAN_STEP");
    const detail = status === "blocked" ? reason?.trim().slice(0, 300) : undefined;
    if (status === "blocked" && !detail) throw new Error("PLAN_BLOCK_REASON_REQUIRED");
    if (step.status === "completed" || (step.status === status && step.reason === detail)) return;
    this.steps[id - 1] = { id, objective: step.objective, status, ...(detail ? { reason: detail } : {}) };
    this.changed?.(this.snapshot());
  }

  // Every exit path, including text-only answers, passes this check.
  finalize(outcome: RunOutcome): RunOutcome {
    const receipt = { ...outcome.receipt, taskPlan: this.snapshot() };
    if (outcome.status !== "completed" || this.completed) return { ...outcome, receipt };
    const missing = this.unfinished.map(step => step.objective + (step.reason ? "（" + step.reason + "）" : ""));
    return { status: "awaiting_user", reason: "PLAN_INCOMPLETE", receipt: {
      ...receipt, conclusion: "本轮还有未完成的目标。\n" + missing.map(item => "- " + item).join("\n"),
      gaps: [...new Set([...receipt.gaps, ...missing])],
    } };
  }
}
