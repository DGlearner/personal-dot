import { api } from "../core/api.js";
import { $, perform, showDialog } from "../core/dom.js";
import { state } from "../core/state.js";
import { bootstrap } from "./bootstrap.js";
import { start } from "./task.js";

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
  $("prompt").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229)
      return;
    event.preventDefault();
    if (!event.repeat && $("prompt").value.trim()) $("compose").requestSubmit();
  });
  $("compose").onsubmit = (event) => {
    event.preventDefault();
    if (state.pending || $("send").disabled) return;
    perform(async () => {
      const mode = state.dot === "zhuma" ? "inspect" :
        ["review", "resume"].includes(state.dot) ? state.dot : "chat";
      let prompt = $("prompt").value.trim();
      if (!prompt) return;
      const githubLink = mode === "inspect" && prompt
        .match(/https:\/\/github\.com\/[^\s<>，。！？、）》」】]+/gi)
        ?.map((link) => link.replace(/[),.;]+$/, ""))
        .find((link) => /^https:\/\/github\.com\/[\w-]+\/[\w.-]+(?:\/commit\/[a-f\d]{40})?\/?$/i.test(link));
      const task = state.task;
      const generation = state.generation;
      if (task && !githubLink) {
        state.pending = true;
        try {
          await start(task.id, prompt);
          if (state.task?.id === task.id && $("prompt").value.trim() === prompt)
            $("prompt").value = "";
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
            customDotID: mode === "chat" ? state.dot : undefined,
            groupID: state.groupID ?? undefined,
            repositoryID: mode === "inspect" ? repositoryID || undefined : undefined,
            resumeInput,
            ref: mode === "inspect" && !githubLink ? $("ref").value.trim() || undefined : undefined,
            handoffFrom: state.handoff || undefined,
            evidenceFrom: state.evidenceFrom || undefined,
            readScope: mode === "inspect" ? $("read-scope").value.trim() || undefined : undefined,
          });
          if (generation === state.generation) $("prompt").value = "";
          await bootstrap();
          if (generation !== state.generation) return;
          if (githubLink) $("repo").value = repositoryID;
          await start(task.id);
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
