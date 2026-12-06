import { api } from "../core/api.js";
import { $, button, dotIcon, element, setPage, showDialog } from "../core/dom.js";
import { dotPath } from "../core/routes.js";
import { availableDots, dotModel, getDot, getGroup, labels, runningStatuses, state, taskDot } from "../core/state.js";
import { renderDotPanel } from "./dot-panel.js";
import { closeTaskStream } from "./stream.js";
import { openTask } from "./task.js";

export function dot(id) {
  state.dot = id;
  $("dot-sessions").dataset.sessionDot = id;
  $("conversation-page").dataset.sessionDot = id;
  const group = getGroup();
  const members = availableDots().filter((entry) => !group || group.memberIDs.includes(entry.id));
  $("recipient").replaceChildren(...members.map((entry) => new Option(entry.name, entry.id)));
  $("recipient").value = id;
  $("recipient-field").hidden = !state.room;
  for (const button of document.querySelectorAll("[data-group]")) {
    if (button.dataset.group === state.groupID) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  if (!state.room) $("room").removeAttribute("aria-current");
  if (state.room && !group) $("room").setAttribute("aria-current", "page");
  else $("room").removeAttribute("aria-current");
  for (const button of document.querySelectorAll("[data-dot]")) {
    const active = !state.room && button.dataset.dot === id;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  $("eyebrow").textContent = group ? group.memberIDs.length + " 位成员" : state.room ? "群聊" : "单独会话";
  $("title").textContent = state.room
    ? group?.name ?? "协作群"
    : getDot(id)?.name ?? "Dot";
  const task = state.task;
  $("code-fields").hidden = !!task || id !== "zhuma";
  $("prompt").required = true;
  $("read-scope").parentElement.hidden = !!task || id !== "zhuma";
  const recipientName = getDot(id)?.name ?? "Dot";
  if (id === "resume") {
    $("prompt").placeholder = "例如：帮我写一段项目简历经历";
  } else if (id === "review") {
    $("prompt").placeholder = "粘贴面试问答，请面试复盘给出点评或复练题";
  } else {
    $("prompt").placeholder = id === "zhuma"
      ? "向筑码提问，或查证项目源码"
      : "向" + recipientName + "提问";
  }
  let unavailable = "";
  if (task) {
    if (runningStatuses.includes(task.status)) unavailable = "当前回复进行中";
    else if (task.mode === "edit") unavailable = "历史修改任务仅供查看";
    $("prompt").placeholder = unavailable || "继续和" + recipientName + "对话";
  }
  $("send").disabled = !!unavailable;
  renderPromptSuggestions({ id, task, unavailable });
  renderSessionHeading();
  renderDotSessions();
  renderDotPanel();
}

function renderPromptSuggestions({ id, task, unavailable }) {
  const suggestions = $("prompt-suggestions");
  suggestions.replaceChildren();

  let examples;
  if (id === "review") {
    examples = task
      ? [["哪些地方还可以答得更清楚？"], ["再给我一道针对弱点的复练题"]]
      : [
          ["分析这段面试回答", "请帮我分析这段面试回答：\n\n"],
          ["按问答拆分面经", "请把下面的面经按提问、回答和追问拆分：\n\n"],
        ];
  } else if (id === "zhuma") {
    examples = task
      ? [["给出对应的源码位置"], ["再解释一下边界情况"]]
      : [["介绍一下这个项目的目录结构"], ["梳理项目的主要执行流程"]];
  } else {
    examples = task
      ? [["能举个具体的例子吗？"], ["下一步可以怎么做？"]]
      : [["你能帮我做什么？"], ["能给我一个使用示例吗？"]];
  }

  for (const [label, text = label] of examples) {
    const suggestion = button(label, () => {
      const prompt = $("prompt");
      prompt.value = prompt.value.trim() ? prompt.value + "\n\n" + text : text;
      prompt.focus();
      const end = prompt.value.length;
      prompt.setSelectionRange(end, end);
    }, "prompt-suggestion");
    suggestion.disabled = Boolean(unavailable);
    suggestions.append(suggestion);
  }
}

export function renderSessionHeading() {
  const avatar = $("session-avatar");
  const summary = $("session-summary");
  avatar.hidden = state.room;
  if (state.room) avatar.replaceChildren();
  else if (avatar.dataset.dot !== state.dot || !avatar.firstChild) {
    avatar.replaceChildren(dotIcon(state.dot));
    avatar.dataset.dot = state.dot;
  }
  const stats = state.sessionStats;
  const name = $("session-name");
  const title = state.task ? sessionTitle(state.task) : "";
  name.hidden = !title;
  name.textContent = title;
  name.title = title;
  $("session-status").hidden = !state.task;
  $("show-task-actions").hidden = !state.task && state.dot !== "zhuma";
  $("show-task-actions").textContent = state.task ? "任务操作" : "任务配置";
  $("task-configuration").hidden = Boolean(state.task) || state.dot !== "zhuma";
  $("eyebrow").hidden = !!stats;
  summary.hidden = !stats;
  $("model").hidden = !!stats;
  $("model").textContent = dotModel(state.dot) ?? "演示模式";
  if (!stats) {
    summary.textContent = "";
    return;
  }
  const tokens = stats.tokens.toLocaleString("zh-CN");
  const usage = stats.incomplete
    ? stats.reported ? `已上报 ${tokens} Token` : "Token 用量未上报"
    : `${tokens} Token`;
  const model = [...stats.models].join("、") ||
    (stats.runs.size ? "本轮运行中" : "未调用模型");
  summary.textContent = [`${stats.rounds} 轮对话`, usage, model].join(" · ");
}

export function sessionTitle(task) {
  if (task.title) return task.title;
  const firstLine = task.prompt.trim().split(/\r?\n/, 1)[0];
  const characters = Array.from(firstLine);
  return characters.length > 28 ? characters.slice(0, 28).join("") + "…" : firstLine;
}

function renameSession(task) {
  const name = element("input");
  name.type = "text";
  name.required = true;
  name.maxLength = 80;
  name.value = sessionTitle(task).slice(0, 80);
  name.setAttribute("aria-label", "会话名称");
  showDialog("重命名会话", name, async () => {
    const title = name.value.trim();
    if (!title) {
      name.focus();
      throw new Error("请输入会话名称。");
    }
    const saved = await api("/api/tasks/" + task.id + "/title", { title });
    const session = state.tasks.find(({ id }) => id === task.id);
    if (session) session.title = saved.title;
    if (state.task?.id === task.id) {
      state.task.title = saved.title;
      renderSessionHeading();
    }
    renderDotSessions();
  }, "保存");
  name.select();
}

export function renderDotSessions() {
  $("tasks").hidden = state.room;
  const entries = state.tasks.filter((task) =>
    taskDot(task) === state.dot && (task.groupID ?? null) === state.groupID,
  ).map((task) => {
    const title = sessionTitle(task);
    const entry = button(undefined, () => openTask(task.id), "nav session-link");
    const badge = dotIcon(state.dot, "session-badge");
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.classList.add("session-icon");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("aria-hidden", "true");
    const outline = document.createElementNS(icon.namespaceURI, "path");
    outline.setAttribute("d", "M21 5v10a2 2 0 0 1-2 2H9l-5 4 1-4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z M8 10h.01 M12 10h.01 M16 10h.01");
    icon.append(outline);
    badge.append(icon);
    entry.append(badge, element("span", title, "session-title"));
    entry.title = title;
    if (state.task?.id === task.id) entry.setAttribute("aria-current", "page");
    const edit = button(undefined, () => renameSession(task), "session-edit");
    const editIcon = element("span", undefined, "session-edit-icon");
    editIcon.setAttribute("aria-hidden", "true");
    edit.append(editIcon);
    edit.title = "重命名会话";
    edit.setAttribute("aria-label", "重命名会话 " + title);
    const row = element("div", undefined, "session-row");
    row.append(entry, edit);
    return row;
  });
  $("tasks").replaceChildren(...entries);
}
export function draft(id = state.dot, { room = false, showHistory = false, groupID = null } = {}) {
  state.resumeSource = null;
  setPage("conversation");
  state.task = null;
  state.sessionStats = null;
  state.handoff = null;
  state.evidenceFrom = null;
  state.room = room;
  state.groupID = groupID;
  const group = getGroup();
  $("prompt").value = "";
  dot(group && !group.memberIDs.includes(id) ? group.memberIDs[0] : id);
  $("handoff-note").textContent = "";
  closeTaskStream();
  const page = group ? "/#group/" + group.id : room ? "/#room/" + state.dot : dotPath(state.dot);
  history.replaceState(room ? { recipient: state.dot, showHistory } : null, "", page);
  $("status").textContent = "暂无任务";
  $("status").parentElement.removeAttribute("data-status");
  $("task-actions").replaceChildren();
  if (room) {
    renderRoom(showHistory || !!group);
    return;
  }
  const empty = element("div", undefined, "empty-state");
  empty.append(
    element("div", "✦", "empty-mark"),
    element(
      "h2",
      id === "review" ? "从一次面试开始复练" :
        id === "zhuma" ? "让筑码帮你核对代码" : getDot(id)?.name ?? "新会话",
    ),
  );
  empty.append(
    element(
      "p",
      id === "review"
        ? "粘贴问答原文，获取点评和复练题。"
        : id === "zhuma" ? "选择本地仓库和版本，提交要查证的问题。" : getDot(id)?.role ?? "",
    ),
  );
  $("conversation").replaceChildren(empty);
}
function renderRoom(showHistory) {
  const overview = element("div", undefined, "room-overview");
  const hero = element("div", undefined, "room-hero");
  const burst = element("div", undefined, "room-burst");
  burst.setAttribute("aria-hidden", "true");
  const group = getGroup();
  hero.append(element("h2", group?.name ?? "发起任务"), burst);

  const history = element("details", undefined, "history-panel");
  history.open = showHistory;
  const list = element("div", undefined, "history-list");
  const tasks = group ? state.tasks.filter((task) => task.groupID === group.id) : state.tasks;
  for (const task of tasks) {
    const id = taskDot(task);
    const icon = dotIcon(id);
    const description = element("span");
    const title = sessionTitle(task);
    description.append(
      element("strong", title.length > 64 ? title.slice(0, 64) + "…" : title),
      element("small", (getDot(id)?.name ?? "Dot") + " · " + (labels[task.status] ?? task.status)),
    );
    const entry = button(undefined, () => openTask(task.id), "history-link");
    entry.append(icon, description);
    list.append(entry);
  }
  if (!tasks.length) list.append(element("p", "还没有任务记录。"));
  history.append(element("summary", "任务记录"), list);
  overview.append(hero);
  if (group?.goal) overview.append(element("p", group.goal));
  overview.append(history);
  $("conversation").replaceChildren(overview);
}

export async function openDot(id) {
  const latest = state.tasks.find((task) => taskDot(task) === id && !task.groupID);
  if (!state.room && latest && state.task?.id === latest.id) {
    setPage("conversation");
    history.replaceState(null, "", dotPath(id, latest.id));
    return;
  }
  if (latest) await openTask(latest.id);
  else draft(id);
}
