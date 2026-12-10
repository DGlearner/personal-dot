import { Type } from "typebox";
import type { Store } from "../../../infra/db.js";
import { object, string, tool } from "../../../tools/tool.js";
import type { ReviewCandidate, ReviewMemory } from "../../../types.js";
import {
  collectNamedReviewDraft,
  confirmedReviewDraft,
  recoverInterviewDraft,
  saveReviewMemory,
} from "../memory.js";
import { requestsReviewSave } from "../save-intent.js";

function recoverProseDraft(store: Store, taskID: string, draftRunID?: string): ReviewCandidate | undefined {
  const replies = store.recentReviewReplies(taskID, -1)
    .filter((reply) => !store.get("workspace_review_dismissed", reply.id));
  for (let i = 0; i < replies.length; i++) {
    const slice = replies.slice(i);
    const recovered = recoverInterviewDraft(taskID, slice.slice(0, 1));
    const candidate = confirmedReviewDraft(taskID, slice) ?? recovered ??
      collectNamedReviewDraft(taskID, slice, "面试复盘");
    if (candidate && (draftRunID === undefined || candidate.id === draftRunID)) {
      return candidate;
    }
  }
}

export function saveInterviewMemoryTool(
  store: Store,
  taskID: string,
  userInput: string,
  onSaved: (saved: ReviewMemory) => void,
) {
  return tool(
    "save_interview_memory",
    "按用户本轮明确的保存指令，将本会话的面经草稿写入工作区记忆。默认保存最近的草稿，可指定 draftRunID 和保存标题。",
    object({ draftRunID: Type.Optional(string(64)), title: Type.Optional(string(160)) }),
    async ({ draftRunID, title }, signal) => {
      signal?.throwIfAborted();
      if (!requestsReviewSave(userInput)) return { saved: false, reason: "需要用户明确要求保存面经。" };
      const requestedTitle = title?.trim().slice(0, 160);

      const drafts = store.currentReviewDrafts(taskID);
      const draft = drafts.find((entry) => draftRunID === undefined || entry.id === draftRunID) ??
        (!drafts.length ? recoverProseDraft(store, taskID, draftRunID) : undefined);
      const existing = draftRunID ? store.get<ReviewMemory>("workspace_review", draftRunID) : undefined;
      if (!draft && existing?.taskID !== taskID)
        return { saved: false, reason: "本会话没有匹配的待收录面经。" };

      const saved = draft ? saveReviewMemory(store, draft, requestedTitle || draft.title) : existing!;
      const pending = store.get<Record<string, unknown> & { id: string }>("review_pending", taskID);
      if (pending && ("reviewSaveTitleFor" in pending || "reviewSaveChoice" in pending)) {
        const { reviewSaveTitleFor: _titleFor, reviewSaveChoice: _choice, ...rest } = pending;
        store.put("review_pending", { ...rest, id: taskID });
      }
      onSaved(saved);
      return { saved: true, memoryID: saved.id, title: saved.title };
    },
  );
}
