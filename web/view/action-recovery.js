import { acknowledgeAction, checkAction, pendingActions, submitAction } from "../core/actions.js";
import { $, button, element } from "../core/dom.js";

const labels = {
  running: "服务端仍在处理。", unknown: "服务端暂时无法确认结果。",
  retryable: "可用原内容在原入口重试。", resolved: "服务端已处理该记录。",
};

export function showPendingActions(openTask, openMemory) {
  const panel = $("pending-action-notice");
  if (!panel) return;
  const entries = pendingActions();
  panel.hidden = !entries.length;
  panel.replaceChildren();
  for (const { key, path, runOptions } of entries) {
    const row = element("div", undefined, "workspace-actions");
    const taskMatch = path.match(/^\/api\/tasks\/([^/]+)\/runs$/);
    const workspace = path.match(/^\/api\/workspace-memory\/(review|resume(?:-pdfs)?|zhuma)(?:\/|$)/)?.[1];
    const kind = path === "/api/tasks" ? "新建会话" : taskMatch ? "发送消息" :
      workspace ? "保存工作区记忆" : path.endsWith("/route") ? "选择群聊负责人" : "登记仓库";
    const status = element("span", "待核对 · " + kind);
    status.setAttribute("role", "status");
    const links = element("div", undefined, "workspace-actions");
    const dismiss = button("关闭记录", () => acknowledgeAction(key), "memory-button");
    const verify = button("核对结果", async () => {
      verify.disabled = true;
      try {
        const operation = await checkAction(key);
        links.replaceChildren();
        if (operation?.state === "done") {
          status.textContent = kind + " · 已完成";
          const taskID = taskMatch?.[1] ?? (path === "/api/tasks" && (operation.response?.id ?? operation.resource));
          if (taskID) links.append(button("打开会话", () => openTask(taskID), "memory-button"));
          if (workspace) links.append(button("打开工作区", () => openMemory(workspace === "resume-pdfs" ? "resume" : workspace, {
            selectedID: operation.response?.id,
          }), "memory-button"));
          links.append(dismiss);
        } else {
          status.textContent = operation ? labels[operation.state] ?? "仍待核对。" : "暂未找到结果。请在原入口填写相同内容后重试。";
          if (!operation || operation.state === "retryable" || operation.state === "resolved") {
            if (operation?.state !== "resolved") dismiss.textContent = "改为发起新操作";
            links.append(dismiss);
          }
          if (taskMatch && runOptions && (!operation || operation.state === "retryable")) {
            const retry = button("重试发送", async () => {
              retry.disabled = true;
              try {
                await submitAction(path, runOptions);
                await openTask(taskMatch[1]);
              } finally {
                retry.disabled = false;
              }
            }, "memory-button");
            links.append(retry);
          }
          if (taskMatch) links.append(button("回到会话", () => openTask(taskMatch[1]), "memory-button"));
        }
      } catch {
        status.textContent = "暂时无法核对，请稍后再试。";
      } finally {
        verify.disabled = false;
      }
    }, "memory-button");
    row.append(status, verify, links);
    panel.append(row);
  }
}
