import type { Store } from "../../infra/db.js";
import type { InterviewReview, ReviewCandidate, ReviewMemory } from "../../types.js";
import { now } from "../../utils.js";
import { withInterviewReviewFormat } from "./format-review.js";

export const isReviewConfirmation = (text: string) =>
  /^(?:确认|(?:确认)?(?:保存|收录|落盘)(?:这份)?面经|确认(?:保存|收录|落盘)|就按这个标题写)[。！!]*$/.test(text.trim());

function groupNumber(value: string) {
  if (/^\d+$/.test(value)) return Number(value);
  const digits = "零一二三四五六七八九";
  const tens = value.indexOf("十");
  if (tens < 0) return digits.indexOf(value);
  const high = value.slice(0, tens);
  const low = value.slice(tens + 1);
  return (high ? digits.indexOf(high) : 1) * 10 + (low ? digits.indexOf(low) : 0);
}

function numberedSections(markdown: string) {
  const matches = [...markdown.matchAll(/^###\s+([一二三四五六七八九十]+|\d+)[、.．]\s*(.+)$/gm)];
  return matches.map((match, index) => ({
    number: groupNumber(match[1]!), heading: match[2]!.trim(),
    markdown: markdown.slice(match.index, matches[index + 1]?.index).trim(),
  }));
}

export function confirmedReviewDraft(
  taskID: string, replies: Array<{ id: string; reviewedAt: string; conclusion: string }>,
): ReviewCandidate | undefined {
  const latest = replies[0];
  if (!latest) return;
  const proposal = latest.conclusion.match(/^(?:最后确认|确认就用这份)[^\n]*(?:落盘|保存|收录)[^\n]*$/m);
  if (!proposal || !/回[「“"]确认[」”"]/.test(proposal[0])) return;
  const title = proposal[0].match(/标题[^「“"]{0,8}[「“"]([^」”"\n]{1,160})[」”"]/)?.[1]
    ?.replace(/\*\*/g, "").trim();
  if (!title) return;
  const beforeProposal = latest.conclusion.slice(0, proposal.index).split(/^\s*---\s*$/m);
  const sections = numberedSections(beforeProposal.filter((part) => /^### /m.test(part)).join("\n"));
  if (!sections.length) return;
  const first = sections[0]!;
  let prefix: ReturnType<typeof numberedSections> = [];
  if (first.number > 1) {
    const prior = replies[1]?.conclusion.match(/^## 完整落盘稿\s*$([\s\S]*)/m)?.[1];
    if (!prior) return;
    const previous = numberedSections(prior);
    if (!previous.some(({ number, heading }) => number === first.number && heading === first.heading)) return;
    prefix = previous.filter(({ number }) => number < first.number);
  }
  const combined = [...prefix, ...sections];
  if (!combined.every(({ number }, index) => number === index + 1)) return;
  const claimedCount = proposal[0].match(/([一二三四五六七八九十]+|\d+)\s*(?:个问题)?组/)?.[1];
  if (claimedCount && groupNumber(claimedCount) !== combined.length) return;
  const review: InterviewReview = {
    quote: "", feedback: "", practice: "",
    summaryMarkdown: combined.map(({ markdown }) => markdown).join("\n\n"),
  };
  return { id: latest.id, taskID, title, reviewedAt: latest.reviewedAt, review };
}

export function saveReviewMemory(
  store: Store, candidate: ReviewCandidate, title: string,
  metadata: { interviewDate?: string; notes?: string } = {},
) {
  const existing = store.get<ReviewMemory>("workspace_review", candidate.id);
  if (existing) return existing;
  const review = withInterviewReviewFormat(candidate.review);
  const breakdown = review.breakdown && {
    mode: review.breakdown.mode, groups: review.breakdown.groups, revisedFrom: review.breakdown.revisedFrom,
  };
  return store.put<ReviewMemory>("workspace_review", {
    ...candidate, title, ...metadata, savedAt: now(),
    review: {
      quote: "", feedback: review.feedback, practice: review.practice, breakdown,
      summaryMarkdown: review.summaryMarkdown,
      segments: review.segments?.map(({ kind, analysis, assessment }) => ({ kind, quote: "", analysis, assessment })),
    },
  });
}
