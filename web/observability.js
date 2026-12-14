import { api } from "./core/api.js";
import { bindThemeToggle, initTheme } from "./core/theme.js";
import { failed, summarizeRuns } from "./observability-stats.js";

initTheme();
bindThemeToggle(document.querySelector("#theme-toggle"));

const list = document.querySelector("#runs");
const template = document.querySelector("#run-template");
const status = document.querySelector("#run-status");
const refresh = document.querySelector("#refresh");
const dashboardDays = document.querySelector("#dashboard-days");
const dashboardScope = document.querySelector("#dashboard-scope");
if (new URLSearchParams(location.search).get("scope") === "evaluation") dashboardScope.value = "evaluation";
const dashboard = document.querySelector("#dashboard");
const failedOnly = document.querySelector("#failed-only");
const clearFilter = document.querySelector("#clear-filter");
const pagination = document.querySelector(".run-pagination");
const previousPage = document.querySelector("#previous-page");
const nextPage = document.querySelector("#next-page");
const pageInfo = document.querySelector("#page-info");
const pageSize = 30;
let page = 1;
let activeFilter;
let model;
let names = { dots: {}, groups: {} };
const time = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" });
const number = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });
const labels = {
  completed: "已完成", failed: "失败", cancelled: "已取消", awaiting_user: "等待输入",
  ready_for_review: "待审核", passed: "通过", unavailable: "不可用",
  clarify: "等待选择 Dot", new_task: "新任务", continue: "继续任务",
  GENERATION: "模型", TOOL: "工具", AGENT: "Agent", SPAN: "步骤", ERROR: "错误", WARNING: "警告",
};
const dotLabels = { zhuma: "筑码", review: "面试复盘", resume: "简历", chat: "通用", group: "群聊" };
const modeLabels = { inspect: "查证", review: "复盘", chat: "对话", edit: "修改", resume: "简历", route: "路由" };
const errors = {
  LANGFUSE_AUTH_FAILED: "Langfuse 认证失败，请核对项目密钥和区域地址。",
  LANGFUSE_READ_FAILED: "暂时无法读取 Langfuse，请检查服务地址后重试。",
  LANGFUSE_RATE_LIMITED: "Langfuse 请求过于频繁，请稍后刷新。",
  EVAL_SCOPE_UNSUPPORTED: "当前服务尚未加载评测筛选功能。请重启 Personal Dot 后刷新。",
};
const nameFor = (kind, id) => names[kind][id] ?? (kind === "dots" ? dotLabels[id] ?? id ?? "未知" : "群聊 " + String(id ?? "").slice(0, 8));
const cacheRate = ({ measured, cached, input }) => measured && input > 0
  ? new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 }).format(cached / input)
  : "—";
const tokenSummary = ({ tokens, reported, missing }) => missing && !reported
  ? "Token 用量未上报"
  : number.format(tokens) + " Token" + (missing ? " · 部分未上报" : "");

function text(tag, value) {
  const element = document.createElement(tag);
  element.textContent = value;
  return element;
}

function metrics(run) {
  return [
    labels[run.status] ?? labels[run.level],
    typeof run.durationMs === "number" ? number.format(run.durationMs / 1000) + " 秒" : null,
    typeof run.tokens === "number" ? number.format(run.tokens) + " Token" : null,
    run.usageReported === false ? "Token 用量未上报" : run.partialUsage ? "部分调用未上报" : null,
    typeof run.cost === "number"
      ? (run.estimatedCost ? "估算 " : "") + new Intl.NumberFormat("en-US", {
        style: "currency", currency: "USD", maximumFractionDigits: 10,
      }).format(run.cost)
      : null,
    run.source === "fixture" ? "演示" : null,
  ].filter(Boolean).join(" · ");
}

function renderTree(observations) {
  const ids = new Set(observations.map(({ id }) => id));
  const groups = new Map();
  for (const item of [...observations].sort((a, b) => (a.startTime ?? "").localeCompare(b.startTime ?? ""))) {
    const parent = ids.has(item.parentObservationId) ? item.parentObservationId : null;
    if (!groups.has(parent)) groups.set(parent, []);
    groups.get(parent).push(item);
  }
  const seen = new Set();
  function branch(items) {
    const list = document.createElement("ol");
    for (const item of items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      const row = document.createElement("li");
      const step = document.createElement("div");
      step.className = failed(item) ? "call-step call-failed" : "call-step";
      const title = document.createElement("strong");
      title.textContent = [failed(item) ? "失败" : null, labels[item.type] ?? item.type,
        item.evalTurn && "第 " + item.evalTurn + " 轮", item.evalRequest && "请求 " + item.evalRequest,
        item.isRoot && item.evalCase ? item.evalCase : item.dotID ? nameFor("dots", item.dotID) : item.name].filter(Boolean).join(" · ");
      const details = document.createElement("span");
      details.textContent = [
        metrics(item), item.model, item.phase, item.reason,
        failed(item) && item.stopReason,
        typeof item.firstTextMs === "number" && "首文本 " + number.format(item.firstTextMs) + " ms",
        typeof item.inputTokens === "number" && "输入 " + number.format(item.inputTokens),
        typeof item.outputTokens === "number" && "输出 " + number.format(item.outputTokens),
        typeof item.cachedTokens === "number" && "缓存 " + number.format(item.cachedTokens),
        item.inputTokens > 0 && typeof item.cachedTokens === "number" &&
          "命中 " + cacheRate({ measured: true, input: item.inputTokens, cached: item.cachedTokens }),
      ].filter(Boolean).join(" · ");
      step.append(title, details);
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

function renderRun({ run, observations, truncated, broken }) {
  const card = template.content.firstElementChild.cloneNode(true);
  const [, dot, mode] = (run.name ?? "").split(".");
  card.classList.toggle("run-failed", broken);
  card.querySelector("strong").textContent = [
    broken ? "失败链路" : null, run.groupID ? nameFor("groups", run.groupID) : null,
    nameFor("dots", run.dotID ?? dot), run.evalCase ?? modeLabels[mode] ?? mode,
  ].filter(Boolean).join(" · ");
  const date = new Date(run.startTime);
  if (Number.isFinite(date.getTime())) {
    const started = card.querySelector("time");
    started.dateTime = run.startTime;
    started.textContent = time.format(date);
  }
  card.querySelector(".run-metrics").textContent = [
    metrics(run),
    typeof run.goals === "number" && "目标 " + run.matched + "/" + run.goals,
    typeof run.modelRequests === "number" && run.modelRequests + " 次模型调用",
    typeof run.toolCalls === "number" && run.toolCalls + " 次工具调用",
  ].filter(Boolean).join(" · ");
  const detail = card.querySelector(".run-detail");
  let requested = false;
  card.addEventListener("toggle", async () => {
    if (!card.open || requested) return;
    requested = true;
    detail.textContent = "正在读取运行步骤…";
    try {
      const data = truncated ? await api("/api/observability/runs/" + encodeURIComponent(run.traceId))
        : { observations, truncated };
      const info = document.createElement("p");
      info.textContent = (run.evalBatch ? "批次 " + run.evalBatch + " · " : "") +
        "Trace ID " + run.traceId + (run.turnID ? " · Turn ID " + run.turnID : "") +
        (data.truncated ? " · 仅显示部分步骤" : "");
      detail.replaceChildren(info, renderTree(data.observations));
    } catch (error) {
      requested = false;
      detail.textContent = (errors[error.code ?? error.message] ?? "无法读取这次运行。") + " 收起后重新展开即可重试。";
    }
  });
  return card;
}

function renderCards(kind, entries) {
  const host = document.querySelector(kind === "dots" ? "#dot-stats" : "#group-stats");
  const cards = [...entries].sort(([, a], [, b]) => b.tokens - a.tokens).map(([id, entry]) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "stat-card";
    button.dataset.owner = id;
    button.setAttribute("aria-pressed", String(activeFilter?.kind === kind && activeFilter.id === id));
    button.append(text("strong", nameFor(kind, id)), text("b", tokenSummary(entry)),
      text("small", "缓存命中 " + cacheRate(entry) + " · " + entry.traces.size + " 条链路"));
    button.addEventListener("click", () => {
      activeFilter = activeFilter?.kind === kind && activeFilter.id === id ? undefined : { kind, id };
      page = 1;
      draw();
      [...host.querySelectorAll("button")].find((item) => item.dataset.owner === id)?.focus();
    });
    return button;
  });
  host.replaceChildren(...(cards.length ? cards : [text("p", "当前范围暂无运行")]));
}

function draw() {
  if (!model) return;
  const { rows, totals, dots, groups } = model;
  const tiles = [
    ["总消耗", tokenSummary(totals)],
    ["输入缓存命中率", cacheRate(totals)],
    ["失败链路", rows.filter(({ broken }) => broken).length + " / " + rows.length],
  ].map(([label, value]) => {
    const tile = document.createElement("div");
    tile.append(text("span", label), text("strong", value));
    return tile;
  });
  document.querySelector("#overview-stats").replaceChildren(...tiles);
  const stages = document.querySelector("#cache-stages");
  stages.hidden = dashboardScope.value !== "evaluation";
  if (!stages.hidden) {
    stages.replaceChildren(...[["first", "首轮首请求"], ["followUp", "追问首请求"], ["additional", "同轮追加请求"]]
      .map(([key, label]) => {
        const stage = model.cacheStages[key];
        const tile = document.createElement("div");
        const detail = stage.count + " 次 · 未命中 " + number.format(stage.input - stage.cached) + " Token";
        tile.append(text("span", label + "命中率"), text("strong", cacheRate({ ...stage, measured: stage.count })),
          text("small", (stage.count ? detail : "暂无有效样本") + (stage.missing ? " · " + stage.missing + " 次缺数据" : "")));
        return tile;
      }));
  }
  renderCards("dots", dots);
  renderCards("groups", groups);
  clearFilter.hidden = !activeFilter;
  if (activeFilter) clearFilter.textContent = nameFor(activeFilter.kind, activeFilter.id) + " ×";
  const visible = rows.filter(({ run, touchedDots, broken }) => {
    if (failedOnly.checked && !broken) return false;
    if (activeFilter?.kind === "dots") return touchedDots.has(activeFilter.id);
    if (activeFilter?.kind === "groups") return run.groupID === activeFilter.id;
    return true;
  });
  const pageCount = Math.max(1, Math.ceil(visible.length / pageSize));
  page = Math.min(page, pageCount);
  const start = (page - 1) * pageSize;
  list.replaceChildren(...(visible.length
    ? visible.slice(start, start + pageSize).map(renderRun)
    : [text("p", "没有符合筛选条件的链路")]));
  pagination.hidden = !visible.length;
  pageInfo.textContent = "第 " + page + " / " + pageCount + " 页 · 共 " + visible.length + " 条";
  previousPage.disabled = page === 1;
  nextPage.disabled = page === pageCount;
}

async function load() {
  refresh.disabled = true;
  dashboardDays.disabled = true;
  dashboardScope.disabled = true;
  status.textContent = "正在读取 Langfuse…";
  try {
    const { scope, configured, runs, observations, truncated, rootsTruncated, childrenTruncated, dotNames, groupNames } =
      await api("/api/observability/dashboard?" + new URLSearchParams({ days: dashboardDays.value, scope: dashboardScope.value }));
    if (dashboardScope.value === "evaluation" && scope !== "evaluation") throw new Error("EVAL_SCOPE_UNSUPPORTED");
    names = { dots: dotNames, groups: groupNames };
    model = summarizeRuns(runs, observations, truncated);
    dashboard.hidden = !runs.length;
    if (activeFilter && !model[activeFilter.kind].has(activeFilter.id)) activeFilter = undefined;
    if (runs.length) draw();
    else { list.replaceChildren(); pagination.hidden = true; }
    status.textContent = !configured ? "请在 .env 配置 Langfuse 项目密钥并重启 Personal Dot。"
      : rootsTruncated && childrenTruncated ? "运行和执行步骤均达到读取上限，当前统计不完整。"
      : rootsTruncated ? "运行记录达到读取上限，当前统计不完整。"
      : childrenTruncated ? "执行步骤达到读取上限，当前统计不完整。"
      : runs.length ? "" : dashboardScope.value === "evaluation"
        ? "暂无模型评测。启用追踪后运行真实模型评测，等待几秒再刷新。"
        : "暂无运行记录。完成一次 Dot 任务后，等待几秒再刷新。";
  } catch (error) {
    model = undefined;
    dashboard.hidden = true;
    pagination.hidden = true;
    list.replaceChildren();
    status.textContent = errors[error.code ?? error.message] ?? "读取失败，请重试。";
  } finally {
    refresh.disabled = false;
    dashboardDays.disabled = false;
    dashboardScope.disabled = false;
  }
}

refresh.addEventListener("click", load);
dashboardScope.addEventListener("change", () => {
  const url = new URL(location.href);
  if (dashboardScope.value === "evaluation") url.searchParams.set("scope", "evaluation");
  else url.searchParams.delete("scope");
  history.replaceState(null, "", url);
  page = 1;
  activeFilter = undefined;
  failedOnly.checked = false;
  dashboard.hidden = true;
  list.replaceChildren();
  pagination.hidden = true;
  void load();
});
dashboardDays.addEventListener("change", () => { page = 1; void load(); });
failedOnly.addEventListener("change", () => { page = 1; draw(); });
clearFilter.addEventListener("click", () => { activeFilter = undefined; page = 1; draw(); failedOnly.focus(); });
for (const [button, offset] of [[previousPage, -1], [nextPage, 1]]) {
  button.addEventListener("click", () => {
    page += offset;
    draw();
    document.querySelector("#runs-title").scrollIntoView();
  });
}
void load();
