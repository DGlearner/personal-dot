import type { Store } from "../../infra/db.js";
import type { InterviewReview, ReviewCandidate, ReviewMemory } from "../../types.js";
import { now } from "../../utils.js";
import { withInterviewReviewFormat } from "./format-review.js";

export const isReviewConfirmation = (text: string) =>
  /^(?:确认|(?:确认|可以(?:执行)?)?\s*(?:保存|收录|落盘)(?:(?:这份)?面经)?(?:了|吧)?|就按这个标题写)[。！!]*$/.test(text.trim());

export function recoverInterviewDraft(
  taskID: string, replies: Array<{ id: string; reviewedAt: string; conclusion: string }>,
): (ReviewCandidate & { interviewDate?: string }) | undefined {
  for (const reply of replies) {
    const match = reply.conclusion.match(/^# ([^\n]{1,160})\r?$\r?\n([\s\S]*)/m);
    if (!match) continue;
    const title = match[1]!.trim();
    if (!/(?:HR\s*面|面试|面经|一面|二面|三面)/i.test(title)) continue;
    const body = match[2]!.split(/^[ \t]*---[ \t]*$/m, 1)[0]!.trim();
    const headers = [...body.matchAll(/^## Q(\d+)[：: \t]+.+$/gm)];
    if (!headers.length || !headers.every((heading, index) =>
      Number(heading[1]) === index + 1 &&
      /^- 历史回答[：:]/m.test(body.slice(heading.index, headers[index + 1]?.index)))) continue;
    const date = body.match(/^(?:\*\*)?面试时间(?:\*\*)?[：:]\s*(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})/m);
    const interviewDate = date ? [date[1], date[2]!.padStart(2, "0"), date[3]!.padStart(2, "0")].join("-") : undefined;
    return {
      id: reply.id, taskID, title, reviewedAt: reply.reviewedAt, interviewDate,
      review: { quote: "", feedback: "", practice: "", summaryMarkdown: body },
    };
  }
}

export function namedReviewSave(text: string) {
  if (!/(?:帮我|请|把|直接)(?:[^\r\n]{0,50})(?:保存|收录|落盘)/.test(text)) return;
  const match = text.match(/(?:标题|名字|名称)(?:就)?(?:写成|改为|设为|用|为|叫)[：:\s]*[「“"]([^」”"\r\n]{1,160})[」”"]/);
  const title = match?.[1]?.trim();
  if (!title) return;
  const count = text.match(/([一二三四五六七八九十]+|\d+)\s*(?:个问题|个)?组/)?.[1];
  return { title, count: count ? groupNumber(count) : undefined };
}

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
  const matches = [...markdown.matchAll(/^#{2,3}[ \t]+([一二三四五六七八九十]+|\d+)[、.．][ \t]*(.+)$/gm)];
  return matches.map((match, index) => ({
    number: groupNumber(match[1]!), heading: match[2]!.trim(),
    markdown: markdown.slice(match.index, matches[index + 1]?.index).trim(),
  }));
}

export function collectNamedReviewDraft(
  taskID: string, replies: Array<{ id: string; reviewedAt: string; conclusion: string }>, title: string,
  count?: number,
): ReviewCandidate | undefined {
  let sections: ReturnType<typeof numberedSections> = [];
  let latest: typeof replies[number] | undefined;
  for (const reply of replies) {
    const text = reply.conclusion.split(/^\s*---\s*$/m)
      .filter((part) => /^#{2,3} +[一二三四五六七八九十\d]+[、.．]/m.test(part))
      .join("\n");
    const part = numberedSections(text).filter(({ markdown }) => /^\*{0,2}Q(?:[：:（(])/m.test(markdown));
    if (!part.length) {
      if (latest) break;
      continue;
    }
    if (!part.every(({ number }, index) => number === part[0]!.number + index)) break;
    if (!latest) {
      if (count !== undefined && part.at(-1)?.number !== count) return;
      latest = reply;
      sections = part;
    } else {
      const preceding = part.filter(({ number }) => number < sections[0]!.number);
      if (preceding.at(-1)?.number !== sections[0]!.number - 1) break;
      if (/截断/.test(latest.conclusion.split(/^#{2,3} /m, 1)[0] ?? "") &&
          !part.some(({ number }) => number === sections[0]!.number)) {
        preceding.at(-1)!.markdown += "\n\n> 此组原回复末尾截断。";
      }
      sections = [...preceding, ...sections];
    }
    if (sections[0]?.number === 1) {
      const summaryMarkdown = sections.map(({ markdown }) => markdown.replace(/^## /, "### ")).join("\n\n");
      return { id: latest.id, taskID, title, reviewedAt: latest.reviewedAt,
        review: { quote: "", feedback: "", practice: "", summaryMarkdown } };
    }
  }
}

export function lastReviewGroupNumber(markdown: string) {
  return numberedSections(markdown).at(-1)?.number ?? 0;
}

export function reviewDraftKey(candidate: Pick<ReviewCandidate, "taskID" | "review">) {
  return candidate.review.draftID ?? "task:" + candidate.taskID;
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
    prefixMarkdown: review.breakdown.prefixMarkdown,
  };
  return store.put<ReviewMemory>("workspace_review", {
    ...candidate, title, ...metadata, savedAt: now(),
    review: {
      draftID: review.draftID, quote: "", feedback: review.feedback, practice: review.practice, breakdown,
      summaryMarkdown: review.summaryMarkdown,
      segments: review.segments?.map(({ kind, analysis, topic, assessment }) => ({ kind, quote: "", analysis, topic, assessment })),
    },
  });
}
