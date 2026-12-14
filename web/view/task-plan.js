import { element } from "../core/dom.js";

export function showPlan(run, plan) {
  if (!run || !plan?.steps?.length) return;
  if (!run.plan) {
    run.plan = element("details", undefined, "reply-details task-plan");
    run.status.after(run.plan);
  }
  const count = plan.steps.filter(step => step.status === "completed").length;
  const blocked = plan.steps.filter(step => step.status === "blocked").length;
  const summary = element("summary", "任务进度 · 已完成 " + count + "/" + plan.steps.length +
    (blocked ? " · " + blocked + " 项受阻" : ""));
  const list = element("ol");
  const names = { pending: "待处理", running: "进行中", completed: "已完成", blocked: "受阻" };
  for (const step of plan.steps) {
    list.append(element("li", names[step.status] + " · " + step.objective + (step.reason ? "（" + step.reason + "）" : "")));
  }
  run.plan.replaceChildren(summary, list);
}
