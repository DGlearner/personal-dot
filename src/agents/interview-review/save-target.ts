import type { Store } from "../../infra/db.js";
import type { ReviewCandidate } from "../../types.js";
import { collectNamedReviewDraft, confirmedReviewDraft, recoverInterviewDraft, suggestedReviewTitle } from "./memory.js";

type ReviewReply = ReturnType<Store["recentReviewReplies"]>[number];
type SaveCandidate = ReviewCandidate & { interviewDate?: string; suggestedTitle?: string; canConfirm?: boolean };

export function recoverReviewSaveCandidates(store: Store, taskID: string, replies: ReviewReply[]): SaveCandidate[] {
  const candidates: SaveCandidate[] = [];
  for (const [index, reply] of replies.entries()) {
    if (!isDraftReply(store, reply)) continue;
    const suggestedTitle = suggestedReviewTitle(reply.conclusion);
    const previous = replies[index + 1];
    const proposal = confirmedReviewDraft(taskID, previous && isDraftReply(store, previous) ? [reply, previous] : [reply]);
    const legacy = recoverInterviewDraft(taskID, [reply]);
    const reconstructed = proposal ?? legacy ??
      collectNamedReviewDraft(taskID, [reply], suggestedTitle ??
        reply.conclusion.match(/^# ([^\r\n]{1,160})$/m)?.[1]?.trim() ?? "面试复盘");
    if (reconstructed?.id === reply.id) candidates.push({ ...reconstructed, suggestedTitle, canConfirm: !!(proposal || legacy) });
  }
  return candidates;
}

function isDraftReply(store: Store, reply: ReviewReply) {
  return !reply.structured && !reply.lookup && !reply.savedReviewID &&
    !/\[打开复盘记忆\]\(\/#memory\/review/.test(reply.conclusion) &&
    !store.get("workspace_review", reply.id) && !store.get("workspace_review_dismissed", reply.id);
}
