import { api } from "../core/api.js";
import { $, button, dotIcon, element, showDialog } from "../core/dom.js";
import { availableDots, state, taskDot } from "../core/state.js";
import { draft, openDot, sessionTitle } from "./sessions.js";
import { openTask } from "./task.js";

export function renderAssistantDirectory() {
  for (const id of ["zhuma", "review"]) {
    const name = state.dotSettings[id]?.name;
    document.querySelector('[data-dot="' + id + '"] strong').textContent =
      name ?? (id === "zhuma" ? "筑码" : "复盘");
  }
  const groups = state.groups.map((group) => {
    const entry = button(undefined, () => draft(state.dot, { room: true, groupID: group.id }), "nav room-link");
    entry.dataset.group = group.id;
    if (state.groupID === group.id) entry.setAttribute("aria-current", "page");
    entry.append(element("span", "群", "dot-icon room-icon"), element("strong", group.name));
    return entry;
  });
  const dots = availableDots().filter(({ id }) => id !== "zhuma" && id !== "review").map(({ id, name }) => {
    const entry = button(undefined, () => openDot(id), "dot");
    entry.dataset.dot = id;
    if (!state.room && state.dot === id) {
      entry.classList.add("active");
      entry.setAttribute("aria-current", "page");
    }
    entry.append(dotIcon(id), element("strong", name));
    return entry;
  });
  $("custom-groups").replaceChildren(...groups);
  $("custom-dots").replaceChildren(...dots);
}

export function createAssistant() {
  let kind = "dot";
  const panel = element("div");
  const tabs = element("nav", undefined, "create-tabs");
  tabs.setAttribute("aria-label", "创建类型");
  const fields = element("div", undefined, "create-fields");
  const nameLabel = element("label", "Dot 名称");
  const name = element("input");
  name.maxLength = 48;
  name.required = true;
  nameLabel.append(name);
  const descriptionLabel = element("label", "Dot 身份设定（System Prompt）");
  const description = element("textarea");
  description.maxLength = 2000;
  description.rows = 4;
  descriptionLabel.append(description);
  const members = element("fieldset", undefined, "create-members");
  members.append(element("legend", "群聊成员"));
  for (const dot of availableDots()) {
    const choice = element("label");
    const input = element("input");
    input.type = "checkbox";
    input.value = dot.id;
    choice.append(input, dotIcon(dot.id), element("span", dot.name));
    members.append(choice);
  }

  const drafts = {
    dot: { name: "", description: "" },
    group: { name: "", description: "" },
  };
  function selectKind(next) {
    if (next !== kind) {
      drafts[kind] = { name: name.value, description: description.value };
      kind = next;
      name.value = drafts[kind].name;
      description.value = drafts[kind].description;
    }
    const isGroup = kind === "group";
    dotTab.setAttribute("aria-pressed", String(!isGroup));
    groupTab.setAttribute("aria-pressed", String(isGroup));
    nameLabel.firstChild.nodeValue = isGroup ? "群聊名称" : "Dot 名称";
    descriptionLabel.firstChild.nodeValue = isGroup ? "群聊目标（可选）" : "Dot 身份设定（System Prompt）";
    description.placeholder = isGroup ? "写下这个群聊要协作完成的目标" : "设定 Dot 的角色、职责和回答方式";
    members.hidden = !isGroup;
  }

  const dotTab = button("新建 Dot", () => selectKind("dot"));
  const groupTab = button("新建群聊", () => selectKind("group"));
  tabs.append(dotTab, groupTab);
  fields.append(nameLabel, descriptionLabel, members);
  panel.append(tabs, fields);
  selectKind("dot");

  const message = element("p");
  message.setAttribute("role", "status");
  panel.append(message);
  showDialog("新建个人助手或协作群聊", panel, async () => {
    const title = name.value.trim();
    if (!title) {
      message.textContent = "请输入名称。";
      name.focus();
      return false;
    }
    const memberIDs = [...members.querySelectorAll("input:checked")].map((input) => input.value);
    if (kind === "group" && !memberIDs.length) {
      message.textContent = "请至少选择一个 Dot 作为群聊成员。";
      members.querySelector("input")?.focus();
      return false;
    }
    if (kind === "dot") {
      const item = await api("/api/dots", { name: title, role: description.value.trim() });
      state.customDots.unshift(item);
      renderAssistantDirectory();
      draft(item.id);
    } else {
      const item = await api("/api/groups", { name: title, goal: description.value.trim(), memberIDs });
      state.groups.unshift(item);
      renderAssistantDirectory();
      draft(state.dot, { room: true, groupID: item.id });
    }
  }, "创建", { fixedSize: true });
}

export function bindSearch() {
  const searchDialog = $("search-dialog");
  const searchInput = $("session-query");
  const searchResults = $("session-results");

  function renderSearchResults() {
    const query = searchInput.value.trim().toLowerCase();
    function result(dotID, label, kind, action) {
      const entry = button(undefined, async () => {
        await action();
        searchDialog.close();
      }, "nav");
      entry.append(
        dotIcon(dotID),
        element("span", label, "search-result-label"),
        element("small", kind, "search-result-kind"),
      );
      return entry;
    }

    const dots = availableDots()
      .filter(({ name }) => name.toLowerCase().includes(query))
      .map(({ id, name }) => result(id, name, "Dot", () => openDot(id)));
    const sessions = [];
    for (const task of state.tasks) {
      const title = sessionTitle(task);
      if (title.toLowerCase().includes(query)) {
        sessions.push(result(taskDot(task), title, "会话", () => openTask(task.id)));
      }
      if (sessions.length >= (query ? 30 : 6)) break;
    }
    searchResults.replaceChildren(...dots, ...sessions);
    if (!searchResults.firstChild) searchResults.append(element("p", "没有匹配结果。"));
  }

  $("open-search").onclick = () => {
    searchInput.value = "";
    renderSearchResults();
    searchDialog.showModal();
    searchInput.focus();
  };
  $("close-search").onclick = () => searchDialog.close();
  searchInput.addEventListener("input", renderSearchResults);
}
