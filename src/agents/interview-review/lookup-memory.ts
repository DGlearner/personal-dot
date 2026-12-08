import type { Store } from "../../infra/db.js";
import type { ReviewMemory } from "../../types.js";
import { withInterviewReviewFormat } from "./format-review.js";

const normalized = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[\s「」“”·\-]/g, "");

export function matchesReviewMemory(entry: ReviewMemory, query: string) {
  const keyword = normalized(query);
  if (!keyword) return false;
  const { title, interviewDate, notes, review } = entry;
  return [title, interviewDate, notes, review.quote, review.feedback, review.practice, review.summaryMarkdown,
    ...((review.segments ?? []).flatMap(({ quote, analysis, topic, assessment }) =>
      [quote, analysis, topic, assessment?.direction, assessment?.reason, ...(assessment?.gaps ?? [])])),
  ].some((value) => value && normalized(value).includes(keyword));
}

export function lookupSavedInterviewReviews(store: Store, input: string): string | undefined {
  const text = input.trim().replace(/[。？！?!]+$/, "");
  const listRequest = /^(?:(?:请|帮我)\s*)?(?:列出|列一下|看看|查看)(?:工作区(?:记忆)?(?:中|里)?(?:的)?)?(?:(?:所有|全部|已收录|已落盘|已保存|保存过的|落盘过的|的)\s*)*面经(?:记录)?$/.test(text) ||
    /^(?:现在|目前|工作区(?:里|中)?)?(?:还有|有|都有哪些|有哪些|有没有|是否有|是不是(?:还)?没有|还没有)(?:哪些|什么|已经?|落盘好的?|落盘了?的?|收录了?的?|保存了?的?|已收录|已落盘|已保存|面试|复盘|\s)*面经(?:记录)?(?:吗)?$/.test(text) ||
    /^(?:现在|目前|工作区(?:记忆)?(?:里|中))?\s*(?:(?:还)?有(?:什么|哪些|没有)|(?:都)?有哪些)\s*(?:已经?|曾经)?\s*(?:落盘|收录|保存)(?:好)?(?:了)?的?(?:记录)?(?:了|吗)?$/.test(text);
  const command = text.match(/^(?:(?:请|帮我)\s*)?(查看|打开|检索|搜索|查找|查|找|看)(?:一下|一份)?\s*(.+)$/);
  if (!listRequest && !command) return;

  const entries = store.list<ReviewMemory>("workspace_review");
  const footer = "[打开复盘记忆](/#memory/review)";
  if (listRequest) {
    if (!entries.length) return "工作区记忆里还没有已收录的面经。";
    return "工作区记忆里有 " + entries.length + " 份已收录面经。\n\n" +
      entries.map(({ title }) => "- " + title).join("\n") + "\n\n" + footer;
  }

  const [, action, target] = command!;
  const quoted = target!.match(/^[「“《"]([^」”》"]+)[」”》"](?:的?面经)?$/)?.[1];
  const key = (quoted ?? target!.replace(/^(?:已收录|已落盘|已保存)的?/, "")
    .replace(/(?:的)?(?:面经(?:记录)?|复盘(?:记录)?)$/, "")).trim();
  const exact = entries.filter(({ title }) => normalized(title) === normalized(quoted ?? target!));
  if (!exact.length && !/(?:面经|复盘)(?:记录)?$/.test(target!)) return;
  if (!key) return;
  const titleMatches = entries.filter(({ title }) => normalized(title).includes(normalized(key)));
  const matches = exact.length ? exact : titleMatches.length ? titleMatches : entries.filter((entry) => matchesReviewMemory(entry, key));
  if (!matches.length) return "已收录的面经中没有找到「" + key + "」。\n\n" + footer;
  if (/^(查看|打开|看)$/.test(action!) && matches.length === 1) {
    const entry = matches[0]!;
    const review = withInterviewReviewFormat(entry.review);
    const content = review.summaryMarkdown || [review.feedback, review.practice].filter(Boolean).join("\n\n");
    if (content) return "## " + entry.title + "\n\n" + content + "\n\n" + footer;
  }
  return "找到 " + matches.length + " 份已收录面经。\n\n" +
    matches.map(({ title }) => "- " + title).join("\n") + "\n\n" + footer;
}
