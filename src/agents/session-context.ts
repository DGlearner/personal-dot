import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { ConversationEntry, Store } from "../infra/db.js";
import type { PiModel } from "../infra/model.js";
import { digest } from "../utils.js";

export type SessionContext = {
  id: string;
  notes: string;
  destination: string;
};

export function contextDestination(provider?: PiModel) {
  const model = provider?.model;
  return {
    label: model ? model.id + " · " + model.baseUrl : "本地演示",
    key: digest(model ? [model.id, model.api, model.baseUrl] : ["fixture"]),
  };
}

export function estimateContext(messages: AgentMessage[]) {
  return messages
    .filter((message) => message.role === "system" || message.role === "user" ||
      message.role === "assistant" || message.role === "toolResult")
    .reduce((tokens, message) => tokens + estimateMessageTokens(message), 0);
}

export function contextBudget(contextWindow: number) {
  const reserve = Math.min(4096, Math.ceil(contextWindow / 2));
  return Math.max(0, Math.floor(Math.min(contextWindow * 0.72, contextWindow - reserve, 20_000)));
}

export type HistoryScope = "session" | "reference" | "isolated";

export function restoreTaskHistory(store: Store, options: {
  taskID: string; runID: string; model: PiModel["model"]; scope?: HistoryScope;
}) {
  const { taskID, runID, model, scope = "session" } = options;
  const previous = scope === "session" ? store.previousHistoryWindow(taskID) : undefined;
  return restoreSessionHistory(store.conversationHistoryNewestFirst(taskID, runID), model, scope, previous);
}

/** One policy for every Dot. A reference resolves a follow-up alongside new evidence. */
export function restoreSessionHistory(
  newestFirst: Iterable<ConversationEntry>,
  model: PiModel["model"],
  scope: HistoryScope = "session",
  previous?: { limit: number; excerptThrough: number },
) {
  const share = Math.floor(contextBudget(model.contextWindow) / 2);
  const limit = scope === "isolated" ? 0 : scope === "reference" ? Math.min(share, 1_500) : share;
  const boundary = scope === "session" ? (previous?.limit === limit ? previous.excerptThrough : 0) : undefined;
  const { messages, truncated, omittedEarlier, excerptedReplies, excerptThrough } = readHistory(newestFirst, model, limit, boundary);
  return { messages, stats: { scope, limit, messages: messages.length, estimatedTokens: estimateContext(messages),
    truncated: truncated || excerptedReplies > 0, omittedEarlier, excerptedReplies, excerptThrough } };
}

/** Chronological array adapter for callers that already have the complete history. */
export function restoreConversation(
  entries: readonly ConversationEntry[],
  model: PiModel["model"],
  limit: number,
): Message[] {
  function* newestFirst() {
    for (let i = entries.length - 1; i >= 0; i--) yield entries[i]!;
  }
  return readHistory(newestFirst(), model, limit).messages;
}

function readHistory(newestFirst: Iterable<ConversationEntry>, model: PiModel["model"], limit: number,
  excerptThrough?: number) {
  const history: Message[] = [];
  const excerpts = new Set<number>();
  const candidates: { index: number; entry: ConversationEntry }[] = [];
  const result = (messages: Message[], truncated: boolean, omittedEarlier = false) => ({
    messages, truncated, omittedEarlier, excerptedReplies: excerpts.size, excerptThrough: excerpts.size ? excerptThrough : undefined,
  });
  if (limit <= 0) return result([], false);
  const build = ({ role, text, timestamp }: ConversationEntry): Message => role === "user"
      ? { role, timestamp, content: text }
      : {
          role, timestamp, api: model.api, provider: model.provider, model: model.id,
          content: [{ type: "text", text }],
          stopReason: "stop",
          usage: {
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        };
  let remaining = limit;
  const preview = (index: number, entry: ConversationEntry) => {
    const text = entry.text.slice(0, 140) + "\n[历史回答中段已截断]\n" + entry.text.slice(-140);
    const shorter = build({ ...entry, text });
    return { index, shorter, saving: estimateMessageTokens(history[index]!) - estimateMessageTokens(shorter) };
  };
  const apply = ({ index, shorter, saving }: ReturnType<typeof preview>) => {
    remaining += saving;
    history[index] = shorter;
    excerpts.add(index);
  };
  let truncated = false;
  let latest: ConversationEntry | undefined;
  let question: ConversationEntry | undefined;
  for (const entry of newestFirst) {
    latest ??= entry;
    if (entry.role === "user") question ??= entry;
    // An oversized latest answer needs its own question for the fallback below.
    if (truncated) break;
    const message = build(entry);
    const index = history.push(message) - 1;
    remaining -= estimateMessageTokens(message);
    // Reuse the previous cut while the tail grows. Move it only under pressure
    // and only across older long answers, never the latest exchange or user text.
    if (excerptThrough !== undefined && question && entry.role === "assistant" &&
        entry.sequence !== undefined && entry.text.length > 1_024) {
      if (entry.sequence <= excerptThrough) apply(preview(index, entry));
      else if (remaining < limit / 2) candidates.push({ index, entry });
    }
    if (remaining < 0 && candidates.length) {
      // Avoid disturbing the retained prefix when even all possible savings
      // cannot make room for an older message (e.g. a large transcript).
      const previews = candidates.map(candidate => preview(candidate.index, candidate.entry));
      if (previews.reduce((sum, item) => sum + item.saving, 0) >= -remaining) {
        excerptThrough = candidates[0]!.entry.sequence;
        for (const item of previews) apply(item);
      }
      candidates.length = 0;
    }
    if (remaining < 0) {
      history.pop();
      excerpts.delete(index);
      truncated = true;
      if (question || history.length) break;
      continue;
    }
  }
  // Start the restored prefix at a user message after dropping older turns.
  while (history.at(-1)?.role === "assistant") {
    history.pop();
    excerpts.delete(history.length);
  }
  if (history.length || !question) return result(history.reverse(), truncated, truncated && history.length > 0);

  // A long final answer can otherwise evict its own question and leave no context.
  const fit = (entry: ConversationEntry, budget: number) => {
    const full = build(entry);
    if (estimateMessageTokens(full) <= budget) return full;
    for (let n = Math.min(entry.text.length >> 1, Math.floor(budget * 2)); n >= 4; n = Math.floor(n * 0.7)) {
      const text = entry.text.slice(0, n) + "\n[历史消息中段已截断]\n" + entry.text.slice(-n);
      const clipped = build({ ...entry, text });
      if (estimateMessageTokens(clipped) <= budget) return clipped;
    }
  };
  const answer = latest?.role === "assistant" ? latest : undefined;
  const user = fit(question, answer ? Math.floor(limit / 2) : limit) ?? fit(question, limit);
  if (!user) return result([], truncated);
  const reply = answer && fit(answer, limit - estimateMessageTokens(user));
  return result(reply ? [user, reply] : [user], truncated);
}

/** Project the unmodified Pi transcript once. Stage guidance is ephemeral, never a history boundary. */
export function prepareRequestContext(messages: Message[], options: {
  inputLimit: number;
  inputMultiplier: number;
  instruction?: string;
  preserveToolResults?: readonly string[];
}) {
  const instruction: Message | undefined = options.instruction
    ? { role: "user", timestamp: Date.now(), content: options.instruction } : undefined;
  const overhead = instruction ? estimateMessageTokens(instruction) : 0;
  const limit = Math.floor(options.inputLimit / Math.max(1, options.inputMultiplier));
  const projected = compactContext(messages, Math.max(0, limit - overhead), options.preserveToolResults);
  const history = projected.messages as Message[];
  return {
    messages: instruction ? [...history, instruction] : history,
    before: projected.before + overhead,
    after: projected.after + overhead,
    limit,
    droppedHistory: messages.length - history.length,
    protectedErrors: history.filter(m => m.role === "toolResult" && m.isError).length,
  };
}

export function compactContext(messages: AgentMessage[], limit: number, preserveToolResults: readonly string[] = []) {
  const before = estimateContext(messages);
  if (before <= limit) return { messages, before, after: before };
  // Evict complete historical exchanges before editing active evidence. The
  // runtime passes the transcript without any synthetic stage instructions.
  let after = before;
  let boundary = 0;
  const lastUserIndex = messages.findLastIndex(m => m.role === "user");
  for (let i = 0; i < lastUserIndex; i++) {
    const message = messages[i]!;
    if (message.role !== "system") after -= estimateContext([message]);
    if (messages[i + 1]?.role === "user") {
      boundary = i + 1;
      if (after <= limit) break;
    }
  }
  const original = messages.filter((m, i) => m.role === "system" || i >= boundary);
  if (after <= limit) return { messages: original, before, after };
  const retained = [...original];
  // A successful call to the same tool may concern a different argument. Keep
  // current-run failures verbatim until Pi ends the run, including validation errors.
  const resultIndices = original.flatMap((message, index) =>
    message.role === "toolResult" && !message.isError ? [index] : []);
  const preserved = resultIndices.filter((index) => {
    const message = original[index]!;
    return message.role === "toolResult" && preserveToolResults.includes(message.toolName);
  });
  const background = resultIndices.filter((index) => !preserved.includes(index));
  const groups = preserved.length
    ? [background, preserved.slice(0, -1), preserved.slice(-1)]
    : [resultIndices.slice(0, -1), resultIndices.slice(-1)];
  for (const indices of groups) {
    for (const excerpt of [2400, 600, 0]) {
      for (const index of indices) {
        const message = retained[index]!;
        if (message.role !== "toolResult") continue;
        const source = original[index]!;
        if (source.role !== "toolResult") continue;
        const content = source.content.map((part) => {
          if (part.type !== "text" || part.text.length <= excerpt) return part;
          const text = shortenOutput(part.text, excerpt, preserved.includes(index));
          return text.length < part.text.length ? { ...part, text } : part;
        });
        const next = { ...message, content };
        const saving = estimateMessageTokens(message) - estimateMessageTokens(next);
        if (saving <= 0) continue;
        retained[index] = next;
        after -= saving;
        if (after <= limit) return { messages: retained, before, after };
      }
    }
  }
  return { messages: retained, before, after };
}

function shortenOutput(text: string, excerpt: number, evidence: boolean) {
  if (!excerpt) return "[工具输出已压缩，需要时重新查证]";
  const shortened = evidence && shortenEvidence(text, excerpt);
  if (shortened) return shortened;
  if (/^\s*[\[{]/.test(text)) {
    // A generic preview is explicitly incomplete. Never emit a broken JSON object.
    return JSON.stringify({ truncated: true, preview: text.slice(0, Math.floor(excerpt * 0.8)) });
  }
  const half = Math.floor(excerpt / 2);
  return text.slice(0, half) + "\n[中间工具输出已压缩]\n" + text.slice(-half);
}

function shortenEvidence(text: string, maxChars: number) {
  try {
    const value = JSON.parse(text);
    const entries: { evidenceID: string; text: string }[] = Array.isArray(value?.evidence) ? value.evidence : [value];
    if (!entries.length || !entries.every((entry) => typeof entry?.evidenceID === "string" && typeof entry.text === "string"))
      return;
    const shortened = entries.map(entry => {
      const available = Math.floor(maxChars / entries.length) - JSON.stringify({ ...entry, text: "", truncated: true }).length;
      if (entry.text.length <= available) return entry;
      const half = Math.max(0, Math.floor((available - 20) / 2));
      return { ...entry, truncated: true, text: half
        ? entry.text.slice(0, half) + "\n[中间省略，可按行重读]\n" + entry.text.slice(-half)
        : "[可按行重读]" };
    });
    return JSON.stringify(Array.isArray(value.evidence) ? { ...value, evidence: shortened } : shortened[0]);
  } catch {
    return;
  }
}
