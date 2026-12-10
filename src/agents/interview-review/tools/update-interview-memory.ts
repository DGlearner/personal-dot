import { Type } from "typebox";
import type { RunContext } from "../../definition.js";
import type { InterviewReview, ReviewMemory } from "../../../types.js";
import { object, string, tool } from "../../../tools/tool.js";
import { appendInterviewReview, groupInterviewSegments } from "../breakdown.js";
import { groupOrdinal, withInterviewReviewFormat } from "../format-review.js";
import { continueSavedReview, groupNumber } from "../memory.js";

const groupReference = /第\s*([一二三四五六七八九十]+|\d+)\s*(?:个\s*)?(?:问题组|组|题)|\bNo\.?\s*(\d+)/gi;
const sectionHeading = /^#{2,3}[ \t]+(?:([一二三四五六七八九十]+|\d+)[、.．]|Q(\d+)[：:])[ \t]*(.+)$/gm;
const removalIntent = /删除|删掉|去掉|移除/;
const appendIntent = /追加|续写|补充/;

export function targetsSavedReviewUpdate(context: RunContext, input: string) {
  const instruction = input.trim().split(/[\r\n]/, 1)[0]!;
  if (!removalIntent.test(instruction) && !appendIntent.test(instruction)) return false;
  return context.store.list<ReviewMemory>("workspace_review").some(({ id, title }) =>
    instruction.includes(id) || instruction.includes(title));
}

function removeGroup(review: InterviewReview, number: number, runID: string): InterviewReview | undefined {
  const segments = review.segments ?? [];
  const groups = review.breakdown?.groups ?? groupInterviewSegments(segments);
  const prefix = review.breakdown?.prefixMarkdown ?? (groups.length ? "" : review.summaryMarkdown ?? "");
  const headings = [...prefix.matchAll(sectionHeading)];
  if (prefix && ((headings.length === 0 && !groups.length) || headings.some((entry, index) => groupNumber(entry[1] ?? entry[2]!) !== index + 1))) return;
  if (groups.length + headings.length <= 1) return;
  const group = groups.find((entry) => entry.number === number);
  if (!group && (number < 1 || number > headings.length)) return;

  const remainingSegments = group
    ? [...segments.slice(0, group.startIndex), ...segments.slice(group.endIndex)] : segments;
  const remainingPrefix = group ? prefix : [prefix.slice(0, headings[0]!.index).trim(), ...headings
    .map((entry, index) => ({
      body: prefix.slice(entry.index + entry[0].length, headings[index + 1]?.index).trimEnd(),
      title: entry[3]!,
      legacyQuestion: entry[2] !== undefined,
      number: index + 1,
    }))
    .filter((entry) => entry.number !== number)
    .map((entry, index) => entry.legacyQuestion
      ? `### ${groupOrdinal(index + 1)}、面试问答\n**Q：${entry.title}**${entry.body}`
      : `### ${groupOrdinal(index + 1)}、${entry.title}${entry.body}`)]
    .filter(Boolean).join("\n\n");
  const remainingGroups = groupInterviewSegments(remainingSegments, headings.length - (group ? 0 : 1));
  return withInterviewReviewFormat({
    ...review,
    segments: remainingSegments,
    feedback: `已生成删除原第 ${number} 组后的草稿，剩余 ${groups.length + headings.length - 1} 组。`,
    summaryMarkdown: remainingPrefix,
    breakdown: { mode: review.breakdown?.mode ?? "partial", groups: remainingGroups,
      revisedFrom: runID, prefixMarkdown: remainingPrefix || undefined },
  });
}

export function savedReviewUpdateCommand(input: string) {
  const deletion = input.trim().match(/^(?:请|帮我)?\s*(?:删除|删掉|移除)(?:已收录的?)?面经\s*[「『]([^」』\r\n]+)[」』]\s*(?:的)?\s*第\s*([一二三四五六七八九十]+|\d+)\s*(?:个\s*)?(?:问题组|组|题)[。！!]*$/);
  if (deletion) {
    const num = groupNumber(deletion[2]!);
    if (Number.isInteger(num) && num >= 1)
      return { target: deletion[1]!, operation: "remove_group" as const, groupNumber: num };
  }
  const append = input.trim().match(/^(?:请|帮我)?\s*(?:给|向)面经\s*[「『]([^」』\r\n]+)[」』]\s*(?:追加|补充)[：:\n]\s*([\s\S]+)$/);
  if (append) return { target: append[1]!, operation: "append" as const, transcript: append[2]! };
}

export function updateInterviewMemoryTool(context: RunContext, userInput: string,
  split: (source: string) => Promise<{ review: InterviewReview }>, onDraft: (review: InterviewReview) => void) {
  let staged = false;
  return tool(
    "update_interview_memory",
    "为已经收录的面经生成修改草稿。按用户指定的完整标题或 memoryID 选择记录。append 使用用户原文 transcript 追加问答；remove_group 删除用户指定的一个问题组并重排编号。草稿展示后由用户确认更新原记录。",
    object({ target: string(160), operation: Type.Union([Type.Literal("append"), Type.Literal("remove_group")]),
      transcript: Type.Optional(string(120_000)), groupNumber: Type.Optional(Type.Integer({ minimum: 1 })) }),
    async ({ target, operation, transcript, groupNumber: requestedGroup }, signal) => {
      const error = (message: string) => ({ staged: false, message });
      signal?.throwIfAborted();
      if (staged) return error("本轮已有一份修改草稿，请先核对。");
      const [instruction = ""] = userInput.trim().split(/\r?\n/, 1);
      if (/^(?:(?:请|先|帮我)\s*)*(?:不要|别|不用|暂不|怎么|如何|是否|有没有)/.test(instruction))
        return error("请明确指定要修改的面经和操作。");
      const selector = target.trim();
      if (!selector) return error("请提供面经的完整标题或记录 ID。");
      const matches = context.store.list<ReviewMemory>("workspace_review").filter(({ id, title }) =>
        (selector === id || selector === title) && (instruction.includes(id) || instruction.includes(title)));
      if (matches.length !== 1) return error("请提供能唯一定位面经的完整标题或记录 ID。");
      const saved = matches[0]!;
      let review: InterviewReview | undefined;
      if (operation === "remove_group") {
        const references = [...instruction.replace(saved.title, "").matchAll(groupReference)]
          .map((match) => groupNumber(match[1] ?? match[2]!));
        if (!removalIntent.test(instruction) || references.length !== 1 || references[0] !== requestedGroup)
          return error("请指明要删除的一个问题组，例如第 2 组。");
        review = removeGroup(saved.review, requestedGroup!, context.run.id);
        if (!review) return error("找不到指定问题组，或该面经只剩最后一组或没有可识别的题组编号。");
      } else {
        const source = transcript?.trim();
        if (!appendIntent.test(instruction) || !source || !userInput.includes(source))
          return error("请在本轮提供要追加的原始问答或转写。");
        const addition = await split(source);
        signal?.throwIfAborted();
        if (!addition.review.breakdown?.groups?.length) return error("没有从追加内容中识别到问答。");
        review = appendInterviewReview(saved.review, addition.review, saved.id);
      }
      const feedback = `「${saved.title}」${review.feedback} 核对草稿后回复「确认」更新原面经。`;
      staged = true;
      onDraft(continueSavedReview({ ...review, feedback, draftID: `saved:${saved.id}`, summaryTitle: saved.title }, saved));
      return { staged: true, memoryID: saved.id, message: feedback };
    },
  );
}

export function updatePreviewConclusion(review: InterviewReview) {
  return review.breakdown?.groups?.length ? review.feedback : [review.feedback, review.summaryMarkdown].filter(Boolean).join("\n\n");
}
