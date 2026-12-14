import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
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

export function restoreConversation(
  entries: readonly { role: "user" | "assistant"; text: string; timestamp: number }[],
  model: PiModel["model"],
  limit: number,
): Message[] {
  const history: Message[] = [];
  let remaining = limit;
  for (const { role, text, timestamp } of [...entries].reverse()) {
    const message: Message = role === "user"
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
    remaining -= estimateMessageTokens(message);
    if (remaining < 0) {
      if (!history.length && limit > 0) {
        const charBudget = Math.max(80, Math.floor(limit * 2));
        const excerpt = text.length > charBudget ? text.slice(0, charBudget) + "\n[历史消息已截断]" : text;
        const truncated: Message = role === "user"
          ? { role, timestamp, content: excerpt }
          : { ...message, content: [{ type: "text", text: excerpt }] };
        if (estimateMessageTokens(truncated) <= limit) history.push(truncated);
      }
      break;
    }
    history.push(message);
  }
  // Start the restored prefix at a user message after dropping older turns.
  while (history.at(-1)?.role === "assistant") history.pop();
  return history.reverse();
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
