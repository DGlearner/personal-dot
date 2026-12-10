import { api } from "../core/api.js";
import { $, button, dotIcon, element, setPage, showDialog } from "../core/dom.js";
import { dotPath } from "../core/routes.js";
import { openResumePdf, setComposerText } from "./composer.js";
import { dotModel, getDot, getGroup, labels, runningStatuses, state, taskDot } from "../core/state.js";
import { renderDotPanel } from "./dot-panel.js";
import { closeTaskStream } from "./stream.js";
import { openGroup, openTask, renderGroupConversation } from "./task.js";

export function dot(id) {
  state.dot = id;
  $("conversation-page").dataset.sessionDot = id;
  const group = getGroup();
  const browsingGroups = state.groupDirectory || !!group;
  $("dot-sessions").dataset.sessionDot = browsingGroups ? "group" : id;
  if (browsingGroups) $("room").setAttribute("aria-current", "page");
  else $("room").removeAttribute("aria-current");
  $("compose").hidden = state.groupDirectory;
  $("group-prompt").hidden = !group;
  $("prompt").hidden = !!group;
  $("mention-picker").hidden = true;
  $("group-routing-feedback").hidden = true;
  $("session-list-title").textContent = browsingGroups ? "群聊会话" : "会话";
  $("new-task").textContent = browsingGroups ? "＋ 新建群聊" : "＋ 新建会话";
  $("new-group-topic").hidden = !group || !state.task;
  for (const button of document.querySelectorAll("[data-dot]")) {
    const active = !state.room && button.dataset.dot === id;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  $("eyebrow").textContent = group ? group.memberIDs.length + " 位成员" : state.room ? "群聊" : "单独会话";
  $("title").textContent = state.room
    ? group?.name ?? (state.groupDirectory ? "群聊" : "协作群")
    : getDot(id)?.name ?? "Dot";
  $("show-history").hidden = browsingGroups;
  const task = state.task;
  $("code-fields").hidden = Boolean(task?.repositoryID || task?.activeRepositorySource || task?.groupID) || id !== "zhuma";
  $("prompt").required = !group;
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
  if (group && !task) $("prompt").placeholder = "在群聊中发消息，可用 @ 指定 Dot";
  $("group-prompt").dataset.placeholder = group
    ? (unavailable || (task ? "继续在群聊中回复，可用 @ 指定 Dot" : "在群聊中发消息，可用 @ 指定 Dot"))
    : "";
  const composerContext = $("composer-task-context");
  const replyInProgress = task && runningStatuses.includes(task.status);
  composerContext.textContent = group && replyInProgress ? "正在回复 · " + sessionTitle(task) : group && !task ? "新话题" : "";
  composerContext.hidden = !composerContext.textContent;
  const draftBar = $("review-draft-bar");
  if (draftBar && (!task || task.mode !== "review")) {
    draftBar.replaceChildren();
    draftBar.hidden = true;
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
  } else if (id === "resume") {
    examples = [["面试预答", "基于当前简历条目，帮我做面试预答。"]];
  } else if (id === "zhuma") {
    examples = task
      ? [["给出对应的源码位置"], ["再解释一下边界情况"]]
      : [["介绍一下这个项目的目录结构"], ["梳理项目的主要执行流程"]];
  } else {
    examples = task
      ? [["能举个具体的例子吗？"], ["下一步可以怎么做？"]]
      : [["你能帮我做什么？"], ["能给我一个使用示例吗？"]];
  }

  if (id === "resume") {
    const upload = button("上传简历 PDF", openResumePdf, "prompt-suggestion");
    upload.disabled = Boolean(unavailable);
    suggestions.append(upload);
  }
  for (const [label, text = label] of examples) {
    const suggestion = button(label, () => {
      setComposerText(text, true);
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
  $("show-task-actions").hidden = state.groupDirectory || (!state.task && state.dot !== "zhuma");
  const canSelectRepository = state.dot === "zhuma" && !state.task?.repositoryID && !state.task?.activeRepositorySource && !state.task?.groupID;
  $("show-task-actions").textContent = canSelectRepository ? "任务配置" : state.dot === "zhuma" ? "项目" : "任务操作";
  $("task-configuration").hidden = !canSelectRepository;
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
    const saved = await api("/api/tasks/" + encodeURIComponent(task.id) + "/title", { title });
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

const sessionPageSize = 5;
const sessionLimits = new Map();

export function renderDotSessions() {
  const browsingGroups = state.groupDirectory || !!state.groupID;
  const list = $("tasks");
  const more = $("show-more-sessions");
  const items = browsingGroups ? state.groups :
    state.tasks.filter((task) => !state.room && taskDot(task) === state.dot && !task.groupID);
  const currentID = browsingGroups ? state.groupID : state.task?.id;
  const key = browsingGroups ? "groups" : state.dot;
  const currentIndex = items.findIndex(({ id }) => id === currentID);
  const limit = Math.max(sessionLimits.get(key) ?? sessionPageSize, currentIndex + 1);
  const visible = items.slice(0, limit);

  const groups = (browsingGroups ? visible : []).map((group) => {
    const entry = button(undefined, () => openGroup(group.id), "nav session-link group-session-link");
    entry.title = group.name;
    if (state.groupID === group.id) entry.setAttribute("aria-current", "page");
    const icon = element("span", undefined, "dot-icon room-icon session-badge");
    icon.setAttribute("aria-hidden", "true");
    entry.append(icon, element("span", group.name, "session-title"));
    return entry;
  });
  $("group-count").hidden = !browsingGroups;
  $("group-count").textContent = browsingGroups ? `${items.length} 个群聊` : "";
  const entries = (browsingGroups ? [] : visible).map((task) => {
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
  list.hidden = !items.length;
  list.replaceChildren(...groups, ...entries);
  more.hidden = items.length <= limit;
  more.onclick = () => {
    sessionLimits.set(key, limit + sessionPageSize);
    renderDotSessions();
    const row = list.children[limit];
    const firstNew = row?.matches("button") ? row : row?.querySelector(".session-link");
    firstNew?.focus();
  };
}
export function draft(id = state.dot, { room = false, showHistory = false, groupID = null, groupDirectory = false } = {}) {
  state.resumeSource = null;
  setPage("conversation");
  state.task = null;
  state.sessionStats = null;
  state.evidenceFrom = null;
  state.room = room;
  state.groupID = groupID;
  state.groupDirectory = groupDirectory;
  const group = getGroup();
  setComposerText("");
  if (!group && id === "zhuma") {
    $("repo").value = "";
    $("ref").value = "";
    $("read-scope").value = "";
  }
  dot(group && !group.memberIDs.includes(id) ? group.memberIDs[0] : id);
  $("handoff-note").textContent = "";
  const generation = closeTaskStream();
  const page = groupDirectory ? "/#groups" : group ? "/#group/" + encodeURIComponent(group.id) : room ? "/#room/" + encodeURIComponent(state.dot) : dotPath(state.dot);
  history.replaceState(room || showHistory ? { recipient: state.dot, showHistory, newTopic: !!group } : null, "", page);
  $("status").textContent = "暂无任务";
  $("status").parentElement.removeAttribute("data-status");
  $("task-actions").replaceChildren();
  if (group) {
    renderGroupConversation(group.id, generation);
    return;
  }
  if (groupDirectory) {
    const message = state.groups.length ? "从左侧选择一个群聊" : "还没有群聊，点击「新建群聊」开始";
    $("conversation").replaceChildren(element("p", message, "empty-state"));
    return;
  }
  if (room || showHistory) {
    renderRoom(showHistory);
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
  hero.append(element("h2", "任务记录"), burst);

  const history = element("details", undefined, "history-panel");
  history.open = showHistory;
  const list = element("div", undefined, "history-list");
  const tasks = state.tasks.filter((task) => taskDot(task) === state.dot && !task.groupID);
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
  overview.append(hero, history);
  $("conversation").replaceChildren(overview);
}

export async function openDot(id) {
  const latest = state.tasks.find((task) => taskDot(task) === id && !task.groupID);
  const closedState = typeof EventSource !== "undefined" && EventSource.CLOSED !== undefined ? EventSource.CLOSED : 2;
  if (!state.room && latest && state.task?.id === latest.id && state.stream && state.stream.readyState !== closedState) {
    setPage("conversation");
    history.replaceState(null, "", dotPath(id, latest.id));
    return;
  }
  if (latest) await openTask(latest.id);
  else draft(id);
}
