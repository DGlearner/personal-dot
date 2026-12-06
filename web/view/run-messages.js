import { element } from "../core/dom.js";
import { getDot, labels, state, taskDot, toolLabels } from "../core/state.js";
import { appendMessageTime, flushMarkdown, renderMarkdown, renderReceipt, renderRunUsage, section } from "./messages.js";

import { renderResumeQuestionnaire } from "./composer.js";

export function createRunRenderer(task, renderFrame, selectClaim, resumeFrom, submitResumeQuestionnaire) {
  const partialNodes = new Map();
  const replies = new Map();
  const progress = new Map();
  let questionnaireForm;
  let userText = task.prompt;
  const assistantID = taskDot(task);
  const dotName = getDot(assistantID)?.name ?? "Dot";
  const assistantMessage = (text, createdAt) =>
    section(dotName, text, createdAt, assistantID);
  function showProgress(run, label) {
    if (!run) return;
    run.statusLabel.textContent = label;
    run.status.hidden = false;
  }
  function addStep(run, label) {
    if (!run) return;
    const step = element("li", label);
    run.steps.append(step);
    run.summary.textContent = "运行过程 · " + run.steps.childElementCount + " 步";
    run.details.hidden = false;
    return step;
  }
  function replyBody(runID) {
    const run = progress.get(runID);
    let body;
    if (run && !run.hasReply) {
      run.hasReply = true;
      run.reply.hidden = false;
      body = run.reply;
    } else {
      body = assistantMessage("").lastElementChild;
    }
    const messages = replies.get(runID) ?? [];
    messages.push(body);
    replies.set(runID, messages);
    return body;
  }
  return (event, replyText) => {
    if (event.type === "run_started") {
      questionnaireForm?.remove();
      questionnaireForm = undefined;
      if (event.data.answer) userText = event.data.answer;
      if (event.data.answer) section("你", event.data.answer, event.createdAt);
      const node = assistantMessage("");
      const status = element("div", undefined, "reply-status");
      status.setAttribute("role", "status");
      status.dataset.running = "true";
      const statusLabel = element("span");
      const spinner = element("span", undefined, "reply-spinner");
      const dots = element("span", "...", "reply-dots");
      spinner.setAttribute("aria-hidden", "true");
      dots.setAttribute("aria-hidden", "true");
      status.append(spinner, statusLabel, dots);

      const details = element("details", undefined, "reply-details");
      details.hidden = true;
      const summary = element("summary", "运行过程");
      const steps = element("ol");
      details.append(summary, steps);
      const reply = element("div");
      reply.hidden = true;
      node.lastElementChild.append(status, reply, details);
      const run = { status, statusLabel, reply, details, summary, steps, activeTools: new Map(), hasReply: false };
      progress.set(event.runID, run);
      showProgress(run, event.data.revalidate ? "正在重新验证" : "正在生成回复");
    }
    const activeRun = progress.get(event.runID);
    if (event.type === "model_requested") {
      addStep(activeRun, event.data.request > 1 ? "根据已有结果继续处理" : "开始生成回复");
      showProgress(activeRun, "正在生成回复");
    } else if (event.type === "model_analyzing") {
      showProgress(activeRun, "正在分析问题");
    } else if (event.type === "tool_started" && activeRun) {
      const label = toolLabels[event.data.name] ?? "处理任务";
      activeRun.activeTools.set(event.data.callID, addStep(activeRun, label + " · 执行中"));
      showProgress(activeRun, "正在" + label);
    } else if (event.type === "tool_finished" && activeRun) {
      const label = toolLabels[event.data.name] ?? "处理任务";
      const result = event.data.isError ? "遇到问题" : "完成";
      const duration = event.data.durationMs;
      const elapsed = Number.isFinite(duration) ? " · " + (duration / 1000).toFixed(1) + " 秒" : "";
      const step = activeRun.activeTools.get(event.data.callID) ?? addStep(activeRun, "");
      step.textContent = label + " · " + result + elapsed;
      activeRun.activeTools.delete(event.data.callID);
      showProgress(activeRun, "正在整理结果");
    } else if (event.type === "context_compacted") {
      addStep(activeRun, "整理上下文");
    } else if (event.type === "sandbox_finished") {
      const sandboxStatus = { passed: "通过", failed: "未通过", unavailable: "不可用" };
      addStep(activeRun, "验证结束 · " + (sandboxStatus[event.data.status] ?? "已返回结果"));
      showProgress(activeRun, "正在整理验证结果");
    }
    if (event.type === "text_delta") {
      if (!partialNodes.has(event.runID)) {
        partialNodes.set(event.runID, replyBody(event.runID));
        showProgress(activeRun, "正在输出回复");
      }
      const node = partialNodes.get(event.runID);
      if (event.data.delta.trim())
        appendMessageTime(node.closest(".message").firstElementChild, event.createdAt);
      renderMarkdown(node, replyText, renderFrame);
    }
    if (event.type === "assistant") {
      const node = partialNodes.get(event.runID) ?? replyBody(event.runID);
      if (replyText.trim())
        appendMessageTime(node.closest(".message").firstElementChild, event.createdAt);
      renderMarkdown(node, replyText);
      partialNodes.delete(event.runID);
    }
    if (event.type === "run_stopped") {
      const partial = partialNodes.get(event.runID);
      if (partial) flushMarkdown(partial);
      const receipt = event.data.receipt;
      const run = progress.get(event.runID);
      const messages = replies.get(event.runID) ?? [];
      const lastReply = messages.at(-1) ?? (receipt ? replyBody(event.runID) : undefined);
      if (receipt && lastReply)
        appendMessageTime(lastReply.closest(".message").firstElementChild, event.createdAt);
      const details = run?.details ?? element("details", undefined, "reply-details");
      const summary = run?.summary ?? element("summary");
      if (!run) details.append(summary);
      const initialDetailCount = details.childElementCount;
      if (receipt && lastReply)
        renderReceipt(receipt, lastReply, messages, details, event.data, task.id, {
          source: task.mode === "inspect",
          resumeFrom: task.mode === "inspect" &&
            state.groups.find(({ id }) => id === task.groupID)?.memberIDs.includes("resume")
            ? () => resumeFrom(receipt) : undefined,
          selectClaim: task.mode === "inspect" &&
            state.groups.find(({ id }) => id === task.groupID)?.memberIDs.includes("review")
            ? (claim) => selectClaim(receipt, claim) : undefined,
        });
      if (receipt?.resumeQuestionnaire && lastReply) {
        questionnaireForm = renderResumeQuestionnaire(receipt.resumeQuestionnaire, userText,
          (fields) => submitResumeQuestionnaire(receipt.runID, fields));
        lastReply.append(questionnaireForm);
      }
      const message = lastReply?.closest(".message") ?? run?.details.closest(".message");
      if (run?.steps.childElementCount || details.childElementCount > initialDetailCount) {
        summary.textContent = "本轮详情";
        details.hidden = false;
        message?.append(details);
      }
      renderRunUsage(event.data.usage, message);
      if (run) {
        for (const step of run.activeTools.values()) {
          step.textContent = step.textContent.replace("执行中", "已结束");
        }
        delete run.status.dataset.running;
        run.status.hidden = run.hasReply;
        run.statusLabel.textContent = labels[event.data.status] ?? "运行结束";
        progress.delete(event.runID);
      }
      replies.delete(event.runID);
      partialNodes.delete(event.runID);
    } else if (event.type === "state_changed") {
      const run = progress.get(event.runID);
      if (event.data.status === "verifying") {
        addStep(run, "开始运行验证");
        showProgress(run, "正在运行验证");
      }
    }
  };
}
