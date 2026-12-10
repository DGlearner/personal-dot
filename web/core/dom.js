import { labels } from "./state.js";

export const $ = (id) => document.getElementById(id);

export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
export function button(text, action, className = "action") {
  const node = element("button", text, className);
  node.type = "button";
  node.onclick = () => perform(action);
  return node;
}
export async function perform(action) {
  $("error").hidden = true;
  try {
    await action();
  } catch (error) {
    $("error").textContent = error?.message || "请求失败";
    $("error").hidden = false;
  }
}

export function dotIcon(dotID, variant = "bot-icon") {
  const color = dotID === "zhuma" ? "bot-zhuma" : dotID === "review" ? "bot-review" : dotID === "resume" ? "bot-resume" : "bot-custom";
  const icon = element("span", undefined, "dot-icon " + variant + " " + color);
  icon.setAttribute("aria-hidden", "true");
  return icon;
}

export function showStatus(status) {
  const label = labels[status] ?? status;
  $("status").textContent = label;
  $("status").parentElement.dataset.status = status;
  $("session-status").textContent = label;
  $("session-status").dataset.status = status;
}

let dialogToken = 0;

export function showDialog(title, node, submit, label = "确认", { fixedSize = false, onCancel } = {}) {
  const token = ++dialogToken;
  const dialog = $("dialog");
  let completed = false;
  dialog.classList.toggle("create-dialog", fixedSize);
  $("dialog-title").textContent = title;
  $("dialog-body").replaceChildren(node);
  $("dialog-submit").hidden = !submit;
  $("dialog-submit").disabled = false;
  $("dialog-submit").textContent = label;
  dialog.onclose = () => {
    if (token === dialogToken) dialogToken++;
    if (!completed) onCancel?.();
  };
  $("dialog-form").onsubmit = (event) => {
    event.preventDefault();
    if (!submit || token !== dialogToken) return;
    perform(async () => {
      $("dialog-submit").disabled = true;
      try {
        if ((await submit()) !== false && token === dialogToken) {
          completed = true;
          dialog.close();
        }
      } finally {
        if (token === dialogToken) $("dialog-submit").disabled = false;
      }
    });
  };
  if (!dialog.open) dialog.showModal();
}
export function setPage(page) {
  $("workspace-memory").hidden = page !== "memory";
  $("profile-page").hidden = page !== "profile";
  $("conversation-page").hidden = page !== "conversation";
  if (page !== "conversation") {
    $("task-context").hidden = true;
    $("toggle-dot-panel").setAttribute("aria-expanded", "false");
    $("show-task-actions").setAttribute("aria-expanded", "false");
  }
  for (const [id, current] of [
    ["memories", page === "memory"],
    ["profile-settings", page === "profile"],
  ]) {
    if (current) $(id).setAttribute("aria-current", "page");
    else $(id).removeAttribute("aria-current");
  }
}
