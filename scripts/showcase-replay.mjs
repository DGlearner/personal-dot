import { $, dotIcon, element } from "../web/core/dom.js";
import { bindThemeToggle, initTheme } from "../web/core/theme.js";
import { failed, summarizeRuns } from "../web/observability-stats.js";

initTheme();
bindThemeToggle($("theme-toggle"));
import { renderMarkdown, section } from "../web/view/messages.js";
import { sessions } from "./showcase-sessions.mjs";
import { groupSession, library } from "./showcase-library.mjs";
import { showcaseObservability } from "./showcase-traces.mjs";

const dots = $("dots");
const conversation = $("conversation");
const allDots = [...sessions, groupSession];
let activeDot = sessions[0];
let activeThread = getThreads(sessions[0])[0];
let panelTab = "能力";
const extraMessages = new Map();

const mentionLabels = { zhuma: "筑码", review: "面试复盘", resume: "简历" };

function mentionName(dotId) {
  return mentionLabels[dotId] ?? sessions.find(({ id }) => id === dotId)?.name ?? dotId;
}

function getThreads(entry) {
  return entry.threads?.length
    ? entry.threads
    : [{ id: entry.id, title: entry.title, messages: entry.messages }];
}

function getLibraryEntries(scope) {
  const raw = library[scope];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

function threadHref(dotEntry, thread) {
  return dotEntry.id === "room" || getThreads(dotEntry).length <= 1
    ? "#" + dotEntry.id
    : "#" + dotEntry.id + "/" + thread.id;
}

function threadKey(dotEntry, thread) {
  return dotEntry.id + "/" + thread.id;
}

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

function addSessionLink(dotEntry) {
  const link = element("a", undefined, "dot");
  link.href = "#" + dotEntry.id;
  link.dataset.dot = dotEntry.id;
  const label = element("span");
  label.append(element("strong", dotEntry.name), element("small", dotEntry.role));
  link.append(dotIcon(dotEntry.id), label);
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

function renderRunFooter(bubble, message) {
  if (!message.memoryChips?.length && !message.toolSummary) return;
  const footer = element("div", undefined, "review-run-footer");
  for (const chip of message.memoryChips ?? []) {
    const link = element("a", undefined, "review-run-chip review-memory-chip");
    link.href = chip.href;
    link.append(
      element("span", chip.label, "review-chip-label"),
      element("span", chip.title, "review-chip-title"),
      element("span", "↗", "review-chip-icon"),
    );
    footer.append(link);
  }
  if (message.toolSummary) {
    footer.append(element("p", message.toolSummary, "review-run-usage"));
  }
  bubble.append(footer);
}

function showSession() {
  const [id, subId] = location.hash.slice(1).split("/");
  const memoryPage = id === "memory";
  const secondaryPage = id === "profile" || id === "observability";
  const showConversation = !memoryPage && !secondaryPage;
  $("conversation-page").hidden = !showConversation;
  $("workspace-memory").hidden = !memoryPage;
  $("secondary-page").hidden = !secondaryPage;
  if (memoryPage) {
    syncRailNav("memory");
    const scope = Object.hasOwn(library, subId) ? subId : "zhuma";
    const entryId = location.hash.slice(1).split("/")[2];
    $("workspace-select").value = scope;
    $("workspace-search").value = "";
    renderLibrary(entryId);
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
  const dotEntry = allDots.find((entry) => entry.id === id) ?? sessions[0];
  const threads = getThreads(dotEntry);
  const thread = threads.find((entry) => entry.id === subId) ?? threads[0];
  activeDot = dotEntry;
  activeThread = thread;
  syncRailNav(dotEntry.id);

  const sessionDot = dotEntry.id === "room" ? "group" : dotEntry.id;
  $("conversation-page").dataset.sessionDot = sessionDot;
  $("dot-sessions").dataset.sessionDot = sessionDot;
  $("task-context").dataset.sessionDot = sessionDot;

  $("title").textContent = dotEntry.name;
  $("session-name").textContent = thread.title;
  $("eyebrow").textContent = dotEntry.id === "room" ? "群聊协作" : "精选会话";
  $("session-avatar").replaceChildren(dotEntry.id === "room"
    ? element("span", undefined, "dot-icon bot-icon room-nav-icon") : dotIcon(dotEntry.id));
  document.title = thread.title + " · Personal Dot";

  const rows = threads.map((entry) => {
    const row = element("div", undefined, "session-row");
    const link = element("a", entry.title, "nav session-link");
    link.href = threadHref(dotEntry, entry);
    if (entry.id === thread.id) link.setAttribute("aria-current", "page");
    row.append(link);
    return row;
  });
  $("tasks").replaceChildren(...rows);

  conversation.replaceChildren();
  if (dotEntry.id === "room" && dotEntry.members?.length) {
    const members = element("div", undefined, "group-members");
    members.append(element("span", dotEntry.members.map(mentionName).join(" · ")));
    conversation.append(members);
  }
  const key = threadKey(dotEntry, thread);
  for (const message of [...thread.messages, ...(extraMessages.get(key) ?? [])]) {
    const speaker = sessions.find(({ id: dotId }) => dotId === message.dot) ?? dotEntry;
    const roleLabel = message.user ? "你" : (message.roleLabel ?? speaker.name);
    const article = section(roleLabel, undefined, undefined,
      message.user ? undefined : speaker.id, conversation);
    if (!message.user && message.exchange) article.classList.add("group-exchange");
    const bubble = article.querySelector(".bubble");
    if (message.user) {
      bubble.textContent = message.text;
      if (message.mentions?.length) {
        const recipients = element("div", undefined, "group-recipients");
        for (const id of message.mentions) {
          const tag = element("span", undefined, "composer-mention");
          tag.append(dotIcon(id, "mention-avatar"), element("span", "@" + mentionName(id)));
          recipients.append(tag);
        }
        bubble.prepend(recipients);
      }
      if (message.claim) {
        article.after(element("p", message.claim, "group-claim"));
      }
    } else {
      renderMarkdown(bubble, message.text);
    }

    if (message.details) {
      const details = element("details", undefined, "reply-details");
      const body = element("div");
      renderMarkdown(body, message.details.text);
      details.append(element("summary", message.details.label), body);
      bubble.append(details);
    }
    renderRunFooter(bubble, message);
  }
  conversation.scrollTop = 0;
  if (!$("task-context").hidden) renderPanel();
}

function renderLibrary(selectedId, focusEntry = false) {
  const scope = $("workspace-select").value;
  const entries = getLibraryEntries(scope);
  const items = $("workspace-items");
  const detail = $("workspace-detail");
  const query = $("workspace-search").value.trim().toLowerCase();

  $("workspace-memory").dataset.sessionDot = scope;
  $("workspace-dot-badge").replaceChildren(dotIcon(scope));

  const visible = entries.filter((record) =>
    !query || [record.title, record.preview, record.text].some((text) => text.toLowerCase().includes(query)),
  );
  detail.replaceChildren();
  if (!visible.length) {
    items.replaceChildren(element("p", "没有匹配的条目", "memory-empty"));
    detail.append(element("p", "调整搜索关键词后可查看详情。", "memory-empty"));
    return;
  }

  const selected = visible.find((record) => record.id === selectedId) ?? visible[0];
  if (entries.length > 1) {
    history.replaceState(null, "", "#memory/" + scope + "/" + selected.id);
  } else {
    history.replaceState(null, "", "#memory/" + scope);
  }

  const rows = visible.map((record) => {
    const active = record.id === selected.id;
    const entry = action("", () => renderLibrary(record.id, true), "memory-entry");
    entry.setAttribute("aria-pressed", String(active));
    const badge = element("span", record.status, "memory-badge");
    badge.dataset.kind = record.type === "已收录面经" ? "saved" : "project";
    entry.append(badge, element("strong", record.title));
    if (record.savedAt) {
      const saved = element("time", "收录时间 " + record.savedAt, "workspace-meta");
      entry.append(saved);
    }
    if (record.interviewDate) {
      const interview = element("time", "面试日期 " + record.interviewDate, "workspace-meta");
      entry.append(interview);
    }
    if (record.preview) entry.append(element("span", record.preview, "memory-preview"));
    return entry;
  });
  items.replaceChildren(...rows);

  const card = element("article", undefined, "memory-detail-card");
  const badge = element("span", selected.status, "memory-badge");
  badge.dataset.kind = selected.type === "已收录面经" ? "saved" : "project";
  card.append(badge, element("h2", selected.title));
  const metaParts = [
    selected.interviewDate && "面试日期 " + selected.interviewDate,
    selected.savedAt && "收录于 " + selected.savedAt,
  ].filter(Boolean);
  if (metaParts.length) {
    card.append(element("p", metaParts.join(" · "), "workspace-meta"));
  }
  const body = element("div", undefined, "memory-review-markdown");
  renderMarkdown(body, selected.text);
  card.append(body, route(selected.routeLabel, selected.route));
  detail.append(card);
  if (focusEntry) {
    items.querySelector('[aria-pressed="true"]')?.focus();
  }
}

function setPanel(open, tab = panelTab) {
  panelTab = tab;
  $("task-context").hidden = !open;
  $("toggle-dot-panel").setAttribute("aria-expanded", String(open));
  if (open) renderPanel();
}

function renderPanelAbilities(body) {
  const cap = activeDot.capabilities;
  const role = element("p", cap?.description ?? activeDot.role);
  role.id = "dot-panel-role";

  const facts = element("dl", undefined, "dot-panel-facts");
  facts.append(element("dt", "模型"), element("dd", cap?.model ?? "演示模式"));

  const skillsDd = element("dd");
  skillsDd.id = "dot-panel-skills";
  if (cap?.skills?.length) {
    for (const skill of cap.skills) {
      const card = element("span", undefined, "dot-skill-card");
      card.title = skill.id;
      card.append(element("strong", skill.name));
      skillsDd.append(card);
    }
  } else {
    skillsDd.textContent = "未加载 Skill";
  }
  facts.append(element("dt", "技能（Skills）"), skillsDd);

  if (cap?.builtIn?.length) {
    const builtInDd = element("dd");
    builtInDd.id = "dot-panel-builtin";
    builtInDd.append(...cap.builtIn.map((item) => element("span", item, "dot-skill")));
    facts.append(element("dt", "内置能力"), builtInDd);
  }
  facts.append(element("dt", "外部连接（MCP）"), element("dd", "未连接"));

  body.replaceChildren(role, facts);

  if (activeDot.id === "review") {
    const sectionNode = element("section");
    sectionNode.id = "dot-review-memory";
    sectionNode.append(element("h2", "已落盘面经"));
    const list = element("ul");
    list.id = "dot-review-memory-list";
    for (const entry of getLibraryEntries("review")) {
      const li = element("li");
      const link = element("a", undefined, "dot-review-memory-entry");
      link.href = "#memory/review/" + entry.id;
      link.append(element("strong", entry.title), element("time", entry.savedAt ?? ""));
      li.append(link);
      list.append(li);
    }
    sectionNode.append(list);
    body.append(sectionNode);
  } else {
    const records = getLibraryEntries(activeDot.id);
    if (records.length) body.append(route(records[0].type, "#memory/" + activeDot.id));
  }
}

function renderPanel() {
  $("dot-panel-avatar").replaceChildren(activeDot.id === "room"
    ? element("span", undefined, "dot-icon bot-icon room-nav-icon") : dotIcon(activeDot.id));
  $("dot-panel-title").textContent = activeDot.name;
  const tabs = activeDot.id === "zhuma" ? ["能力", "当前任务", "项目", "设置"] : ["能力", "当前任务", "设置"];
  if (!tabs.includes(panelTab)) panelTab = tabs[0];
  $("showcase-panel-tabs").replaceChildren(...tabs.map((tab) => {
    const control = action(tab, () => setPanel(true, tab), "");
    control.setAttribute("aria-pressed", String(tab === panelTab));
    return control;
  }));
  const body = $("showcase-panel-body");
  if (panelTab === "能力") {
    renderPanelAbilities(body);
  } else if (panelTab === "当前任务") {
    body.replaceChildren(disclosure(activeThread.title, "这是当前会话的演示任务。可从「任务记录」打开处理步骤。"));
    if (activeDot.id === "zhuma") body.append(action("体验差异审核", reviewChange));
  } else if (panelTab === "项目") {
    body.replaceChildren(route("Personal Dot · 查看项目", "#memory/zhuma"),
      action("登记仓库", () => sampleFields("登记仓库", "仓库路径", "/workspace/example")));
  } else {
    body.replaceChildren(action("编辑 Dot 设置", () => sampleFields("Dot 设置", "显示名称", activeDot.name)));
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
    ...allDots.flatMap((dotEntry) =>
      getThreads(dotEntry).map((thread) => [dotEntry.name + " · " + thread.title, threadHref(dotEntry, thread)]),
    ),
    ...Object.keys(library).flatMap((scope) =>
      getLibraryEntries(scope).map((entry) => [
        entry.type + " · " + entry.title,
        getLibraryEntries(scope).length > 1 ? "#memory/" + scope + "/" + entry.id : "#memory/" + scope,
      ]),
    ),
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

const obsTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" });
const obsNumber = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });
const obsCost = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 10 });
const obsLabels = {
  completed: "已完成", failed: "失败", cancelled: "已取消", awaiting_user: "等待输入",
  ready_for_review: "待审核", passed: "通过", unavailable: "不可用",
  GENERATION: "模型", TOOL: "工具", AGENT: "Agent", SPAN: "步骤", ERROR: "错误", WARNING: "警告",
};
const obsModeLabels = { inspect: "查证", review: "复盘", chat: "对话", edit: "修改", resume: "简历", route: "路由" };
let obsFilter;
let obsFailedOnly = false;

function obsNameFor(kind, id) {
  const dict = kind === "dots" ? showcaseObservability.dotNames : showcaseObservability.groupNames;
  return dict[id] ?? id ?? "未知";
}

function obsTokenSummary({ tokens, reported, missing }) {
  return missing && !reported
    ? "Token 用量未上报"
    : obsNumber.format(tokens) + " Token" + (missing ? " · 部分未上报" : "");
}

function obsMetrics(item) {
  return [
    obsLabels[item.status] ?? obsLabels[item.level],
    typeof item.durationMs === "number" ? obsNumber.format(item.durationMs / 1000) + " 秒" : null,
    typeof item.tokens === "number" ? obsNumber.format(item.tokens) + " Token" : null,
    typeof item.cost === "number" ? (item.estimatedCost ? "估算 " : "") + obsCost.format(item.cost) : null,
  ].filter(Boolean).join(" · ");
}

function renderObsTree(observations) {
  const ids = new Set(observations.map(({ id }) => id));
  const groups = new Map();
  for (const item of [...observations].sort((a, b) => (a.startTime ?? "").localeCompare(b.startTime ?? ""))) {
    const parent = ids.has(item.parentObservationId) ? item.parentObservationId : null;
    if (!groups.has(parent)) groups.set(parent, []);
    groups.get(parent).push(item);
  }
  const seen = new Set();
  function branch(items) {
    const list = element("ol");
    for (const item of items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      const row = element("li");
      const step = element("div", undefined, failed(item) ? "call-step call-failed" : "call-step");
      const titleText = [
        failed(item) ? "失败" : null,
        obsLabels[item.type] ?? item.type,
        item.dotID ? obsNameFor("dots", item.dotID) : item.name,
      ].filter(Boolean).join(" · ");
      const detailsText = [
        obsMetrics(item),
        item.model,
        item.phase,
        item.reason,
        typeof item.inputTokens === "number" && "输入 " + obsNumber.format(item.inputTokens),
        typeof item.outputTokens === "number" && "输出 " + obsNumber.format(item.outputTokens),
      ].filter(Boolean).join(" · ");
      step.append(element("strong", titleText), element("span", detailsText));
      row.append(step);
      if (groups.has(item.id)) row.append(branch(groups.get(item.id)));
      list.append(row);
    }
    return list;
  }
  const root = branch(groups.get(null) ?? []);
  const orphans = observations.filter((item) => !seen.has(item.id));
  if (orphans.length) root.append(...branch(orphans).children);
  return root;
}

function renderObsRun({ run, observations, broken }) {
  const card = element("details", undefined, broken ? "run run-failed" : "run");
  const summary = element("summary");
  const [, dot, mode] = (run.name ?? "").split(".");
  const headingText = [
    broken ? "失败链路" : null,
    run.groupID ? obsNameFor("groups", run.groupID) : null,
    obsNameFor("dots", run.dotID ?? dot),
    obsModeLabels[mode] ?? mode,
    run.title,
  ].filter(Boolean).join(" · ");
  const heading = element("span", undefined, "run-heading");
  heading.append(element("strong", headingText));
  const date = new Date(run.startTime);
  if (Number.isFinite(date.getTime())) {
    const started = element("time", obsTime.format(date));
    started.dateTime = run.startTime;
    heading.append(started);
  }
  const summaryMetrics = [
    obsMetrics(run),
    typeof run.modelRequests === "number" && run.modelRequests + " 次模型调用",
    typeof run.toolCalls === "number" && run.toolCalls + " 次工具调用",
  ].filter(Boolean).join(" · ");
  summary.append(heading, element("span", summaryMetrics, "run-metrics"));

  const detail = element("div", undefined, "run-detail");
  const meta = element("p", undefined, "run-trace-meta");
  meta.append(element("span", "Trace ID " + run.traceId));
  if (run.href) meta.append(route("查看对应对话 ↗", run.href));
  if (meta.querySelector("a")) meta.querySelector("a").classList.add("run-jump-link");
  detail.append(meta, renderObsTree(observations));
  card.append(summary, detail);
  return card;
}

function renderObservability() {
  const model = summarizeRuns(showcaseObservability.runs, showcaseObservability.observations, false);
  const { rows, totals, dots: dotStats, groups: groupStats } = model;
  const host = element("div", undefined, "observability");
  host.append(element(
    "p",
    "以下展示当前演示会话对应的真实运行链路（已脱敏，不含提示词与源码内容；统计口径与真实工作台「运行观测」一致）。",
    "observability-note",
  ));

  const overview = element("section", undefined, "overview-stats");
  overview.setAttribute("aria-label", "运行总览");
  for (const [label, value] of [
    ["总消耗", obsTokenSummary(totals)],
    ["失败链路", rows.filter(({ broken }) => broken).length + " / " + rows.length],
  ]) {
    const tile = element("div");
    tile.append(element("span", label), element("strong", value));
    overview.append(tile);
  }
  host.append(overview);

  const statGroups = element("div", undefined, "stat-groups");
  for (const [kind, headingText, entries] of [
    ["dots", "每个 Dot", dotStats],
    ["groups", "每个群聊", groupStats],
  ]) {
    const sectionNode = element("section");
    sectionNode.append(element("h2", headingText));
    const cardsHost = element("div", undefined, "stat-cards");
    const cards = [...entries].sort(([, a], [, b]) => b.tokens - a.tokens).map(([id, entry]) => {
      const btn = element("button", undefined, "stat-card");
      btn.type = "button";
      btn.setAttribute("aria-pressed", String(obsFilter?.kind === kind && obsFilter.id === id));
      btn.append(
        element("strong", obsNameFor(kind, id)),
        element("b", obsTokenSummary(entry)),
        element("small", entry.traces.size + " 条链路"),
      );
      btn.addEventListener("click", () => {
        obsFilter = obsFilter?.kind === kind && obsFilter.id === id ? undefined : { kind, id };
        renderObservability();
      });
      return btn;
    });
    cardsHost.append(...(cards.length ? cards : [element("p", "当前范围暂无运行")]));
    sectionNode.append(cardsHost);
    statGroups.append(sectionNode);
  }
  host.append(statGroups);

  const toolbar = element("div", undefined, "run-toolbar");
  toolbar.append(element("h2", "运行链路"));
  if (obsFilter) {
    const clear = action(obsNameFor(obsFilter.kind, obsFilter.id) + " ×", () => {
      obsFilter = undefined;
      renderObservability();
    }, "");
    toolbar.append(clear);
  }
  const failedLabel = element("label");
  const failedCheckbox = element("input");
  failedCheckbox.type = "checkbox";
  failedCheckbox.checked = obsFailedOnly;
  failedCheckbox.addEventListener("change", () => {
    obsFailedOnly = failedCheckbox.checked;
    renderObservability();
  });
  failedLabel.append(failedCheckbox, document.createTextNode(" 只看有失败的链路"));
  toolbar.append(failedLabel);
  host.append(toolbar);

  const visible = rows.filter(({ run, touchedDots, broken }) => {
    if (obsFailedOnly && !broken) return false;
    if (obsFilter?.kind === "dots") return touchedDots.has(obsFilter.id);
    if (obsFilter?.kind === "groups") return run.groupID === obsFilter.id;
    return true;
  });
  const list = element("section", undefined, "run-list");
  list.setAttribute("aria-label", "最近运行");
  list.append(...(visible.length
    ? visible.map(renderObsRun)
    : [element("p", "没有符合筛选条件的链路")]));
  host.append(list);

  $("secondary-content").replaceChildren(host);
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
  renderObservability();
}

function demoPrompt() {
  const key = threadKey(activeDot, activeThread);
  if (activeDot.id === "room") {
    const messages = extraMessages.get(key) ?? [];
    if (!messages.length) {
      extraMessages.set(key, activeThread.messages.map((entry) => ({ ...entry })));
      showSession();
    }
    const userNodes = conversation.querySelectorAll(".message.user");
    const lastUser = userNodes[userNodes.length - 1];
    if (lastUser) lastUser.scrollIntoView({ block: "start" });
    else conversation.scrollTop = conversation.scrollHeight;
    return;
  }
  const records = getLibraryEntries(activeDot.id);
  const record = records[0] ?? getLibraryEntries("zhuma")[0];
  const scope = Object.hasOwn(library, activeDot.id) ? activeDot.id : "zhuma";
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
  const messages = extraMessages.get(key) ?? [];
  const nextIndex = Math.floor(messages.length / 2);
  if (nextIndex >= samples.length) {
    conversation.scrollTop = conversation.scrollHeight;
    return;
  }
  const sample = samples[nextIndex];
  messages.push({ user: true, text: sample.user }, { text: sample.reply });
  extraMessages.set(key, messages);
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
  dialog("任务记录", ...activeThread.messages.filter((message) => message.details).map(({ details }) =>
    disclosure(details.label, details.text)),
  disclosure("会话回放", activeThread.title)));
$("demo-prompt").addEventListener("click", demoPrompt);
window.addEventListener("hashchange", showSession);
showSession();
