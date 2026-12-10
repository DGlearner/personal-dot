import { Type } from "typebox";
import type { RunContext } from "../../definition.js";
import type { Receipt, ReviewMemory } from "../../../types.js";
import { object, string, tool } from "../../../tools/tool.js";
import { findSavedInterviewReviews } from "../lookup-memory.js";
import { reviewContinuationTarget, reviewDraftKey } from "../memory.js";
import { reviewBreakdown } from "../workflow.js";

export function resolveInterviewRequest(context: RunContext, finish: (receipt: Receipt) => void) {
  const { store, run, task } = context;
  const input = (context.answer ?? task.prompt).trim();
  return tool("resolve_interview_request",
    "处理用户明确要求打开已收录面经全文或生成复盘草稿的请求。open_memory 的 target 只填写解析后的标题、简称或记录 ID，无须先查目录。分析指定问题用 read_interview_memory。draft_review 用本轮逐字复制的原始转写，或已有面经草稿的版本 ID 生成草稿。不要把日常咨询、举例、假设或否定句当作生成或打开请求。",
    object({
      action: Type.Union([Type.Literal("open_memory"), Type.Literal("draft_review")]),
      target: Type.Optional(string(160)),
      transcript: Type.Optional(string(16000)),
      draftRunID: Type.Optional(string(64)),
    }),
    async (args, signal) => {
      const receipt: Receipt = { runID: run.id, conclusion: "", citations: [], gaps: [] };
      if (args.action === "open_memory") {
        const entries = store.list<ReviewMemory>("workspace_review");
        const references: NonNullable<Receipt["reviewMemoryReferences"]> = [];
        receipt.conclusion = findSavedInterviewReviews(entries, args.target?.trim() ?? "", true, references, { titleOnly: true })
          ?? "请告诉我想打开的面经标题。";
        if (references.length) receipt.reviewMemoryReferences = references;
      } else {
        const transcript = args.transcript?.trim();
        const currentTranscript = transcript && input.includes(transcript) ? transcript : undefined;
        const drafts = store.currentReviewDrafts(task.id).filter(({ review }) =>
          review.breakdown?.sourceText && !review.breakdown.prefixMarkdown && !reviewContinuationTarget(review));
        const selected = args.draftRunID ? drafts.find(({ id }) => id === args.draftRunID)
          : !currentTranscript && drafts.length === 1 ? drafts[0] : undefined;
        const source = selected?.review.breakdown?.sourceText ?? currentTranscript;
        if (!source) {
          receipt.conclusion = drafts.length > 1
            ? "这轮有多份面经可选，请告诉我想整理哪一份。"
            : "请贴上要复盘的面试转写或问答记录，我会按固定模板整理。";
          receipt.gaps.push(receipt.conclusion);
        } else {
          const { review, gaps } = await reviewBreakdown(context, source, selected
            ? { instruction: input.slice(0, 1200), previousContext: "", nextContext: "", wholeReview: true }
            : undefined);
          context.signal.throwIfAborted();
          receipt.conclusion = review.feedback +
            (review.breakdown.groups.length ? " 核对草稿后可回复「确认」收录。" : "");
          receipt.gaps = gaps;
          receipt.review = { ...review, draftID: selected ? reviewDraftKey(selected) : run.id, summaryTitle: selected?.title };
        }
      }
      signal?.throwIfAborted();
      finish(receipt);
      return { completed: true };
    });
}
