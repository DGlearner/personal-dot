import { existsSync, readFileSync } from "node:fs";
import { Type } from "typebox";
import { awaitingInput, type DotDefinition } from "../definition.js";
import type { ProjectMemory, Receipt, Repository, ResumeDraft, ResumeQuestionnaireSeed } from "../../types.js";
import { object, string, tool } from "../../tools/tool.js";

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

export const resume: DotDefinition = {
  capabilities: {
    description: "根据项目资料和本人贡献起草简历。",
    builtIn: ["贡献引用核对"],
    skills: [experienceSkills.personal, experienceSkills.internship],
  },
  systemPrompt: "你是简历 Dot。普通问候和功能咨询直接回答。用户明确提出撰写简历项目经历，且还没有提供 resumeMaterial 时，调用 request_resume_questionnaire。收到问卷资料时生成项目条目。resumeMaterial 中包含用户确认的贡献和项目资料。",
  prepare({ task, run, store, answer }) {
    if (!task.resumeInput) {
      let questionnaire: ResumeQuestionnaireSeed | undefined;
      return {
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
            questionnaire = fields;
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
    const contribution = [confirmed, answer].filter(Boolean).join("\n");
    const source = task.evidenceHandoff;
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
      for (const highlight of entry.highlights) {
        if (!highlight.contributionQuote.trim() ||
            !contribution.includes(highlight.contributionQuote)) throw new Error("QUOTE_NOT_FOUND");
        if (highlight.evidenceIDs.some((id) => !references.has(id))) throw new Error("EVIDENCE_UNKNOWN");
      }
      draft = { ...entry, project, target, period, techStack, experienceType };
      return { saved: true };
    });
    return {
      tools: [record],
      systemInstructions: sharedInstructions + "\n\n" + experienceInstructions[experienceType],
      promptContext: {
        resumeMaterial: {
          project, projectSummary: projectSummary ?? legacyProject?.summary,
          experienceType, target, period, techStack, contribution, source,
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
        gaps: [],
      }),
      complete(receipt: Receipt) {
        return draft ? { status: "completed", receipt }
          : awaitingInput(receipt, "请补充你亲自负责的动作、遇到的问题或已验证的结果。", "RESUME_REQUIRED");
      },
    };
  },
};
