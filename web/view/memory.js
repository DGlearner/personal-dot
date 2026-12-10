import { api } from "../core/api.js";
import { submitAction } from "../core/actions.js";
import { $, button, dotIcon, element, perform, setPage, showDialog } from "../core/dom.js";
import { state } from "../core/state.js";
import { registerRepository } from "./bootstrap.js";
import { appendInterviewBreakdown, appendResumeContent, appendResumeText, openInterviewSave, openResumeSave, renderMarkdown, resumeDateFor } from "./messages.js";
import { openTask } from "./task.js";
import { closeTaskStream } from "./stream.js";

let workspaceRequest = 0;
let memoriesDialogVersion = 0;

const workspaceKinds = {
  project: "项目简介",
  missing: "待填写",
  saved: "已收录面经",
  candidate: "整理中的面经",
  resume: "简历草稿",
  resumePdf: "PDF 简历版本",
};

function resumeVerificationLabel(entry) {
  if (entry.verification?.status === "needs_review") return "正文待核验";
  if (entry.verification?.status === "partially_edited") return "部分亮点待核验";
  return "";
}

function workspaceEntries(dotID, data) {
  if (dotID === "resume") return [
    ...data.saved.map((entry) => ({
      ...entry, kind: "resume", preview: resumeDateFor(entry) + " · " + entry.draft.target,
    })),
    ...(data.pdfs ?? []).map((entry) => ({
      ...entry, kind: "resumePdf", preview: resumeDateFor(entry) + " · " + entry.fileName,
    })),
  ].sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  if (dotID === "zhuma") {
    return data.projects.map(({ repository, memory }) => ({
      id: repository.id,
      title: repository.name,
      path: repository.path,
      kind: memory?.summary ? "project" : "missing",
      preview: memory?.summary || repository.path,
      memory,
    }));
  }
  return [
    ...data.saved.map((entry) => ({ ...entry, kind: "saved" })),
    ...data.candidates.map((entry) => ({ ...entry, kind: "candidate" })),
  ].map((entry) => ({
    ...entry,
    preview: entry.notes || entry.review.feedback || entry.review.quote ||
      entry.review.summaryMarkdown?.replace(/^#{1,6}\s+/gm, "").slice(0, 120),
  }));
}

function memoryBadge(kind) {
  const badge = element("span", workspaceKinds[kind], "memory-badge");
  badge.dataset.kind = kind;
  return badge;
}

function memoryDate(value) {
  return new Date(value).toLocaleString("zh-CN");
}

function renderProjectDetail(panel, entry, drafts, onSaved) {
  panel.append(element("p", entry.path, "workspace-meta memory-source"));
  const form = element("form");
  const label = element("label", "项目简介");
  const summary = element("textarea");
  summary.value = drafts.get(entry.id) ?? entry.memory?.summary ?? "";
  summary.maxLength = 4000;
  summary.rows = 6;
  summary.placeholder = "记录项目用途、主要模块或需要长期记住的约定…";
  summary.oninput = () => drafts.set(entry.id, summary.value);
  label.append(summary);
  const actions = element("div", undefined, "workspace-actions");
  const save = element("button", "保存简介", "memory-button memory-primary");
  save.type = "submit";
  const status = element("span", entry.memory ? "更新于 " + memoryDate(entry.memory.updatedAt) : "", "workspace-meta");
  status.setAttribute("role", "status");
  actions.append(save, status);
  form.append(label, actions);
  form.onsubmit = (event) => {
    event.preventDefault();
    perform(async () => {
      const submitted = summary.value;
      save.disabled = true;
      status.textContent = "";
      try {
        const saved = await submitAction("/api/workspace-memory/zhuma/" + encodeURIComponent(entry.id), { summary: submitted });
        if (drafts.get(entry.id) === submitted) drafts.delete(entry.id);
        if (summary.value === submitted) summary.value = saved.summary;
        status.textContent = "已保存 · " + memoryDate(saved.updatedAt);
        onSaved(saved);
      } finally {
        save.disabled = false;
      }
    });
  };
  panel.append(form);
}

function renderReviewContent(panel, review) {
  const { quote, feedback, practice, breakdown, summaryMarkdown } = review;
  for (const [label, text] of [
    ["原文引用", !breakdown && quote],
    ["复盘点评", !summaryMarkdown && feedback],
    ["复练题", !breakdown && practice],
  ]) {
    if (!text) continue;
    const part = element("div", undefined, "workspace-review-part");
    part.append(element("h3", label), element("p", text));
    panel.append(part);
  }
  if (summaryMarkdown) {
    const draft = element("div", undefined, "memory-review-markdown");
    renderMarkdown(draft, summaryMarkdown);
    panel.append(draft);
  } else appendInterviewBreakdown(panel, review);
}

function editReviewTitle(entry, onRenamed) {
  const field = element("input");
  field.value = entry.title;
  field.maxLength = 160;
  field.required = true;
  const label = element("label", "面经标题");
  label.append(field);
  showDialog("修改标题", label, async () => {
    const title = field.value.trim();
    if (!title) {
      field.focus();
      throw new Error("请输入面经标题。");
    }
    const saved = await submitAction("/api/workspace-memory/review/" + encodeURIComponent(entry.id) + "/title", {
      taskID: entry.taskID, title,
    });
    onRenamed(saved.title);
  }, "保存");
  field.select();
}

function renderReviewDetail(panel, entry, { onSaved, onDismissed, onRenamed }) {
  const metadata = [
    entry.interviewDate && "面试日期 " + entry.interviewDate,
    "整理于 " + memoryDate(entry.reviewedAt),
    entry.savedAt && "收录于 " + memoryDate(entry.savedAt),
  ].filter(Boolean);
  panel.append(element("p", metadata.join(" · "), "workspace-meta"));
  if (entry.notes) panel.append(element("p", entry.notes, "memory-notes"));

  const content = element("div", undefined, "memory-review-content");
  renderReviewContent(content, entry.review);
  const actions = element("div", undefined, "workspace-actions memory-review-actions");
  if (content.childElementCount) {
    actions.append(button("查看面经", () => {
      const reader = element("article", undefined, "memory-review-content");
      renderReviewContent(reader, entry.review);
      showDialog(entry.title, reader, undefined, undefined, { fixedSize: true });
    }, "memory-button memory-primary"));
  }
  if (entry.kind === "candidate") {
    actions.append(button("完成并收录", () => openInterviewSave(entry, onSaved), "memory-button memory-primary"));
  }
  actions.append(button("修改标题", () => editReviewTitle(entry, onRenamed), "memory-button"));
  if (entry.kind === "candidate") {
    const groups = entry.review.breakdown?.groups ?? [];
    if (groups.length) actions.append(button("修订问题组", () => {
      const form = element("div", undefined, "resume-editor");
      const group = element("select");
      group.append(...groups.map(({ number }) => new Option("第 " + number + " 组", String(number))));
      const instruction = element("textarea");
      instruction.required = true;
      instruction.maxLength = 1000;
      instruction.rows = 4;
      const groupLabel = element("label", "问题组");
      const instructionLabel = element("label", "修改要求");
      groupLabel.append(group);
      instructionLabel.append(instruction);
      form.append(element("strong", entry.title), groupLabel, instructionLabel);
      showDialog("修订面经草稿", form, async () => {
        const text = instruction.value.trim();
        if (!text) {
          instruction.focus();
          throw new Error("请输入修改要求。");
        }
        await submitAction("/api/tasks/" + encodeURIComponent(entry.taskID) + "/runs", {
          answer: "修改第 " + group.value + " 组：" + text,
          reviewDraftRunID: entry.id,
        });
        await openTask(entry.taskID);
      }, "提交修订");
      instruction.focus();
    }, "memory-button"));
    const supplement = button("继续补充", async () => {
      supplement.disabled = true;
      try {
        await submitAction("/api/tasks/" + encodeURIComponent(entry.taskID) + "/runs", { answer: "补充面经", reviewDraftRunID: entry.id });
        await openTask(entry.taskID);
      } finally {
        supplement.disabled = false;
      }
    }, "memory-button");
    actions.append(supplement);
  }
  actions.append(button("查看原会话", () => openTask(entry.taskID), "memory-button"));
  if (entry.kind === "candidate") {
    const dismiss = button("剔除", async () => {
      dismiss.disabled = true;
      try {
        await api("/api/workspace-memory/review/" + encodeURIComponent(entry.id) + "/dismiss", { taskID: entry.taskID });
        onDismissed();
      } finally {
        dismiss.disabled = false;
      }
    }, "memory-button memory-dismiss");
    dismiss.title = "从整理中的面经列表中剔除";
    dismiss.setAttribute("aria-label", "剔除面经草稿「" + entry.title + "」");
    actions.append(dismiss);
  }
  panel.append(actions, content);
  if (!content.childElementCount) content.append(element("p", "这条记录没有可显示的面经正文。", "workspace-meta"));
}

export async function openWorkspaceMemory(dotID = state.dot, { selectedID, filter = "all", query = "", pushHistory = false } = {}) {
  if (!["zhuma", "review", "resume"].includes(dotID)) dotID = $("workspace-select").value;
  const request = ++workspaceRequest;
  closeTaskStream();
  const generation = state.generation;
  const list = $("workspace-items");
  const detail = $("workspace-detail");
  const filters = $("workspace-filters");
  const search = $("workspace-search");
  const register = $("workspace-register");
  const workspaceHash = "#memory/" + dotID;
  const rememberWorkspace = (push = false) => {
    const method = push ? "pushState" : "replaceState";
    history[method]({ workspaceMemory: { selectedID, filter, query: search.value } }, "", "/" + workspaceHash);
  };
  setPage("memory");
  $("workspace-memory").dataset.sessionDot = dotID;
  $("workspace-select").value = dotID;
  $("workspace-dot-badge").replaceChildren(dotIcon(dotID));
  $("workspace-feedback").textContent = "";
  register.hidden = dotID !== "zhuma";
  register.onclick = () => registerRepository(() => {
    if (current()) return openWorkspaceMemory("zhuma");
  });
  search.value = query;
  rememberWorkspace(pushHistory);
  search.disabled = true;
  search.oninput = null;
  filters.replaceChildren();
  list.replaceChildren(element("p", "正在加载…", "memory-empty"));
  detail.replaceChildren();
  const current = () => request === workspaceRequest &&
    generation === state.generation && location.hash === workspaceHash && !$("workspace-memory").hidden;
  let data;
  try {
    data = await api("/api/workspace-memory/" + dotID);
  } catch {
    if (current()) list.replaceChildren(button("加载失败，点击重试",
      () => openWorkspaceMemory(dotID, { selectedID, filter, query }), "memory-button"));
    return;
  }
  if (!current()) return;

  const entries = workspaceEntries(dotID, data);
  const kinds = dotID === "zhuma" ? ["project", "missing"] :
    dotID === "resume" ? ["resume", "resumePdf"] : ["saved", "candidate"];
  const drafts = new Map();
  if (!kinds.includes(filter)) filter = "all";
  let displayedEntry;
  let filterButtons;

  function renderList() {
    const query = search.value.trim().toLocaleLowerCase();
    const visible = entries.filter((entry) =>
      (filter === "all" || entry.kind === filter) &&
      (!query || [entry.title, entry.preview, entry.path, entry.interviewDate, entry.notes, entry.content,
        entry.review?.quote, entry.review?.feedback, entry.review?.practice, entry.review?.summaryMarkdown,
        ...(entry.review?.segments ?? []).map(({ analysis, quote }) => [analysis, quote].join(" ")),
      ].some((value) => value?.toLocaleLowerCase().includes(query))),
    );
    const selected = visible.find(({ id }) => id === selectedID) ?? visible[0];
    if (selected) selectedID = selected.id;
    rememberWorkspace();
    const rows = visible.map((entry) => {
      const row = button(undefined, () => {
        selectedID = entry.id;
        renderList();
        list.querySelector('[aria-pressed="true"]')?.focus();
      }, "memory-entry");
      row.setAttribute("aria-pressed", String(entry === selected));
      if (entry.kind !== "saved") row.append(memoryBadge(entry.kind));
      row.append(element("strong", entry.title));
      const verification = resumeVerificationLabel(entry);
      if (verification) row.append(element("span", verification, "workspace-meta"));
      if (entry.kind === "saved") {
        const saved = element("time", "收录时间 " + memoryDate(entry.savedAt), "workspace-meta");
        saved.dateTime = entry.savedAt;
        row.append(saved);
        if (entry.interviewDate) {
          const interview = element("time", "面试日期 " + entry.interviewDate, "workspace-meta");
          interview.dateTime = entry.interviewDate;
          row.append(interview);
        }
      } else if (entry.preview) {
        row.append(element("span", entry.preview, "memory-preview"));
      }
      return row;
    });
    list.replaceChildren(...rows);
    if (!rows.length) {
      list.append(element("p", entries.length ? "没有匹配的记忆。" : "这个工作区还没有记忆。", "memory-empty"));
    }
    if (selected && displayedEntry === selected) return;
    displayedEntry = selected;
    detail.replaceChildren();
    if (!selected) {
      detail.append(element("p", entries.length ? "调整搜索或筛选后可查看详情。" : "有记忆条目后，可在这里查看详情。", "memory-empty"));
      return;
    }
    const panel = element("article", undefined, "memory-detail-card");
    const heading = element("h2", selected.title);
    panel.append(memoryBadge(selected.kind), heading);
    if (dotID === "zhuma") {
      renderProjectDetail(panel, selected, drafts, (saved) => {
        if (!current()) return;
        selected.memory = saved;
        selected.kind = saved.summary ? "project" : "missing";
        selected.preview = saved.summary || selected.path;
        renderFilters();
        renderList();
        if (displayedEntry === selected) panel.firstElementChild.replaceWith(memoryBadge(selected.kind));
      });
    } else if (dotID === "resume") {
      if (selected.kind === "resumePdf") {
        panel.append(element("p", "保存时间　" + memoryDate(selected.savedAt), "workspace-meta"));
        if (selected.updatedAt) {
          panel.append(element("p", "更新时间　" + memoryDate(selected.updatedAt), "workspace-meta"));
        }
        const primaryActions = element("div", undefined, "workspace-actions resume-pdf-primary-actions");
        appendResumeContent(panel, selected.content, primaryActions);
        const download = element("a", "下载原始 PDF", "memory-button");
        const archivePath = "/api/workspace-memory/resume-pdfs/" + encodeURIComponent(selected.id);
        download.href = archivePath + "/download";
        download.download = selected.fileName;
        primaryActions.append(download);
        const edit = button("编辑版本", () => {
          const form = element("div", undefined, "resume-editor");
          const title = element("input");
          title.required = true;
          title.maxLength = 160;
          title.value = selected.title;
          const content = element("textarea", undefined, "resume-copy");
          content.required = true;
          content.maxLength = 128 * 1024;
          content.value = selected.content;
          const titleLabel = element("label", "简历版本名称");
          titleLabel.append(title);
          const contentLabel = element("label", "简历正文");
          contentLabel.append(content);
          form.append(titleLabel, contentLabel);
          showDialog("编辑简历版本", form, async () => {
            if (!title.value.trim() || !content.value.trim()) throw new Error("请填写版本名称和正文。");
            const saved = await submitAction(archivePath + "/edit", { title: title.value, content: content.value });
            if (!current()) return;
            Object.assign(selected, saved);
            displayedEntry = undefined;
            renderList();
            $("workspace-feedback").textContent = "已更新「" + saved.title + "」。";
          }, "保存");
          title.focus();
        }, "memory-button");
        const remove = button("删除版本", () => {
          const summary = element("p", "删除「" + selected.title + "」会清理工作区中的文字版和原始 PDF 副本。");
          showDialog("删除简历版本", summary, async () => {
            await api(archivePath + "/delete", {});
            if (!current()) return;
            const idx = entries.indexOf(selected);
            if (idx !== -1) entries.splice(idx, 1);
            renderFilters();
            renderList();
            $("workspace-feedback").textContent = "已删除「" + selected.title + "」。";
          }, "删除");
        }, "memory-button memory-dismiss");
        const actions = element("div", undefined, "workspace-actions");
        actions.append(primaryActions, edit, remove);
        panel.append(actions);
        detail.append(panel);
        return;
      }
      panel.append(element("p", "简历日期　" + resumeDateFor(selected), "workspace-meta"));
      const verification = resumeVerificationLabel(selected);
      if (verification) {
        const notice = element("p", verification + " · 改写内容尚未与原证据重新核对。", "workspace-meta resume-verification");
        panel.append(notice);
      }
      appendResumeText(panel, selected.draft, selected.content);
      panel.append(
        button("编辑条目", () => openResumeSave(selected, selected, async () => {
          if (current()) await openWorkspaceMemory("resume", { selectedID: selected.id, filter, query: search.value });
        }), "memory-button"),
        button("查看生成会话", () => openTask(selected.taskID), "memory-button"),
      );
    } else {
      renderReviewDetail(panel, selected, {
        onSaved() {
          if (current()) return openWorkspaceMemory("review", { selectedID: selected.id });
        },
        onDismissed() {
          if (!current()) return;
          const moveFocus = panel.contains(document.activeElement);
          const idx = entries.indexOf(selected);
          if (idx !== -1) entries.splice(idx, 1);
          renderFilters();
          renderList();
          if (moveFocus) (list.querySelector('[aria-pressed="true"]') ?? search).focus();
          $("workspace-feedback").textContent = "已剔除「" + selected.title + "」。";
        },
        onRenamed(title) {
          if (!current()) return;
          selected.title = title;
          heading.textContent = title;
          renderList();
          $("workspace-feedback").textContent = "标题已修改为「" + title + "」。";
        },
      });
    }
    detail.append(panel);
  }

  function renderFilters() {
    for (const [kind, node] of filterButtons) {
      const count = kind === "all" ? entries.length : entries.filter((entry) => entry.kind === kind).length;
      node.textContent = (workspaceKinds[kind] ?? "全部") + " (" + count + ")";
      node.setAttribute("aria-pressed", String(kind === filter));
    }
  }
  filterButtons = ["all", ...kinds].map((kind) => [kind, button(undefined, () => {
    filter = kind;
    renderFilters();
    renderList();
  }, "memory-button memory-filter")]);
  filters.replaceChildren(...filterButtons.map(([, node]) => node));
  search.disabled = false;
  search.oninput = renderList;
  renderFilters();
  renderList();
}

async function memories(refresh = false) {
  const version = refresh ? memoriesDialogVersion : ++memoriesDialogVersion;
  const list = await api("/api/memories");
  if (version !== memoriesDialogVersion || (refresh && (!$("dialog").open || $("dialog-title").textContent !== "记忆库")))
    return;
  const panel = element("div");
  const content = element("textarea");
  content.placeholder = "输入要保存为候选的内容";
  content.setAttribute("aria-label", "记忆候选");
  const add = button("添加候选", async () => {
    const text = content.value.trim();
    if (!text) {
      content.focus();
      throw new Error("请输入记忆候选内容。");
    }
    add.disabled = true;
    try {
      await api("/api/memories", { content: text, scope: "user" });
      await memories(true);
    } finally {
      add.disabled = false;
    }
  });
  panel.append(content, add);
  for (const item of list) {
    const card = element(
      "div",
      item.content + " · " + item.status,
      "tool-card",
    );
    for (const action of item.status === "candidate"
      ? ["approve", "revoke"]
      : item.status === "active"
        ? ["revoke"]
        : []) {
      const btn = button(action === "approve" ? "确认记忆" : "撤销", async () => {
        btn.disabled = true;
        try {
          await api("/api/memories/" + encodeURIComponent(item.id) + "/" + action, {});
          await memories(true);
        } finally {
          btn.disabled = false;
        }
      });
      card.append(btn);
    }
    panel.append(card);
  }
  showDialog("记忆库", panel);
}

export function bindMemory() {
  $("memories").onclick = () => openWorkspaceMemory(state.dot, { pushHistory: true });
  $("shared-memories").onclick = () => perform(memories);
  $("workspace-select").onchange = (event) => openWorkspaceMemory(event.currentTarget.value, { pushHistory: true });
}
