import { api } from "../core/api.js";
import { $, button, dotIcon, element, perform } from "../core/dom.js";
import { dotModel, getDot, state } from "../core/state.js";
import { openWorkspaceMemory } from "./memory.js";

let renderedDot;
let section = "abilities";
let opener;
let reviewMemoryRequest = 0;
const taskPanelSection = () => state.dot === "zhuma" && (state.task?.repositoryID || state.task?.groupID) ? "projects" : "task";
const savedDate = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});

async function renderSavedReviews(dotID) {
  const request = ++reviewMemoryRequest;
  const panel = $("dot-review-memory");
  panel.hidden = dotID !== "review";
  if (panel.hidden) return;

  const list = $("dot-review-memory-list");
  const status = $("dot-review-memory-status");
  list.replaceChildren();
  status.textContent = "正在加载…";
  const current = () => request === reviewMemoryRequest && state.dot === "review" && !$("task-context").hidden;
  try {
    const { saved } = await api("/api/workspace-memory/review");
    if (!current()) return;
    for (const { id, title, savedAt } of [...saved].sort((a, b) => b.savedAt.localeCompare(a.savedAt))) {
      const row = element("li");
      const parsed = new Date(savedAt);
      const time = element("time", Number.isFinite(parsed.getTime()) ? savedDate.format(parsed) : "");
      if (Number.isFinite(parsed.getTime())) time.dateTime = savedAt;
      const entry = button(undefined, () =>
        openWorkspaceMemory("review", { selectedID: id, filter: "saved", pushHistory: true }),
      "dot-review-memory-entry");
      entry.append(element("strong", title), time);
      row.append(entry);
      list.append(row);
    }
    status.textContent = saved.length ? "" : "还没有已落盘的面经。";
  } catch {
    if (current()) status.textContent = "面经加载失败，请重新打开面板。";
  }
}

export function renderDotPanel(force = false) {
  const isZhuma = state.dot === "zhuma";
  const taskTab = document.querySelector('[data-panel-section="task"]');
  taskTab.hidden = isZhuma && Boolean(state.task?.repositoryID || state.task?.groupID);
  taskTab.textContent = isZhuma ? "任务配置" : "当前任务";
  document.querySelector('[data-panel-section="projects"]').hidden = !isZhuma;
  if ($("task-context").hidden) return;
  if (section === "task" && taskTab.hidden) setSection("projects");
  else if (section === "projects" && !isZhuma) setSection("abilities");
  if (!force && renderedDot === state.dot) return;
  const dot = getDot(state.dot);
  if (!dot) return;
  renderedDot = dot.id;
  $("task-context").dataset.sessionDot = dot.id;
  const capability = state.dotCapabilities[dot.id];
  $("dot-panel-avatar").replaceChildren(dotIcon(dot.id));
  $("dot-panel-title").textContent = dot.name;
  $("dot-panel-role").textContent = capability?.description ?? dot.role ?? "";
  $("dot-panel-role").hidden = !$("dot-panel-role").textContent;
  $("dot-panel-model").textContent = dotModel(dot.id) ?? "演示模式";
  $("dot-panel-skills").replaceChildren(...(capability?.skills?.length
    ? capability.skills.map(({ id, name }) => {
        const card = element("span", undefined, "dot-skill-card");
        card.title = id;
        card.append(element("strong", name || id));
        return card;
      })
    : [document.createTextNode("未加载 Skill")]));
  const builtIn = capability?.builtIn ?? [];
  $("dot-panel-builtin-label").hidden = !builtIn.length;
  $("dot-panel-builtin").hidden = !builtIn.length;
  $("dot-panel-builtin").replaceChildren(...builtIn.map((name) => element("span", name, "dot-skill")));
  $("dot-display-name").value = dot.name;
  const select = $("dot-model-choice");
  select.replaceChildren(
    new Option("使用服务端配置", ""),
    ...state.models.choices.map((modelID) => new Option(modelID, modelID)),
  );
  const selected = state.dotSettings[dot.id]?.modelID;
  select.value = state.models.choices.includes(selected) ? selected : "";
  select.disabled = !state.models.choices.length;
  $("dot-settings-status").textContent = "";
  void renderSavedReviews(dot.id);
}

function setSection(next) {
  section = next;
  for (const tab of document.querySelectorAll("[data-panel-section]")) {
    const active = tab.dataset.panelSection === next;
    tab.setAttribute("aria-pressed", String(active));
    $(tab.getAttribute("aria-controls")).hidden = !active;
  }
  $("show-task-actions").setAttribute("aria-expanded", String(next === taskPanelSection()));
}

function closePanel() {
  $("task-context").hidden = true;
  $("toggle-dot-panel").setAttribute("aria-expanded", "false");
  $("show-task-actions").setAttribute("aria-expanded", "false");
  (opener?.hidden ? $("toggle-dot-panel") : opener)?.focus();
}

export function bindDotPanel(onSaved) {
  function toggle(next, trigger) {
    if (!$("task-context").hidden && (next === "abilities" || section === next)) {
      closePanel();
      return;
    }
    opener = trigger;
    $("task-context").hidden = false;
    $("toggle-dot-panel").setAttribute("aria-expanded", "true");
    renderDotPanel(true);
    setSection(next);
    $("close-dot-panel").focus();
  }

  $("toggle-dot-panel").onclick = ({ currentTarget }) => toggle("abilities", currentTarget);
  $("show-task-actions").onclick = ({ currentTarget }) => toggle(taskPanelSection(), currentTarget);
  $("close-dot-panel").onclick = closePanel;
  for (const tab of document.querySelectorAll("[data-panel-section]")) {
    tab.onclick = () => setSection(tab.dataset.panelSection);
  }
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("task-context").hidden && !document.querySelector("dialog[open]")) {
      closePanel();
    }
  });

  $("dot-settings-form").onsubmit = (event) => {
    event.preventDefault();
    const dotID = state.dot;
    const input = $("dot-display-name");
    const name = input.value.trim();
    const status = $("dot-settings-status");
    if (!name) {
      status.textContent = "请输入显示名称。";
      input.focus();
      return;
    }
    const save = $("dot-settings-save");
    const modelID = $("dot-model-choice").value || null;
    if (save.disabled) return;
    save.disabled = true;
    status.textContent = "正在保存…";
    perform(async () => {
      try {
        const saved = await api("/api/dots/" + encodeURIComponent(dotID) + "/settings", { name, modelID });
        state.dotSettings[dotID] = saved;
        onSaved();
        if (state.dot === dotID) {
          renderDotPanel(true);
          status.textContent = "已保存";
        }
      } catch (error) {
        if (state.dot === dotID) status.textContent = error.message;
        else throw error;
      } finally {
        save.disabled = false;
      }
    });
  };
}
