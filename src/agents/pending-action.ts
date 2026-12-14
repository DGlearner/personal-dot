import type { Store } from "../infra/db.js";
import type { Task } from "../types.js";
import { bareConfirmation } from "./interview-review/save-intent.js";

type ReviewPending = {
  reviewSaveChoice?: { candidateIDs: string[] };
  reviewRevisionChoice?: { candidateIDs: string[] };
  reviewSaveTitleFor?: string;
};

// Both toolbar actions are explicit decisions about one specific version.
// Keep other pending work (e.g. a request for a new transcript) intact.
export function finishDraftAction(store: Store, taskID: string, runID: string) {
  const state = store.get<ReviewPending>("review_pending", taskID);
  if (!state) return;
  const next = { ...state };
  if (state.reviewSaveTitleFor === runID) delete next.reviewSaveTitleFor;
  if (state.reviewSaveChoice?.candidateIDs.includes(runID)) delete next.reviewSaveChoice;
  store.put("review_pending", { ...next, id: taskID });
}

// Read the existing domain state. A route match never authorizes a write.
export function matchPendingAction(store: Store, task: Task, input: string): boolean {
  if (task.collaboration || task.customDotID || task.dotID !== "review" ||
      !["awaiting_user", "completed"].includes(task.status)) return false;
  const text = input.trim();
  if (!text || text.startsWith("@")) return false;
  const state = store.get<ReviewPending>("review_pending", task.id) ?? (task.receipt as ReviewPending | undefined);
  if (!state) return false;
  const saveIDs = state.reviewSaveChoice?.candidateIDs ?? [];
  const revisionIDs = state.reviewRevisionChoice?.candidateIDs ?? [];
  if (state.reviewSaveTitleFor && (bareConfirmation(text) || /^(?:标题|名字|名称)(?:叫|为|用|是|[：:])/.test(text))) return true;
  if ((state.reviewSaveTitleFor || saveIDs.length) && /^取消(?:保存|落盘|收录)[。！!]*$/.test(text)) return true;
  if (revisionIDs.length && /^取消(?:修改|修订)[。！!]*$/.test(text)) return true;
  if (!saveIDs.length && !revisionIDs.length) return false;
  const position = text.match(/^(?:第)?([1-9]\d*)(?:份|个)?$/);
  // Never renumber a stale option to point at a different draft.
  const ids = position ? [saveIDs[Number(position[1]) - 1]] : [...saveIDs, ...revisionIDs];
  if (position && !ids[0]) return false;
  return store.currentReviewDrafts(task.id).some(draft =>
    ids.includes(draft.id) && (!!position || draft.id === text || draft.title === text));
}
