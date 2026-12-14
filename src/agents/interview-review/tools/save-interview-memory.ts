import { Type } from "typebox";
import type { Store } from "../../../infra/db.js";
import { object, string, tool } from "../../../tools/tool.js";
import type { ReviewMemory } from "../../../types.js";
import { lastReviewGroupNumber, namedReviewSave, reviewTitleReply, saveReviewMemory } from "../memory.js";
import { matchReviewSaveTarget, parseReviewSave } from "../save-intent.js";
import { recoverReviewSaveCandidates } from "../save-target.js";

export function saveInterviewMemoryTool(
  store: Store,
  taskID: string,
  userInput: string,
  onSaved: (saved: ReviewMemory) => void,
) {
  return tool(
    "save_interview_memory",
    "按用户本轮明确的保存指令，将本会话的面经草稿写入工作区记忆。多份草稿须先明确目标，可指定 draftRunID 和保存标题。",
    object({ draftRunID: Type.Optional(string(64)), title: Type.Optional(string(160)) }),
    async ({ draftRunID, title }, signal) => {
      signal?.throwIfAborted();
      const intent = parseReviewSave(userInput);
      if (!intent) return { saved: false, reason: "需要用户明确要求保存面经。" };
      const pending = store.get<Record<string, unknown> & { id: string }>("review_pending", taskID);
      const drafts = store.currentReviewDrafts(taskID);
      const prose = !drafts.length || intent.target || pending?.reviewSaveTitleFor
        ? recoverReviewSaveCandidates(store, taskID, store.recentReviewReplies(taskID, -1)) : [];
      const candidates = intent.target ? matchReviewSaveTarget([...drafts, ...prose], intent.target)
        : pending?.reviewSaveTitleFor ? [...drafts, ...prose].filter(({ id }) => id === pending.reviewSaveTitleFor)
          : pending?.reviewSaveChoice ? []
          : drafts.length ? drafts : prose;
      const namedSave = namedReviewSave(userInput);
      const count = namedSave?.count;
      const eligible = count === undefined ? candidates : candidates.filter(({ review }) =>
        (review.breakdown?.groups?.at(-1)?.number ?? lastReviewGroupNumber(review.summaryMarkdown ?? "")) === count);
      const draft = eligible.length === 1 ? eligible[0] : undefined;
      if (!draft || (draftRunID && draftRunID !== draft.id))
        return { saved: false, reason: "请用户指定唯一且有效的草稿标题或版本。" };

      const proposedTitle = title && /(?:顺便)?(?:起|取|拟)个(?:合适)?标题/.test(userInput) ? reviewTitleReply(title) : undefined;
      const legacy = prose.find(({ id }) => id === draft.id);
      const saved = store.transaction(() => {
        const record = saveReviewMemory(store, draft, intent.title ?? namedSave?.title ??
          (proposedTitle || legacy?.suggestedTitle || draft.title),
          { interviewDate: legacy?.interviewDate });
        if (pending && ("reviewSaveTitleFor" in pending || "reviewSaveChoice" in pending)) {
          const { reviewSaveTitleFor: _titleFor, reviewSaveChoice: _choice, ...rest } = pending;
          store.put("review_pending", { ...rest, id: taskID });
        }
        return record;
      });
      onSaved(saved);
      return { saved: true, memoryID: saved.id, title: saved.title };
    },
  );
}
