import { existsSync, readFileSync } from "node:fs";
import { Type } from "typebox";
import { awaitingInput, type DotDefinition, type PreparedDot, type RunOutcome } from "../definition.js";
import type { ChatGroup, ProjectMemory, Receipt, Repository, ResumeDraft, ResumeQuestionnaireSeed } from "../../types.js";
import { object, string, tool } from "../../tools/tool.js";
import { shortenHighlight } from "./revision.js";

const projectEntrySkill = { id: "resume-project-entry", name: "简历项目条目" };
const experienceSkills = {
  personal: { id: "resume-personal-project", name: "个人项目经历" },
  internship: { id: "resume-internship-project", name: "实习项目经历" },
};

function readSkill(id: string) {
  const path = "skills/" + id + "/SKILL.md";
  const source = new URL("./" + path, import.meta.url);
  const checkout = new URL("../../../../src/agents/resume/" + path, import.meta.url);
  return readFileSync(existsSync(source) ? source : checkout, "utf8")
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
    .trim();
}

const sharedInstructions = readSkill(projectEntrySkill.id);
const experienceInstructions = {
  personal: readSkill(experienceSkills.personal.id),
  internship: readSkill(experienceSkills.internship.id),
};

function requestsResumeDraft(message: string, hasMaterial: boolean) {
  const action = "(?:生成|写|写一段|起草|改写|重写|润色|整理|修改|更新)";
  const subject = "(?:简历|项目经历|项目条目|个人项目|实习项目|实习经历|亮点)";
  const explicit = new RegExp(
    "(?:^|[，。！？；,!?;\\n])\\s*(?:可以\\s*)?(?:请\\s*|帮我\\s*|给我\\s*)?" +
    "(?:再|重新|直接)?\\s*" + action + ".{0,18}" + subject +
    "(?!之前|以后|的时候|怎么|应不应该|需要注意)",
  );
  const revision = /^(?:请|帮我|可以)?\s*(?:(?:再|重新)(?:生成|写|来)(?:一|个)?版|(?:把)?(?:第[一二三四\d]+条|这段|这个条目)(?:改|压缩|精简|润色|重写)|(?:再|更)(?:简短|精简|具体)一点)/;
  if (/^(?:先|暂时)?(?:不要|别|不用)(?:再)?(?:写|生成|改|整理|润色)/.test(message)) return false;
  if (/(?:有什么|有何|为什么|怎么|怎样|如何|是否)(?:好处|影响|理解|看待|处理|写(?:得(?:好|更好))?)[？?。\s]*$/.test(message)) return false;
  const contextualDraft = /^(?:好[，,]\s*)?(?:(?:可以|请|帮我|给我)\s*)*(?:把(?:它|这一段|这段|这个项目|上述内容)\s*)?(?:写|整理|改写)成(?:一个|一条|一段)?(?:简历|项目)?条目(?:吧|吗|看看)?[。！!？?\s]*$/;
  return explicit.test(message) || contextualDraft.test(message) ||
    (hasMaterial && (revision.test(message) || shortenHighlight.test(message)));
}

type ResumePreparation = PreparedDot & {
  question: string;
};

function answerNormally(runID: string, question: string, collaborationInstructions: string): ResumePreparation {
  return {
    tools: [],
    question,
    executionMode: "conversation",
    systemInstructions: "结合最近的对话，直接回复用户的最新消息。" + collaborationInstructions,
    shouldEnd: () => false,
    receipt: (answerText) => ({ runID, conclusion: answerText, citations: [], gaps: [] }),
    complete: (receipt) => ({ status: "completed", receipt }),
  };
}

export const resume: DotDefinition = {
  capabilities: {
    description: "根据项目资料和本人贡献起草简历。",
    builtIn: ["贡献引用核对"],
    skills: [experienceSkills.personal, experienceSkills.internship],
  },
  systemPrompt: "你是简历 Dot。普通问候和功能咨询直接回答。用户明确提出撰写简历项目经历，且还没有提供 resumeMaterial 时，调用 request_resume_questionnaire。收到问卷资料时生成项目条目。resumeMaterial 中包含用户确认的贡献和项目资料。",
  prepare({ task, run, store, answer }): ResumePreparation | RunOutcome {
    const group = task.groupID && !task.collaboration
      ? store.get<ChatGroup>("chat_group", task.groupID)
      : undefined;
    const participantSourceInstructions = task.groupID
      ? "\n同伴答复和工具结果只用于交代项目事实。个人职责、贡献引文和量化结果须来自用户本人提供的材料。"
      : "";
    const collaborationInstructions = (group?.memberIDs.includes("resume") && group.memberIDs.includes("zhuma")
      ? "\n本轮提供 ask_dot 时，用户询问某个项目的亮点，优先请筑码用项目名查找和核实。无匹配或有多个候选时，请用户补充仓库位置或确认。可以向同群复盘 Dot 请求预测追问，再请筑码依据上次的 requestID 核实。只使用已证实的行为，个人贡献与指标以用户确认的资料为准。"
      : "") + participantSourceInstructions;
    const userInputs = task.status === "created" || task.collaboration ? [] : store.recentUserInputs(task.id);
    const previous = userInputs.at(-1);
    const message = (answer ?? previous ?? task.prompt).trim();
    const submittedQuestionnaire = !!task.resumeInput && !answer && !!task.receipt?.resumeQuestionnaire;
    const startsWithMaterial = !!task.resumeInput && !answer && task.status === "created";
    const source = task.evidenceHandoff;
    if (!task.resumeInput && source?.repository) {
      const gap = "请填写你在这个项目中亲自完成的部分和目标岗位。";
      return awaitingInput({
        runID: run.id, conclusion: "已核实项目实现。" + gap,
        resumeQuestionnaire: { projectName: source.repository.name },
        evidenceSource: { taskID: source.sourceTaskID, runID: source.sourceRunID },
        citations: source.citations, gaps: source.gaps ?? [],
      }, gap, "USER_REQUIRED");
    }
    if ((!task.resumeInput && task.collaboration) || (!submittedQuestionnaire && !startsWithMaterial &&
        !requestsResumeDraft(message, !!task.resumeInput))) {
      return answerNormally(run.id, message, collaborationInstructions);
    }
    if (!task.resumeInput) {
      let questionnaire: ResumeQuestionnaireSeed | undefined;
      return {
        question: message,
        executionMode: "conversation",
        systemInstructions: collaborationInstructions,
        tools: [tool("request_resume_questionnaire",
          "请用户填写项目资料问卷，并预填当前会话明确给出的字段。自研或课程项目为 personal，实习期间参与为 internship。项目名称保留用户原称，本人贡献保留用户描述的具体动作和结果。缺失或有歧义的字段省略，不猜测岗位、日期或技术栈。",
          object({
            experienceType: Type.Optional(Type.Union([
              Type.Literal("personal"), Type.Literal("internship"),
            ])),
            projectName: Type.Optional(string(160)),
            target: Type.Optional(string(4000)),
            period: Type.Optional(string(80)),
            techStack: Type.Optional(Type.Array(string(100), { maxItems: 24 })),
            projectSummary: Type.Optional(string(3000)),
            contribution: Type.Optional(string(8000)),
          }), async (fields) => {
            const { contribution, ...projectFields } = fields;
            const quote = contribution?.trim();
            const userTexts = [task.prompt, ...userInputs, answer];
            questionnaire = {
              ...projectFields,
              ...(quote && userTexts.some((text) => text?.includes(quote)) ? { contribution: quote } : {}),
            };
            return { requested: true };
          })],
        shouldEnd: () => !!questionnaire,
        receipt: (answerText) => ({
          runID: run.id,
          conclusion: questionnaire ? "请填写项目资料，我会帮你整理成简历条目。" : answerText,
          citations: [],
          gaps: [],
          resumeQuestionnaire: questionnaire,
        }),
        complete: (receipt) => ({
          status: questionnaire ? "awaiting_user" : "completed",
          receipt,
        }),
      };
    }
    const {
      experienceType = "personal", target, period = "", techStack = [],
      projectName, projectSummary, contribution: confirmed,
    } = task.resumeInput;
    const legacyRepository = !projectName && task.repositoryID
      ? store.get<Repository>("repository", task.repositoryID)
      : undefined;
    const legacyProject = legacyRepository
      ? store.get<ProjectMemory>("workspace_project", legacyRepository.id)
      : undefined;
    const project = projectName || legacyRepository?.name || "";
    const shortMatch = message.match(shortenHighlight);
    const shorten = !!shortMatch;
    const highlightIndex = shortMatch ? Math.max("一二三四".indexOf(shortMatch[1]!), "1234".indexOf(shortMatch[1]!)) : -1;
    const previousDraftRow = shorten ? store.db.prepare(
      "SELECT json_extract(data, '$.data.receipt.resume') AS draft FROM timeline " +
      "WHERE task = ? AND json_extract(data, '$.type') = 'run_stopped' " +
      "AND json_extract(data, '$.data.status') = 'completed' " +
      "AND json_type(data, '$.data.receipt.resume') = 'object' ORDER BY seq DESC LIMIT 1",
    ).get(task.id) : undefined;
    const previousDraft = typeof previousDraftRow?.draft === "string"
      ? JSON.parse(previousDraftRow.draft) as ResumeDraft
      : undefined;
    const contributionSources = [confirmed, ...previousDraft?.highlights.map(({ contributionQuote }) => contributionQuote) ?? [],
      shorten || (task.collaboration && task.collaboration.from !== "user") ? undefined : answer]
      .filter((text): text is string => !!text);
    const references = new Map((source?.citations ?? []).map((cite) => [cite.evidenceID, cite]));
    let draft: Extract<ResumeDraft, { period: string }> | undefined;
    const record = tool("record_resume", "提交带贡献原文及可选源码依据的简历项目经历", object({
      overview: string(25),
      highlights: Type.Array(object({
        title: string(40),
        text: string(500),
        contributionQuote: string(600),
        evidenceIDs: Type.Array(string(64), { maxItems: 8 }),
      }), { minItems: 2, maxItems: 4 }),
    }), async (entry) => {
      if (previousDraft) {
        const original = previousDraft.highlights[highlightIndex];
        const revision = entry.highlights[highlightIndex]?.text.trim();
        if (!original || !revision || Array.from(revision).length >= Array.from(original.text.trim()).length)
          throw new Error("HIGHLIGHT_NOT_SHORTER");
        entry = { overview: previousDraft.overview, highlights: previousDraft.highlights.map((highlight, index) =>
          ({ ...highlight, title: "title" in highlight ? highlight.title : `亮点 ${index + 1}`,
            text: index === highlightIndex ? revision : highlight.text })) };
      }
      for (const highlight of entry.highlights) {
        if (!highlight.contributionQuote.trim() ||
            !contributionSources.some((text) => text.includes(highlight.contributionQuote))) throw new Error("QUOTE_NOT_FOUND");
        if (highlight.evidenceIDs.some((id) => !references.has(id))) throw new Error("EVIDENCE_UNKNOWN");
      }
      draft = { ...entry, project, target, period, techStack, experienceType };
      return { saved: true };
    });
    return {
      tools: [record],
      question: submittedQuestionnaire ? "根据刚提交的问卷生成项目简历条目。" : message,
      executionMode: "task",
      systemInstructions: sharedInstructions + "\n\n" + experienceInstructions[experienceType] + collaborationInstructions + (previousDraft
        ? "\n使用 previousResumeDraft 作为修订底稿。只改写用户指定的亮点，保留其余条目及证据。用 record_resume 再提交完整条目。"
        : ""),
      promptContext: {
        ...(previousDraft ? { previousResumeDraft: previousDraft } : {}),
        resumeMaterial: {
          project, projectSummary: projectSummary ?? legacyProject?.summary,
          experienceType, target, period, techStack, contribution: [...new Set(contributionSources)].join("\n"), source,
        },
      },
      shouldEnd: () => !!draft,
      receipt: (answerText) => ({
        runID: run.id,
        conclusion: draft ? [
          draft.project + "　" + (draft.period || "时间待补充"),
          "项目简介：" + draft.overview,
          "技术栈：" + (draft.techStack.join(" / ") || "待补充"),
          draft.highlights.map(({ title, text }) => "- **" + title + "：** " + text).join("\n"),
        ].join("\n\n") : answerText,
        resume: draft,
        citations: [...new Set(draft?.highlights.flatMap(({ evidenceIDs }) => evidenceIDs) ?? [])]
          .map((id) => references.get(id)!),
        evidenceSource: source ? { taskID: source.sourceTaskID, runID: source.sourceRunID } : undefined,
        gaps: source?.gaps ?? [],
      }),
      complete(receipt: Receipt) {
        return draft ? { status: "completed", receipt }
          : awaitingInput(receipt, "请补充你亲自负责的动作、遇到的问题或已验证的结果。", "RESUME_REQUIRED");
      },
    };
  },
};
