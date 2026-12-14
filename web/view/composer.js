import { api } from "../core/api.js";
import { acknowledgeAction, submitAction } from "../core/actions.js";
import { $, button, dotIcon, element, perform, showDialog } from "../core/dom.js";
import { availableDots, getGroup, state, taskDot } from "../core/state.js";
import { bootstrap } from "./bootstrap.js";
import { openTask, start } from "./task.js";

export function openResumePdf() {
  const panel = element("div", undefined, "resume-editor");
  const file = element("input");
  file.type = "file";
  file.accept = ".pdf,application/pdf";
  file.required = true;
  const label = element("label", "选择简历 PDF");
  label.append(file);
  const status = element("p");
  status.setAttribute("role", "status");
  const ocr = element("input");
  ocr.type = "checkbox";
  ocr.style.width = "auto";
  const ocrLabel = element("label");
  ocrLabel.append(ocr, document.createTextNode(" 使用中文 OCR（中文缺失或扫描件）"));
  panel.append(label, ocrLabel, status);
  showDialog("上传简历 PDF", panel, async () => {
    const pdf = file.files[0];
    if (!pdf) return false;
    if (pdf.size > 5 * 1024 * 1024) {
      status.textContent = "请选择 5 MB 以内的 PDF。";
      return false;
    }
    status.textContent = "正在整理简历…";
    try {
      const response = await fetch("/api/resume/pdf" + (ocr.checked ? "?ocr=1" : ""), {
        method: "POST", headers: { "Content-Type": "application/pdf" }, body: pdf,
      });
      let result = null;
      try {
        result = await response.json();
      } catch {
        result = null;
      }
      if (!response.ok || result === null) {
        const errors = {
          PDF_NO_TEXT: "这份 PDF 没有可提取的文字。勾选「使用中文 OCR」后再试。",
          PDF_PAGE_LIMIT: "请选择 10 页以内的 PDF。",
          INVALID_PDF: "请选择有效的 PDF。",
          PDF_BUSY: "当前正在处理其他 PDF，请稍后重试。",
          OCR_BUSY: "当前正在执行 OCR 识别，请稍后重试。",
          OCR_TIMEOUT: "PDF OCR 识别超时，请减少页数或稍后重试。",
        };
        throw new Error(errors[result?.error] ?? "PDF 识别失败，请检查文件后重试。");
      }
      if (!$("dialog").open || !panel.isConnected) return false;
      const preview = element("div", undefined, "resume-editor");
      const sections = result.sections.map(({ title, text }) => {
        const field = element("label", title);
        const editor = element("textarea");
        editor.rows = 3;
        editor.value = text;
        field.append(editor);
        preview.append(field);
        return { title, editor };
      });
      const version = element("input");
      version.maxLength = 160;
      version.value = pdf.name.replace(/\.pdf$/i, "").slice(0, 160);
      const versionLabel = element("label", "简历版本名称");
      versionLabel.append(version);
      const saveStatus = element("p");
      saveStatus.setAttribute("role", "status");
      const save = button("保存版本到工作区记忆", async () => {
        const content = sections.filter(({ editor }) => editor.value.trim())
          .map(({ title, editor }) => title + "：\n" + editor.value.trim()).join("\n\n");
        const title = version.value.trim();
        if (!title || !content) {
          saveStatus.textContent = "请填写版本名称并保留文字内容。";
          return;
        }
        save.disabled = true;
        saveStatus.textContent = "正在保存…";
        try {
          const pdfBase64 = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
            reader.onerror = () => reject(new Error("无法读取原始 PDF。"));
            reader.readAsDataURL(pdf);
          });
          await submitAction("/api/workspace-memory/resume-pdfs", {
            title, fileName: pdf.name, content, pdfBase64,
          });
          saveStatus.textContent = "已保存文字版及原始 PDF。";
        } catch (error) {
          saveStatus.textContent = error.message;
          save.disabled = false;
        }
      });
      const markDirty = () => {
        save.disabled = false;
      };
      version.addEventListener("input", markDirty);
      for (const { editor } of sections) editor.addEventListener("input", markDirty);
      preview.prepend(versionLabel);
      const actions = element("div", undefined, "workspace-actions");
      actions.append(save);
      preview.append(actions, saveStatus);
      if (result.formatting === "unavailable") saveStatus.textContent = "请配置简历 Dot 的模型以启用自动整理。";
      if (result.formatting === "fallback") saveStatus.textContent = "本次整理未完成，请核对文字后保存。";
      showDialog("核对简历识别结果", preview, () => {
        const content = sections.filter(({ title, editor }) => title !== "个人信息" && editor.value.trim())
          .map(({ title, editor }) => title + "：\n" + editor.value.trim()).join("\n\n");
        if (!content || content.length > 15_800)
          throw new Error("请保留要用于预答的内容，并精简到 15,800 字以内。");
        setComposerText("基于下面的简历内容，帮我做面试预答。\n\n" + content);
        requestAnimationFrame(focusComposer);
      }, "带入面试预答");
    } catch (error) {
      status.textContent = error.message;
    }
    return false;
  }, "识别简历");
}

async function whileSending(send) {
  state.pending = true;
  try { return await send(); }
  finally { state.pending = false; }
}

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
  const field = (id) => panel.querySelector(`[data-resume-field="${id}"]`);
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
      experienceType: field("experience").value || undefined,
      projectSummary: field("summary").value.trim() || undefined,
      period: field("period").value.trim() || undefined,
      techStack: field("stack").value.split(/[/,，、]/).map((item) => item.trim()).filter(Boolean),
    };
  }
  return { panel, field, read };
}

function openResumeQuestionnaire(seed, submit, onCancel) {
  const { panel, field, read } = createResumeFields(seed);
  showDialog("补充简历项目资料", panel, () => submit(read()), "生成简历条目", { onCancel });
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
        if (!editor.contains(node) || start > node.length || end > node.length) {
          closePicker();
          return;
        }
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
      let routeKey;
      if (group && !parsed.mentions.length && !state.evidenceFrom && !state.resumeSource) {
        routingFeedback.textContent = "正在选择合适的 Dot…";
        routingFeedback.hidden = false;
        try {
          const routed = await whileSending(() => submitAction(
            "/api/groups/" + encodeURIComponent(group.id) + "/route", { message: prompt, taskID: state.task?.id }, { retain: true },
          ));
          autoRoute = routed.result;
          routeKey = routed.key;
        } finally {
          if (generation === state.generation) routingFeedback.hidden = true;
        }
        if (generation !== state.generation || readDraft() !== originalPrompt) {
          if (routeKey) acknowledgeAction(routeKey);
          return;
        }
        if (autoRoute.action === "clarify") {
          acknowledgeAction(routeKey);
          if (autoRoute.taskChoices?.length) {
            routingFeedback.replaceChildren(element("span", "你想继续哪项任务？"),
              ...autoRoute.taskChoices.map(({ taskID, title }) => button(title, async () => {
                if (generation !== state.generation || readDraft() !== originalPrompt) return;
                if (state.task?.id !== taskID) await whileSending(() => openTask(taskID));
                if (state.task?.id !== taskID) return;
                setComposerText("@" + taskDot(state.task) + " " + originalPrompt);
                routingFeedback.hidden = true;
                focusComposer();
              }, "prompt-suggestion")));
            routingFeedback.hidden = false;
            return;
          }
          if (autoRoute.draftTitles) {
            routingFeedback.replaceChildren(element("span", "多个会话有草稿，请在保存指令中注明完整标题，或进入原会话选择：" + autoRoute.draftTitles.join("、")));
            routingFeedback.hidden = false;
            return;
          }
          routingFeedback.replaceChildren(element("span", "你希望哪位 Dot 接手？"), ...groupMembers().map(({ id, name }) =>
            button(name, () => {
              setComposerText("@" + id + " " + originalPrompt);
              $("compose").requestSubmit();
            }, "prompt-suggestion")));
          routingFeedback.hidden = false;
          return;
        }
      }
      const recipient = autoRoute?.ownerId ?? (parsed.mentions.includes(state.dot) ? state.dot : parsed.mentions[0] ?? state.dot);
      const respondents = autoRoute?.respondentIds ?? parsed.mentions;
      const mentionOptions = {
        mentions: respondents.length ? respondents : undefined,
        mentionRepositoryID: recipient !== "zhuma" && respondents.includes("zhuma") ? $("repo").value || undefined : undefined,
        autoClaim: autoRoute ? true : undefined,
        turnID: autoRoute?.turnID,
      };
      const mode = recipient === "zhuma" ? "inspect" :
        ["review", "resume"].includes(recipient) ? recipient : "chat";
      const githubLink = mode === "inspect" && prompt
        .match(/https:\/\/github\.com\/[^\s<>，。！？、）》」】]+/gi)
        ?.map((link) => link.replace(/[),.;]+$/, ""))
        .find((link) => /^https:\/\/github\.com\/[\w-]+\/[\w.-]+(?:\/commit\/[a-f\d]{40})?\/?$/i.test(link));
      if (autoRoute?.taskID && autoRoute.taskID !== state.task?.id) {
        await whileSending(() => openTask(autoRoute.taskID));
        if (state.task?.id !== autoRoute.taskID) {
          acknowledgeAction(routeKey);
          return;
        }
        setComposerText(originalPrompt);
      }
      const task = state.task && taskDot(state.task) === recipient && autoRoute?.action !== "new_task" ? state.task : null;
      let repositoryID = $("repo").value;
      const ref = $("ref").value.trim() || undefined;
      const readScope = $("read-scope").value.trim() || undefined;
      if (task && !githubLink) {
        const runOptions = mode === "inspect" && !task.groupID && !task.repositoryID && !task.activeRepositorySource && repositoryID
          ? { repositorySelection: { repositoryID, ref, readScope } } : mentionOptions;
        return whileSending(async () => {
          await start(task.id, prompt, undefined, runOptions);
          if (routeKey) acknowledgeAction(routeKey);
          if (state.task?.id === task.id && readDraft() === originalPrompt) setComposerText("");
        });
      }
      const create = (resumeInput) => whileSending(async () => {
        if (githubLink) {
          const { repository } = await submitAction("/api/repositories", { path: githubLink });
          if (generation !== state.generation) {
            if (routeKey) acknowledgeAction(routeKey);
            return;
          }
          await bootstrap();
          repositoryID = repository.id;
          if (prompt === githubLink) prompt = "分析这个 GitHub 仓库在指定提交中的主要内容，给出源码依据。";
        }
        const repositoryOptions = mode === "inspect" && repositoryID ? {
          repositoryID, readScope, ref: githubLink ? undefined : ref,
        } : {};
        const { result: task, key } = await submitAction("/api/tasks", {
          mode, prompt, resumeInput,
          ...repositoryOptions,
          customDotID: mode === "chat" ? recipient : undefined,
          groupID: group?.id,
          evidenceFrom: state.evidenceFrom || undefined,
        }, { retain: true });
        acknowledgeAction(key);
        if (generation !== state.generation) {
          if (routeKey) acknowledgeAction(routeKey);
          return;
        }
        if (!state.tasks.some(({ id }) => id === task.id)) state.tasks.unshift(task);
        await openTask(task.id);
        if (state.task?.id !== task.id) {
          if (routeKey) acknowledgeAction(routeKey);
          return;
        }
        if (githubLink) $("repo").value = repositoryID;
        await start(task.id, undefined, undefined, mentionOptions);
        if (routeKey) acknowledgeAction(routeKey);
      });
      const source = mode === "resume" ? state.resumeSource : undefined;
      if (!source) return create();
      openResumeQuestionnaire(source, async (fields) => {
        state.resumeSource = null;
        $("handoff-note").textContent = "";
        await create({ ...fields, sourceTaskID: source.sourceTaskID, sourceRunID: source.sourceRunID });
      }, () => {
        if (routeKey) acknowledgeAction(routeKey);
        state.resumeSource = null;
        $("handoff-note").textContent = "";
      });
    });
  };
}
