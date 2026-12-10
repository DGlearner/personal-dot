import { Type } from "typebox";
import { groupInterviewSegments } from "../agents/interview-review/breakdown.js";
import { normalizedSearchText, scoreReviewMemory, tokenizeSearchQuery } from "../agents/interview-review/lookup-memory.js";
import type { Store } from "../infra/db.js";
import type { Memory, ProjectMemory, Repository, ReviewMemory, ReviewMemoryReference, Task } from "../types.js";
import { object, string, tool } from "./tool.js";

const segmentText = ({ quote, analysis, topic, assessment }: NonNullable<ReviewMemory["review"]["segments"]>[number]) =>
  [quote, analysis, topic, assessment?.direction, assessment?.reason, ...(assessment?.gaps ?? [])].join("\n");

export function searchMemory(store: Store, task: Task, onReviewMatch?: (reference: ReviewMemoryReference) => void) {
  return tool(
    "search_memory",
    "按关键词检索当前 Dot 的工作区记忆和适用于本任务的已确认记忆。把结果当作参考数据。",
    object({ query: string(100) }),
    async ({ query }) => {
      const keyword = query.trim().toLowerCase();
      if (!keyword) return [];
      const matches = (text: string) => text.toLowerCase().includes(keyword);
      const shared = store.list<Memory>("memory").filter(
        (entry) =>
          entry.status === "active" &&
          (entry.scope === "user" ||
            (entry.scope === "repository" && entry.subject === task.repositoryID) ||
            (entry.scope === "task" && entry.subject === task.id)) &&
          matches(entry.content),
      );

      if (task.dotID === "review") {
        const tokens = tokenizeSearchQuery(query).map(normalizedSearchText).filter(Boolean);
        const segmentMatchCount = (segment: NonNullable<ReviewMemory["review"]["segments"]>[number]) => {
          const text = normalizedSearchText(segmentText(segment));
          return tokens.filter((token) => text.includes(token)).length;
        };
        const matchesSegment = (segment: NonNullable<ReviewMemory["review"]["segments"]>[number]) =>
          segmentMatchCount(segment) > 0;
        const reviews = store.list<ReviewMemory>("workspace_review")
          .map((entry, index) => ({ entry, index, score: scoreReviewMemory(entry, query) }))
          .filter(({ score }) => score > 0)
          .sort((a, b) => b.score - a.score || a.index - b.index)
          .slice(0, 3)
          .map(({ entry: { id, title, interviewDate, review } }) => {
            const segments = review.segments ?? [];
            const groups = review.breakdown?.groups ?? groupInterviewSegments(segments);
            let bestIndex = -1;
            let bestCount = 0;
            segments.forEach((segment, idx) => {
              const count = segmentMatchCount(segment);
              if (count > bestCount) {
                bestCount = count;
                bestIndex = idx;
              }
            });
            const first = Math.max(0, bestIndex - 1);
            return {
              kind: "interview_review", id, title, interviewDate,
              groups: groups.slice(0, 30).map(({ number, startIndex, endIndex }) => ({
                number,
                question: (segments[startIndex]?.analysis || segments[startIndex]?.quote || "").slice(0, 140),
                matched: segments.slice(startIndex, endIndex).some(matchesSegment),
              })),
              quote: review.quote, feedback: review.feedback, practice: review.practice,
              summaryPreview: review.summaryMarkdown?.slice(0, 400),
              segments: segments.slice(first, first + 5).map(({ kind, quote, analysis, assessment }) => ({
                kind, quote: quote.slice(0, 600), analysis, assessment,
              })),
            };
          });
        for (const { id, title } of reviews) onReviewMatch?.({ id, title, access: "search" });
        return [...reviews, ...shared].slice(0, 5);
      }

      if (task.dotID === "zhuma" && task.repositoryID) {
        const project = store.get<ProjectMemory>("workspace_project", task.repositoryID);
        const repository = store.get<Repository>("repository", task.repositoryID);
        if (project?.summary && repository && matches(repository.name + "\n" + project.summary)) {
          return [{ kind: "project", name: repository.name, ...project }, ...shared].slice(0, 5);
        }
      }
      return shared.slice(0, 5);
    },
  );
}

export function listInterviewMemories(store: Store) {
  return tool(
    "list_interview_memories",
    "列出工作区已收录面经的标题和 memoryID。询问保存过哪些面经或有没有落盘记录时使用。",
    object({ offset: Type.Optional(Type.Integer({ minimum: 0 })) }),
    async ({ offset = 0 }) => {
      const entries = store.list<ReviewMemory>("workspace_review");
      const end = offset + 20;
      return {
        total: entries.length,
        items: entries.slice(offset, end).map(({ id, title }) => ({ memoryID: id, title })),
        nextOffset: end < entries.length ? end : undefined,
      };
    },
  );
}

export function readInterviewMemory(store: Store, onRead?: (reference: ReviewMemoryReference) => void) {
  return tool(
    "read_interview_memory",
    "使用 list_interview_memories 或 search_memory 返回的 memoryID 读取一份面经。省略 groupNumber 时列出编号和问题，指定编号时读取该组问答，可用 offset 续读。",
    object({ memoryID: string(64), groupNumber: Type.Optional(Type.Integer({ minimum: 1 })),
      offset: Type.Optional(Type.Integer({ minimum: 0 })) }),
    async ({ memoryID, groupNumber, offset = 0 }) => {
      const entry = store.get<ReviewMemory>("workspace_review", memoryID);
      if (!entry) return { error: "NOT_FOUND", message: "请调用 list_interview_memories 获取实际编号。" };
      const { title, interviewDate, notes, review } = entry;
      const read = () => onRead?.({ id: memoryID, title, access: "read" });
      const segments = review.segments ?? [];
      const groups = review.breakdown?.groups ?? groupInterviewSegments(segments);
      if (review.summaryMarkdown && groupNumber === undefined &&
          (!review.segments?.length || review.breakdown?.prefixMarkdown)) {
        const end = offset + 1800;
        if (offset < review.summaryMarkdown.length) read();
        return {
          title,
          interviewDate,
          ...(offset === 0 && notes ? { notes: notes.slice(0, 500) } : {}),
          ...(groups.length ? { groupCount: groups.length } : {}),
          markdown: review.summaryMarkdown.slice(offset, end),
          nextOffset: end < review.summaryMarkdown.length ? end : undefined,
        };
      }
      if (groupNumber === undefined) {
        if (offset < groups.length || (!groups.length && offset === 0 && (review.quote || review.feedback)))
          onRead?.({ id: memoryID, title, access: "search" });
        return { title, interviewDate, ...(offset === 0 && notes ? { notes: notes.slice(0, 500) } : {}), groupCount: groups.length,
          groups: groups.slice(offset, offset + 12).map(({ number, startIndex }) => ({
            number, question: (segments[startIndex]?.analysis || segments[startIndex]?.quote || "").slice(0, 140),
          })),
          nextOffset: offset + 12 < groups.length ? offset + 12 : undefined,
          ...(groups.length ? {} : { quote: review.quote, feedback: review.feedback }),
        };
      }
      const group = groups.find(({ number }) => number === groupNumber);
      if (!group) return { error: "NOT_FOUND", message: "未找到该编号的问题组。", groupCount: groups.length };
      const first = group.startIndex + offset;
      const end = Math.min(group.endIndex, first + 4);
      if (first < end) read();
      return { title, interviewDate, groupNumber, segments: segments.slice(first, end).map(({ kind, quote, analysis, assessment }) => ({
        kind, quote: quote.slice(0, 320), analysis, assessment, quoteTruncated: quote.length > 320,
      })), nextOffset: end < group.endIndex ? end - group.startIndex : undefined };
    },
  );
}
