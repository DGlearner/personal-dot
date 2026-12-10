import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { object } from "../../tools/tool.js";

const source = new URL("./skills/", import.meta.url);
const checkout = new URL("../../../../src/agents/resume/skills/", import.meta.url);
const { skills } = loadSkillsFromDir({ dir: fileURLToPath(existsSync(source) ? source : checkout), source: "resume" });
const skill = skills.find(({ name }) => name === "resume-structure");
if (!skill) throw new Error("Pi SDK could not discover resume-structure.");

export const resumeStructureSkill = { id: skill.name, name: "简历信息提取" };
export const resumeStructureInstructions = readFileSync(skill.filePath, "utf8")
  .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();

const field = Type.String({ maxLength: 1000 });
const lines = Type.Array(Type.String({ minLength: 1, maxLength: 3000 }), { maxItems: 40 });
export const structuredResumeBody = object({
  education: Type.Array(object({
    school: field, degree: field, major: field, period: field, awards: lines,
  }), { maxItems: 12 }),
  experience: Type.Array(object({
    company: field, role: field, department: field, period: field, content: lines,
  }), { maxItems: 20 }),
  projects: Type.Array(object({
    name: field, url: field, period: field, overview: field, content: lines,
  }), { maxItems: 20 }),
  skills: lines,
  other: lines,
});

export const structuredResumeJsonFormat = `只返回 JSON 对象：
{"education":[{"school":"","degree":"","major":"","period":"","awards":[]}],"experience":[{"company":"","role":"","department":"","period":"","content":[]}],"projects":[{"name":"","url":"","period":"","overview":"","content":[]}],"skills":[],"other":[]}
每段经历用一个对象。列表内容使用完整文字行，保留原有要点。缺失字段用空字符串或空数组。`;

export function formatStructuredResume(body: Static<typeof structuredResumeBody>) {
  const fieldLine = (label: string, text: string) => text.trim() ? label + "：" + text.trim() : "";
  const joinFields = (...fields: string[]) => fields.filter(Boolean).join("\n");
  const bullets = (items: string[]) => items
    .map((item) => item.replace(/^\s*[•●*-]\s*/, "").trim())
    .filter(Boolean)
    .map((item) => "• " + item)
    .join("\n");
  return [
    { title: "教育经历", text: body.education.map(({ school, degree, major, period, awards }) =>
      joinFields(fieldLine("学校", school), fieldLine("学历", degree), fieldLine("专业", major),
        fieldLine("在校时间", period), fieldLine("荣誉奖项", awards.join("、")))).join("\n\n") },
    { title: "工作与实习经历", text: body.experience.map(({ company, role, department, period, content }) =>
      joinFields(fieldLine("公司", company), fieldLine("岗位", role), fieldLine("部门", department),
        fieldLine("起止时间", period), content.length ? "工作内容\n" + bullets(content) : "")).join("\n\n") },
    { title: "项目经历", text: body.projects.map(({ name, url, period, overview, content }) =>
      joinFields(fieldLine("项目名称", name), fieldLine("项目链接", url), fieldLine("项目时间", period),
        fieldLine("项目简介", overview), content.length ? "项目内容\n" + bullets(content) : "")).join("\n\n") },
    { title: "技能", text: bullets(body.skills) },
    { title: "其他", text: body.other.join("\n") },
  ].filter(({ text }) => text.trim());
}

export function parseResumeContact(text: string) {
  const rows = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const nameMatch = text.match(/(?:姓名|Name)\s*[:：]\s*([^\r\n|｜\t]+?)(?=\s{2,}|\s+(?:电话|手机|邮箱|Email)\s*[:：]|[\r\n|｜\t]|$)/i);
  const labelledName = nameMatch?.[1]?.trim();
  const bareName = !labelledName && /^\p{Script=Han}{2,5}$/u.test(rows[0] ?? "") ? rows[0] : undefined;
  const name = labelledName ?? bareName;
  const phoneMatch = text.match(/(?<!\d)(?:\+86[ -]?)?1[3-9]\d(?:[ -]?\d{4}){2}(?!\d)/);
  const emailMatch = text.match(/[\w.+%-]+@[\w.-]+\.[A-Za-z]{2,}/);
  const spans: Array<[number, number]> = [];
  for (const match of text.matchAll(/(?:姓名|Name|电话|手机|邮箱|Email)\s*[:：]\s*/gi))
    spans.push([match.index, match.index + match[0].length]);
  if (nameMatch?.[1]) {
    const start = nameMatch.index! + nameMatch[0].indexOf(nameMatch[1]);
    spans.push([start, start + nameMatch[1].length]);
  } else if (bareName) {
    const index = text.indexOf(bareName);
    if (index >= 0) spans.push([index, index + bareName.length]);
  }
  if (phoneMatch) spans.push([phoneMatch.index!, phoneMatch.index! + phoneMatch[0].length]);
  if (emailMatch) spans.push([emailMatch.index!, emailMatch.index! + emailMatch[0].length]);
  spans.sort((a, b) => a[0] - b[0]);
  let cursor = 0;
  let extra = "";
  for (const [start, end] of spans) {
    if (start > cursor) extra += text.slice(cursor, start);
    cursor = Math.max(cursor, end);
  }
  extra += text.slice(cursor);
  return {
    name: name ?? "",
    phone: phoneMatch?.[0] ?? "",
    email: emailMatch?.[0] ?? "",
    other: extra.replace(/^[|｜/\\\s]+|[|｜/\\\s]+$/g, "").replace(/\s{2,}/g, " "),
  };
}

export function formatResumeContact(contact: ReturnType<typeof parseResumeContact>) {
  const { name, phone, email, other } = contact;
  return [name && "姓名：" + name, phone && "电话：" + phone, email && "邮箱：" + email, other]
    .filter(Boolean).join("\n");
}
