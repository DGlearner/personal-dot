import { $, dotIcon, element } from "../web/core/dom.js";
import { renderMarkdown, section } from "../web/view/messages.js";
import { sessions } from "./showcase-sessions.mjs";
import { groupSession, library } from "./showcase-library.mjs";

const dots = $("dots");
const conversation = $("conversation");
const allSessions = [...sessions, groupSession];
let activeSession = sessions[0];
let panelTab = "能力";
const extraMessages = new Map();

function action(label, handler, style = "action") {
  const node = element("button", label, style);
  node.type = "button";
  node.addEventListener("click", handler);
  return node;
}

function route(label, href) {
  const node = element("a", label, "icon-button");
  node.href = href;
  return node;
}

function disclosure(label, markdown) {
  const details = element("details", undefined, "workspace-card");
  const body = element("div");
  renderMarkdown(body, markdown);
  details.append(element("summary", label), body);
  return details;
}

function dialog(title, ...content) {
  $("showcase-dialog-title").textContent = title;
  $("showcase-dialog-body").replaceChildren(...content);
  if (!$("showcase-dialog").open) $("showcase-dialog").showModal();
}

function addSessionLink(session) {
  const link = element("a", undefined, "dot");
  link.href = "#" + session.id;
  link.dataset.dot = session.id;
  const label = element("span");
  label.append(element("strong", session.name), element("small", session.role));
  link.append(dotIcon(session.id), label);
  dots.append(link);
}

function syncRailNav(activeKey) {
  for (const link of dots.children) {
    const active = link.dataset.dot === activeKey;
    link.classList.toggle("active", active);
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  for (const link of document.querySelectorAll(".room-link, .rail-footer a[href^='#']")) {
    const target = link.getAttribute("href")?.slice(1);
    const active = target === activeKey;
    link.classList.toggle("active", active);
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}

function showSession() {
  const [id, scope] = location.hash.slice(1).split("/");
  const memoryPage = id === "memory";
  const secondaryPage = id === "profile" || id === "observability";
  const showConversation = !memoryPage && !secondaryPage;
  $("conversation-page").hidden = !showConversation;
  $("workspace-memory").hidden = !memoryPage;
  $("secondary-page").hidden = !secondaryPage;
  if (memoryPage) {
    syncRailNav("memory");
    $("workspace-select").value = Object.hasOwn(library, scope) ? scope : "zhuma";
    $("workspace-search").value = "";
    renderLibrary();
    document.title = "工作区记忆 · Personal Dot";
  }
  if (!showConversation) {
    setPanel(false);
    if (secondaryPage) {
      syncRailNav(id);
      renderSecondary(id);
    }
    return;
  }
  const session = allSessions.find((entry) => entry.id === id) ?? sessions[0];
  activeSession = session;
  syncRailNav(session.id);

  $("title").textContent = session.name;
  $("session-name").textContent = session.title;
  $("session-avatar").replaceChildren(session.id === "room"
    ? element("span", undefined, "dot-icon bot-icon room-nav-icon") : dotIcon(session.id));
  document.title = session.title + " · Personal Dot";
  const row = element("div", undefined, "session-row");
  const current = element("a", session.title, "nav session-link");
  current.href = "#" + session.id;
  current.setAttribute("aria-current", "page");
  row.append(current);
  $("tasks").replaceChildren(row);

  conversation.replaceChildren();
  for (const message of [...session.messages, ...(extraMessages.get(session.id) ?? [])]) {
    const speaker = sessions.find(({ id }) => id === message.dot) ?? session;
    const article = section(message.user ? "你" : speaker.name, undefined, undefined,
      message.user ? undefined : speaker.id, conversation);
    const bubble = article.querySelector(".bubble");
    if (message.user) bubble.textContent = message.text;
    else renderMarkdown(bubble, message.text);

    if (message.details) {
      const details = element("details", undefined, "reply-details");
      const body = element("div");
      renderMarkdown(body, message.details.text);
      details.append(element("summary", message.details.label), body);
      bubble.append(details);
    }
  }
  conversation.scrollTop = 0;
  if (!$("task-context").hidden) renderPanel();
}

function renderLibrary(focusEntry = false) {
  const record = library[$("workspace-select").value];
  const items = $("workspace-items");
  const detail = $("workspace-detail");
  const query = $("workspace-search").value.trim().toLowerCase();
  detail.replaceChildren();
  if (query && ![record.title, record.preview, record.text].some((text) => text.toLowerCase().includes(query))) {
    items.replaceChildren(element("p", "没有匹配的条目", "memory-empty"));
    return;
  }
  const entry = action("", () => renderLibrary(true), "memory-entry");
  entry.setAttribute("aria-pressed", "true");
  entry.append(element("strong", record.title), element("span", record.preview, "memory-preview"));
  items.replaceChildren(entry);
  const card = element("article", undefined, "memory-detail-card");
  const badge = element("span", record.status, "memory-badge");
  badge.dataset.kind = "saved";
  const body = element("div", undefined, "memory-review-markdown");
  renderMarkdown(body, record.text);
  card.append(badge, element("h2", record.title), body, route(record.routeLabel, record.route));
  detail.append(card);
  if (focusEntry) entry.focus();
}

function setPanel(open, tab = panelTab) {
  panelTab = tab;
  $("task-context").hidden = !open;
  $("toggle-dot-panel").setAttribute("aria-expanded", String(open));
  if (open) renderPanel();
}

function renderPanel() {
  $("dot-panel-title").textContent = activeSession.name + " · 面板";
  const tabs = activeSession.id === "zhuma" ? ["能力", "当前任务", "项目", "设置"] : ["能力", "当前任务", "设置"];
  if (!tabs.includes(panelTab)) panelTab = tabs[0];
  $("showcase-panel-tabs").replaceChildren(...tabs.map((tab) => {
    const control = action(tab, () => setPanel(true, tab), "");
    control.setAttribute("aria-pressed", String(tab === panelTab));
    return control;
  }));
  const body = $("showcase-panel-body");
  const record = library[activeSession.id];
  if (panelTab === "能力") {
    body.replaceChildren(element("p", activeSession.role));
    if (record) body.append(route(record.type, "#memory/" + activeSession.id));
  } else if (panelTab === "当前任务") {
    body.replaceChildren(disclosure(activeSession.title, "这是当前会话的演示任务。可从「任务记录」打开处理步骤。"));
    if (activeSession.id === "zhuma") body.append(action("体验差异审核", reviewChange));
  } else if (panelTab === "项目") {
    body.replaceChildren(route("Personal Dot · 查看项目", "#memory/zhuma"),
      action("登记仓库", () => sampleFields("登记仓库", "仓库路径", "/workspace/example")));
  } else {
    body.replaceChildren(action("编辑 Dot 设置", () => sampleFields("Dot 设置", "显示名称", activeSession.name)));
  }
}

function reviewChange() {
  const status = element("p");
  status.setAttribute("role", "status");
  const confirm = action("确认示例差异", () => {
    status.textContent = "已确认示例差异。";
    confirm.disabled = true;
  });
  dialog("受控修改 · 差异审核",
    disclosure("变更范围", "演示仓库 · 独立 Worktree · 只允许修改 `answer.mjs`。"),
    disclosure("测试回执", "`node --test` · 示例结果：1 项通过。"),
    disclosure("查看差异", "```diff\n-export const answer = 41;\n+export const answer = 42;\n```"),
    confirm, status);
}

function sampleFields(title, label, value = "") {
  const form = element("form", undefined, "workspace-card");
  const field = element("label", label + " ");
  const input = element("input");
  input.value = value;
  field.append(input);
  const apply = element("button", "确认示例", "action");
  apply.type = "submit";
  const status = element("p");
  status.setAttribute("role", "status");
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    status.textContent = "已完成本次演示。";
  });
  form.append(field, apply, status);
  dialog(title, form);
}

function showSearch() {
  const input = element("input");
  input.type = "search";
  input.placeholder = "搜索 Dot、会话或工作区记录";
  input.setAttribute("aria-label", input.placeholder);
  const list = element("div", undefined, "showcase-results");
  const entries = [
    ...allSessions.map(({ id, name, title }) => [name + " · " + title, "#" + id]),
    ...Object.entries(library).map(([id, entry]) => [entry.type + " · " + entry.title, "#memory/" + id]),
  ];
  function update() {
    const matches = entries.filter(([name]) => name.toLowerCase().includes(input.value.trim().toLowerCase()));
    list.replaceChildren(...matches.map(([name, href]) => {
      const link = route(name, href);
      link.addEventListener("click", () => $("showcase-dialog").close());
      return link;
    }));
    if (!matches.length) list.append(element("p", "没有匹配的结果"));
  }
  input.addEventListener("input", update);
  update();
  dialog("搜索", input, list);
  input.focus();
}

function metricCard(label, value) {
  const card = element("div", undefined, "showcase-metric");
  card.append(element("span", label), element("strong", value));
  return card;
}

function renderSecondary(id) {
  const profile = id === "profile";
  $("secondary-title").textContent = profile ? "个人资料" : "运行观测";
  document.title = $("secondary-title").textContent + " · Personal Dot";
  if (profile) {
    const stack = element("div", undefined, "showcase-secondary-stack");
    stack.append(
      disclosure("当前演示环境", "静态展示模式仅在浏览器本地渲染精选会话，不连接真实模型或远端数据库。"),
      action("编辑显示名称", () => sampleFields("个人资料", "显示名称", "访客")),
    );
    $("secondary-content").replaceChildren(stack);
    return;
  }
  const metrics = element("div", undefined, "showcase-metrics");
  metrics.append(
    metricCard("近 7 天 Run（示例）", "12 次"),
    metricCard("平均单轮耗时", "3.8 s"),
    metricCard("工具调用总数", "29 次"),
    metricCard("数据隐私边界", "仅上报指标"),
  );
  const stack = element("div", undefined, "showcase-secondary-stack");
  stack.append(
    metrics,
    disclosure("源码查证 · 示例 Trace", "**Trace 链路（Langfuse / OpenTelemetry）**\n\n1. `list_files` — 定位仓库结构（180 ms）\n2. `read_file` — 按固定 Git 提交读取源码片段并签发证据 ID（420 ms）\n3. `model_generate` — 汇总结论并附带文件行号引用（2.9 s）"),
    disclosure("多 Dot 群聊协作 · 示例 Trace", "**父子 Span 归组**\n\n- 群聊路由作为根 Trace，同一任务按 `Task ID` 归入同一 Session\n- 简历 Dot 向筑码取证时，筑码执行作为子 Span 嵌套在同一 Trace 下"),
  );
  $("secondary-content").replaceChildren(stack);
}

function demoPrompt() {
  const record = library[activeSession.id] ?? library.zhuma;
  const scope = Object.hasOwn(library, activeSession.id) ? activeSession.id : "zhuma";
  const samples = [
    {
      user: "在哪里能看到示例工作区记录？",
      reply: "选左侧的「工作区记忆」即可查看。\n\n[打开" + record.type + "](#memory/" + scope + ")",
    },
    {
      user: "这套工作台如何保证源码回答可核对？",
      reply: "筑码按固定 Git 提交只读查证，每条代码引用都带有文件路径、行号与提交摘要，可在「任务记录」或「面板」中展开核对。",
    },
  ];
  const messages = extraMessages.get(activeSession.id) ?? [];
  const nextIndex = Math.floor(messages.length / 2);
  if (nextIndex >= samples.length) {
    conversation.scrollTop = conversation.scrollHeight;
    return;
  }
  const sample = samples[nextIndex];
  messages.push({ user: true, text: sample.user }, { text: sample.reply });
  extraMessages.set(activeSession.id, messages);
  showSession();
  conversation.scrollTop = conversation.scrollHeight;
}

for (const session of sessions) addSessionLink(session);
$("workspace-select").addEventListener("change", () => {
  location.hash = "memory/" + $("workspace-select").value;
});
$("workspace-search").addEventListener("input", () => renderLibrary());
$("shared-memories").addEventListener("click", () =>
  dialog("通用记忆", disclosure("演示偏好", "回答时先给结论，引用能核对的依据。")));
$("open-search").addEventListener("click", showSearch);
$("create-assistant").addEventListener("click", () => dialog("新建 Dot 或群聊",
  action("新建 Dot", () => sampleFields("新建 Dot", "Dot 名称")),
  action("新建群聊", () => sampleFields("新建群聊", "群聊名称"))));
$("new-task").addEventListener("click", () => sampleFields("新建会话", "会话名称"));
$("toggle-dot-panel").addEventListener("click", () => setPanel($("task-context").hidden));
$("close-dot-panel").addEventListener("click", () => {
  setPanel(false);
  $("toggle-dot-panel").focus();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !$("task-context").hidden && !$("showcase-dialog").open) {
    setPanel(false);
    $("toggle-dot-panel").focus();
  }
});
$("show-task-actions").addEventListener("click", () => setPanel(true, "当前任务"));
$("show-history").addEventListener("click", () =>
  dialog("任务记录", ...activeSession.messages.filter((message) => message.details).map(({ details }) =>
    disclosure(details.label, details.text)),
  disclosure("会话回放", activeSession.title)));
$("demo-prompt").addEventListener("click", demoPrompt);
window.addEventListener("hashchange", showSession);
showSession();
