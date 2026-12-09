import { api } from "../core/api.js";
import { $, dotIcon, element, perform, showDialog } from "../core/dom.js";
import { availableDots, getGroup, state, taskDot } from "../core/state.js";
import { bootstrap } from "./bootstrap.js";
import { start } from "./task.js";

function groupMembers() {
  const group = getGroup();
  return group ? availableDots().filter(({ id }) => group.memberIDs.includes(id)) : [];
}

export function focusComposer() {
  $(getGroup() ? "group-prompt" : "prompt").focus();
}

export function setComposerText(text, append = false) {
  const input = $("prompt");
  const editor = $("group-prompt");
  if (!append) {
    input.value = getGroup() ? "" : text;
    editor.textContent = getGroup() ? text : "";
  } else if (getGroup()) {
    editor.append(document.createTextNode((editor.textContent.trim() ? "\n\n" : "") + text));
  } else {
    input.value += (input.value.trim() ? "\n\n" : "") + text;
  }
  if (!append) return;
  focusComposer();
  if (!getGroup()) input.setSelectionRange(input.value.length, input.value.length);
  else {
    const selection = document.getSelection();
    selection.selectAllChildren(editor);
    selection.collapseToEnd();
  }
}

function editorText(node) {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent;
  if (node.dataset?.member) return " @" + node.dataset.member + " ";
  if (node.nodeName === "BR") return "\n";
  const content = Array.from(node.childNodes, editorText).join("");
  return node.matches?.("div:not(#group-prompt), p") ? "\n" + content : content;
}

function mentionAliases({ name, id }) {
  const visibleName = document.querySelector(`[data-dot="${CSS.escape(id)}"] strong`)?.textContent;
  return [...new Set([name, visibleName, id].filter(Boolean).flatMap((alias) =>
    /dot$/i.test(alias) ? [alias] : [alias, alias + "Dot", alias + " Dot"],
  ))];
}

function splitMentions(text) {
  const aliases = groupMembers().flatMap((member) => mentionAliases(member).map((alias) => ({ alias, id: member.id })));
  aliases.sort((a, b) => b.alias.length - a.alias.length);
  const mentions = new Set();
  let end = 0;
  let body = "";
  for (const { index } of text.matchAll(/[@＠]/g)) {
    if (index < end || (index > 0 && /[\w.+-]/.test(text[index - 1]))) continue;
    const suffix = text.slice(index + 1);
    const match = aliases.find(({ alias }) => suffix.toLowerCase().startsWith(alias.toLowerCase()) &&
      /^(?:[\s，,:：]|$)/.test(suffix.slice(alias.length)));
    if (!match) continue;
    mentions.add(match.id);
    body += text.slice(end, index);
    end = index + 1 + match.alias.length;
  }
  return { mentions: [...mentions], prompt: (body + text.slice(end)).trim().replace(/^[，,:：]+\s*/, "").trim() };
}

function knownResumeFields(text) {
  const personal = /个人项目|自研项目|课程项目/.test(text);
  const internship = /实习项目|实习经历|实习时|实习的时候|实习期间/.test(text);
  const projectName = text.match(/(?:项目名称|项目名)[：:]\s*([^，。；\n]{1,160})/)?.[1] ??
    text.match(/(?:做了|走了|参与了|负责了)(?:一个)?\s*([A-Za-z][A-Za-z0-9_.-]{0,59})\s*项目/)?.[1];
  const contribution = text.match(/((?:主要实现了|主要负责|我实现了|我负责)[^。\n]{1,800})/)?.[1];
  return {
    experienceType: personal === internship ? undefined : internship ? "internship" : "personal",
    projectName: projectName?.trim(),
    contribution,
  };
}

function createResumeFields(seed) {
  const panel = document.createElement("div");
  panel.className = "resume-questionnaire";
  panel.append($("resume-fields").content.cloneNode(true));
  const field = (id) => panel.querySelector("#resume-" + id);
  field("project").value = seed?.projectName ?? "";
  field("experience").value = seed?.experienceType ?? "";
  field("target").value = seed?.target ?? "";
  field("summary").value = seed?.projectSummary ?? "";
  field("period").value = seed?.period ?? "";
  field("stack").value = seed?.techStack?.join(" / ") ?? "";
  field("contribution").value = seed?.contribution ?? "";
  const updateContributionHint = () => {
    field("contribution").placeholder = field("experience").value === "internship"
      ? "你负责的模块、解决的业务问题、交付或验证结果"
      : field("experience").value === "personal"
        ? "你设计或实现的部分、技术取舍、测试或实际使用结果"
        : "你亲自负责的事项、采取的动作和可验证的结果";
  };
  field("experience").onchange = updateContributionHint;
  updateContributionHint();
  for (const id of ["project", "target", "contribution"]) field(id).required = true;

  function read() {
    const projectName = field("project").value.trim();
    const target = field("target").value.trim();
    const contribution = field("contribution").value.trim();
    if (!projectName || !target || !contribution) {
      throw new Error("请填写项目名称、目标岗位和本人贡献。");
    }
    return {
      projectName, target, contribution,
      experienceType: field("experience").value,
      projectSummary: field("summary").value.trim() || undefined,
      period: field("period").value.trim() || undefined,
      techStack: field("stack").value.split(/[/,，、]/).map((item) => item.trim()).filter(Boolean),
    };
  }
  return { panel, field, read };
}

export function openResumeQuestionnaire(seed, submit) {
  const { panel, field, read } = createResumeFields(seed);
  showDialog("补充简历项目资料", panel, () => submit(read()), "生成简历条目");
  (field("project").value ? field("target") : field("project")).focus();
}

export function renderResumeQuestionnaire(seed, userText, submit) {
  const { panel, read } = createResumeFields({ ...knownResumeFields(userText), ...seed });
  const form = document.createElement("form");
  form.setAttribute("aria-label", "简历项目资料");
  const generate = document.createElement("button");
  generate.className = "action";
  generate.type = "submit";
  generate.textContent = "生成简历条目";
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  panel.append(generate, status);
  form.append(panel);
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (generate.disabled) return;
    generate.disabled = true;
    status.textContent = "";
    try {
      await submit(read());
    } catch (error) {
      status.textContent = error.message;
    } finally {
      generate.disabled = false;
    }
  };
  return form;
}

export function bindComposer() {
  const input = $("prompt");
  const editor = $("group-prompt");
  const picker = $("mention-picker");
  const routingFeedback = $("group-routing-feedback");
  const readDraft = () => getGroup() ? editorText(editor).trim() : input.value.trim();
  let active = -1;
  const closePicker = () => { picker.hidden = true; };
  const refreshPicker = () => {
    const members = groupMembers();
    const selection = document.getSelection();
    const node = selection?.anchorNode;
    if (!members.length || !selection?.isCollapsed || node?.nodeType !== Node.TEXT_NODE || !editor.contains(node)) {
      closePicker();
      return;
    }
    const end = selection.anchorOffset;
    const prefix = node.textContent.slice(0, end);
    const start = Math.max(prefix.lastIndexOf("@"), prefix.lastIndexOf("＠"));
    if (start < 0 || (start > 0 && /[\w.+-]/.test(prefix[start - 1]))) {
      closePicker();
      return;
    }
    const query = prefix.slice(start + 1).toLowerCase();
    const matches = members.filter((member) => mentionAliases(member).some((alias) => alias.toLowerCase().startsWith(query)));
    active = -1;
    picker.replaceChildren(...matches.map(({ name, id }) => {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "mention-option";
      option.append(dotIcon(id, "mention-avatar"), element("span", name));
      option.addEventListener("mousedown", (event) => event.preventDefault());
      option.onclick = () => {
        if (!editor.contains(node)) return;
        const chip = element("span", undefined, "composer-mention");
        chip.contentEditable = "false";
        chip.dataset.member = id;
        chip.append(dotIcon(id, "mention-avatar"), element("span", "@" + name));
        const space = document.createTextNode("\u00a0");
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, end);
        range.deleteContents();
        const replacement = document.createDocumentFragment();
        replacement.append(chip, space);
        range.insertNode(replacement);
        editor.focus();
        selection.collapse(space, 1);
        closePicker();
      };
      return option;
    }));
    picker.hidden = !matches.length;
  };
  editor.addEventListener("input", (event) => {
    if (!state.pending) routingFeedback.hidden = true;
    if (!event.isComposing) refreshPicker();
  });
  editor.addEventListener("compositionend", refreshPicker);
  editor.addEventListener("click", refreshPicker);
  $("compose").addEventListener("focusout", (event) => {
    if (event.relatedTarget !== editor && !picker.contains(event.relatedTarget)) closePicker();
  });
  const handleKey = (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (!picker.hidden && event.key === "Escape") {
      event.preventDefault();
      closePicker();
      return;
    }
    if (!picker.hidden && ["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      const options = [...picker.children];
      const direction = event.key === "ArrowDown" ? 1 : -1;
      active = active === -1 ? (direction === 1 ? 0 : options.length - 1) : (active + direction + options.length) % options.length;
      options.forEach((option, index) => option.toggleAttribute("data-active", index === active));
      options[active].scrollIntoView({ block: "nearest" });
      return;
    }
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    if (event.repeat) return;
    if (!picker.hidden) {
      picker.children[Math.max(active, 0)]?.click();
      return;
    }
    if (readDraft()) $("compose").requestSubmit();
  };
  input.addEventListener("keydown", handleKey);
  editor.addEventListener("keydown", handleKey);
  $("compose").onsubmit = (event) => {
    event.preventDefault();
    if (state.pending || $("send").disabled) return;
    perform(async () => {
      const originalPrompt = readDraft();
      if (!originalPrompt) return;
      const group = getGroup();
      const parsed = group ? splitMentions(originalPrompt) : { prompt: originalPrompt, mentions: [] };
      let { prompt } = parsed;
      if (!prompt) return;
      closePicker();
      routingFeedback.hidden = true;
      const generation = state.generation;
      let autoRoute;
      if (group && !parsed.mentions.length && !state.handoff && !state.evidenceFrom && !state.resumeSource) {
        state.pending = true;
        routingFeedback.textContent = "正在选择合适的 Dot…";
        routingFeedback.hidden = false;
        try {
          autoRoute = await api("/api/groups/" + group.id + "/route", { message: prompt, taskID: state.task?.id });
        } finally {
          state.pending = false;
          if (generation === state.generation) routingFeedback.hidden = true;
        }
        if (generation !== state.generation || readDraft() !== originalPrompt) return;
        if (autoRoute.action === "clarify") {
          routingFeedback.replaceChildren(element("span", "你希望哪位 Dot 接手？"), ...groupMembers().map(({ id, name }) => {
            const choice = element("button", name, "prompt-suggestion");
            choice.type = "button";
            choice.onclick = () => {
              setComposerText("@" + id + " " + originalPrompt);
              $("compose").requestSubmit();
            };
            return choice;
          }));
          routingFeedback.hidden = false;
          return;
        }
      }
      const recipient = autoRoute?.ownerId ?? (parsed.mentions.includes(state.dot) ? state.dot : parsed.mentions[0] ?? state.dot);
      const respondents = autoRoute?.respondentIds ?? parsed.mentions;
      const mentionOptions = respondents.length || autoRoute ? {
        mentions: respondents.length ? respondents : undefined,
        mentionRepositoryID: recipient !== "zhuma" && respondents.includes("zhuma") ? $("repo").value || undefined : undefined,
        autoClaim: autoRoute ? true : undefined,
        turnID: autoRoute?.turnID,
      } : undefined;
      const mode = recipient === "zhuma" ? "inspect" :
        ["review", "resume"].includes(recipient) ? recipient : "chat";
      const githubLink = mode === "inspect" && prompt
        .match(/https:\/\/github\.com\/[^\s<>，。！？、）》」】]+/gi)
        ?.map((link) => link.replace(/[),.;]+$/, ""))
        .find((link) => /^https:\/\/github\.com\/[\w-]+\/[\w.-]+(?:\/commit\/[a-f\d]{40})?\/?$/i.test(link));
      const task = state.task && taskDot(state.task) === recipient && autoRoute?.action !== "new_task" ? state.task : null;
      if (task && !githubLink) {
        state.pending = true;
        try {
          const repositoryID = $("repo").value;
          const runOptions = mode === "inspect" && !task.groupID && !task.repositoryID && !task.activeRepositorySource && repositoryID
            ? { repositorySelection: {
              repositoryID,
              ref: $("ref").value.trim() || undefined,
              readScope: $("read-scope").value.trim() || undefined,
            } }
            : mentionOptions;
          await start(task.id, prompt, undefined, runOptions);
          if (state.task?.id === task.id && readDraft() === originalPrompt) setComposerText("");
        } finally {
          state.pending = false;
        }
        return;
      }
      let repositoryID = $("repo").value;
      const create = async (resumeInput) => {
        state.pending = true;
        try {
          if (githubLink) {
            const { repository } = await api("/api/repositories", { path: githubLink });
            if (generation !== state.generation) return;
            repositoryID = repository.id;
            if (prompt === githubLink) prompt = "分析这个 GitHub 仓库在指定提交中的主要内容，给出源码依据。";
          }
          const task = await api("/api/tasks", {
            mode,
            prompt,
            customDotID: mode === "chat" ? recipient : undefined,
            groupID: state.groupID ?? undefined,
            repositoryID: mode === "inspect" ? repositoryID || undefined : undefined,
            resumeInput,
            ref: mode === "inspect" && repositoryID && !githubLink ? $("ref").value.trim() || undefined : undefined,
            handoffFrom: state.handoff || undefined,
            evidenceFrom: state.evidenceFrom || undefined,
            readScope: mode === "inspect" && repositoryID ? $("read-scope").value.trim() || undefined : undefined,
          });
          if (generation === state.generation) setComposerText("");
          await bootstrap();
          if (generation !== state.generation) return;
          if (githubLink) $("repo").value = repositoryID;
          await start(task.id, undefined, undefined, mentionOptions);
        } finally {
          state.pending = false;
        }
      };
      const source = mode === "resume" ? state.resumeSource : undefined;
      if (source) {
        openResumeQuestionnaire(source, (fields) => create({
          ...fields, sourceTaskID: source.sourceTaskID, sourceRunID: source.sourceRunID,
        }));
      } else {
        await create();
      }
    });
  };
}
