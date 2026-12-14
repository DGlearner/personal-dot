import type { Store } from "../../infra/db.js";
import type { ReviewMemory, ReviewMemoryReference } from "../../types.js";
import { withInterviewReviewFormat } from "./format-review.js";

export const normalizedSearchText = (value: string) =>
  value.normalize("NFKC").toLowerCase().replace(/[\s「」“”·\-]/g, "");

export function tokenizeSearchQuery(query: string): string[] {
  const raw = query.normalize("NFKC").toLowerCase()
    .split(/[\s,，、。！？!?:：;；/\\|()（）「」“”"'\[\]·\-]+/)
    .map((token) => token.trim())
    .filter(Boolean);
  return [...new Set(raw)].slice(0, 12);
}

function countOccurrences(haystack: string, needle: string) {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count++;
    index += needle.length;
  }
  return count;
}

export function scoreReviewMemory(entry: ReviewMemory, query: string): number {
  const normalized = normalizedSearchText(query);
  const tokens = tokenizeSearchQuery(query);
  if (!normalized || !tokens.length) return 0;

  const { title, interviewDate, notes, searchTerms, review } = entry;
  const titleText = normalizedSearchText(title);
  const topicText = normalizedSearchText([
    ...(searchTerms ?? []),
    ...((review.segments ?? []).flatMap(({ topic, analysis, assessment }) =>
      [topic, analysis, assessment?.direction, assessment?.reason, ...(assessment?.gaps ?? [])])),
  ].filter(Boolean).join("\n"));
  const bodyText = normalizedSearchText([
    interviewDate,
    notes,
    review.quote,
    review.feedback,
    review.practice,
    review.summaryMarkdown,
    ...((review.segments ?? []).map(({ quote }) => quote)),
  ].filter(Boolean).join("\n"));
  const combined = titleText + "\n" + topicText + "\n" + bodyText;

  const normalizedTokens = tokens.map(normalizedSearchText).filter(Boolean);
  if (!normalizedTokens.length) return 0;
  const matchedTokens = normalizedTokens.filter((token) => combined.includes(token));
  const minMatches = normalizedTokens.length <= 2
    ? normalizedTokens.length
    : Math.ceil(normalizedTokens.length * 0.66);
  if (matchedTokens.length < minMatches) return 0;

  let score = matchedTokens.length * 1000;
  if (titleText === normalized) score += 600;
  else if (titleText.includes(normalized)) score += 500;
  if (matchedTokens.length === normalizedTokens.length) score += 40;

  for (const token of matchedTokens) {
    if (titleText.includes(token)) score += 18;
    if (topicText.includes(token)) score += 10;
    if (bodyText.includes(token)) {
      score += 5 + Math.min(3, Math.max(0, countOccurrences(bodyText, token) - 1));
    }
  }
  return score;
}

export function matchesReviewMemory(entry: ReviewMemory, query: string) {
  return scoreReviewMemory(entry, query) > 0;
}

export function lookupSavedInterviewReviews(store: Store, input: string, references: ReviewMemoryReference[]): string | undefined {
  const text = input.trim()
    .replace(/^(?:(?:你好|您好|嗯|那|对了|顺便|麻烦|再|另外)[，,\s]+)+/, "")
    .replace(/^再(?=(?:查看|打开|检索|搜索|查找|查|找|看看|看))/, "")
    .replace(/[。？！?!]+$/, "");
  const listRequest = text.length <= 120 && (
    /^(?:能|可以)(?:检索|搜索|查找|查|找)到?哪些面经(?:记录)?$/.test(text) ||
    /^(?:(?:请|帮我)\s*)?(?:列出|列一下|看看|查看)(?:工作区(?:记忆)?(?:中|里)?(?:的)?)?(?:(?:所有|全部|已收录|已落盘|已保存|保存过的|落盘过的|的)\s*)*面经(?:记录)?$/.test(text) ||
    /^(?:现在|目前|工作区(?:里|中)?)?(?:还有|有|都有哪些|有哪些|有没有|是否有|是不是(?:还)?没有|还没有)(?:哪些|什么|已经|落盘好的?|落盘了?的?|收录了?的?|保存了?的?|已收录|已落盘|已保存|面试|复盘|\s)*面经(?:记录)?(?:吗)?$/.test(text) ||
    /^(?:现在|目前|工作区(?:记忆)?(?:里|中))?\s*(?:(?:还)?有(?:什么|哪些|没有)|(?:都)?有哪些)\s*(?:已经?|曾经)?\s*(?:落盘|收录|保存)(?:好)?(?:了)?的?(?:记录)?(?:了|吗)?$/.test(text)
  );
  const command = text.match(/^(?:(?:请|帮我)\s*)?(查看|打开|检索|搜索|查找|查|找|看看|看)(?:一下|一份)?\s*(.+)$/);
  if (!listRequest && !command) return;

  const entries = store.list<ReviewMemory>("workspace_review");
  const footer = "[打开复盘记忆](/#memory/review)";
  if (listRequest) {
    if (!entries.length) return "工作区记忆里还没有已收录的面经。";
    references.push(...entries.map(({ id, title }) => ({ id, title, access: "search" as const })));
    return "工作区记忆里有 " + entries.length + " 份已收录面经。\n\n" +
      entries.map(({ title }) => "- " + title).join("\n") + "\n\n" + footer;
  }

  const [, action, target] = command!;
  const opens = /^(查看|打开|看看|看)$/.test(action!);
  const searchVerb = /^(?:检索|搜索|查找|查|找)$/.test(action!);
  const alias = opens ? target!.match(/^([^，,。！？!?：:\r\n]{1,48}?)(?:的)?(?:那一?份|这一?份)$/)?.[1]?.trim() : undefined;
  const quoted = target!.match(/^[「“《"]([^」”》"]+)[」”》"](?:的?面经)?$/)?.[1];
  const key = (alias ?? quoted ?? target!.replace(/^(?:已收录|已落盘|已保存)的?/, "")
    .replace(/(?:的)?(?:面经(?:记录)?|复盘(?:记录)?)$/, "")).trim();
  const exact = entries.filter(({ title }) => normalizedSearchText(title) === normalizedSearchText(quoted ?? target!));
  const relaxedSearch = searchVerb &&
    target!.length <= 48 &&
    !/[\r\n]/.test(target!) &&
    !/(?:怎么|为什么|是什么|原理|区别|如何)/.test(target!) &&
    !!key &&
    entries.some((entry) => scoreReviewMemory(entry, key) > 0);
  if (!exact.length && !alias && !/(?:面经|复盘)(?:记录)?$/.test(target!) && !relaxedSearch) return;
  if (!key) return;
  return findSavedInterviewReviews(entries, key, opens, references, {
    exact: exact.length ? exact : undefined, titleOnly: !!alias, fallbackOnMiss: !!alias,
  });
}

export function findSavedInterviewReviews(entries: ReviewMemory[], key: string, opens: boolean,
  references: ReviewMemoryReference[], options: {
    exact?: ReviewMemory[]; titleOnly?: boolean; fallbackOnMiss?: boolean;
  } = {}): string | undefined {
  const footer = "[打开复盘记忆](/#memory/review)";
  const keyword = normalizedSearchText(key);
  if (!keyword) return;
  const exact = options.exact ?? entries.filter(({ id, title }) => id === key || normalizedSearchText(title) === keyword);
  const titleMatches = entries
    .map((entry, index) => {
      const name = normalizedSearchText(entry.title);
      const hit = name.includes(keyword) || (!!options.titleOnly && name.length >= 4 && keyword.includes(name));
      return { entry, index, hit, score: hit ? scoreReviewMemory(entry, key) : 0 };
    })
    .filter(({ hit }) => hit)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ entry }) => entry);
  const scoredMatches = entries
    .map((entry, index) => ({ entry, index, score: scoreReviewMemory(entry, key) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ entry }) => entry);
  const matches = exact.length ? exact : opens && titleMatches.length ? titleMatches : scoredMatches;
  if (options.fallbackOnMiss && !matches.length) return;
  if (!matches.length) return "已收录的面经中没有找到「" + key + "」。\n\n" + footer;
  if (opens && matches.length === 1) {
    const entry = matches[0]!;
    const review = withInterviewReviewFormat(entry.review);
    const content = review.summaryMarkdown || [review.feedback, review.practice].filter(Boolean).join("\n\n");
    if (content) {
      references.push({ id: entry.id, title: entry.title, access: "read" });
      return "## " + entry.title + "\n\n" + content + "\n\n" + footer;
    }
  }
  references.push(...matches.map(({ id, title }) => ({ id, title, access: "search" as const })));
  return "找到 " + matches.length + " 份已收录面经。\n\n" +
    matches.map(({ title }) => "- " + title).join("\n") +
    (opens && matches.length > 1 ? "\n\n请告诉我想打开哪一份。" : "") + "\n\n" + footer;
}
