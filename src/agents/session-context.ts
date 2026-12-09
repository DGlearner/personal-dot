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
  return Math.max(512, Math.floor(Math.min(contextWindow * 0.72, contextWindow - 4096, 20_000)));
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
    if (remaining < 0) break;
    history.push(message);
  }
  // Start the restored prefix at a user message after dropping older turns.
  while (history.at(-1)?.role === "assistant") history.pop();
  return history.reverse();
}

export function compactContext(messages: AgentMessage[], limit: number, preserveToolResults: readonly string[] = []) {
  const before = estimateContext(messages);
  if (before <= limit) return { messages, before, after: before };
  const retained = [...messages];
  let after = before;
  const resultIndices = messages.flatMap((message, index) =>
    message.role === "toolResult" ? [index] : []);
  const preserved = resultIndices.filter((index) => {
    const message = messages[index]!;
    return message.role === "toolResult" && preserveToolResults.includes(message.toolName);
  });
  const background = resultIndices.filter((index) => !preserved.includes(index));
  const groups = preserved.length
    ? [background, preserved.slice(0, -1), preserved.slice(-1)]
    : [resultIndices.slice(0, -1), resultIndices.slice(-1)];
  for (const indices of groups) {
    for (const excerpt of [2400, 600, 0]) {
      for (const index of indices) {
        const message = messages[index]!;
        if (message.role !== "toolResult") continue;
        const content = message.content.map((part) => {
          if (part.type !== "text" || part.text.length <= excerpt) return part;
          const half = Math.floor(excerpt / 2);
          const kept = preserved.includes(index) ? shortenEvidence(part.text, half) : undefined;
          const text = kept ?? (half
            ? part.text.slice(0, half) + "\n[中间工具输出已压缩]\n" + part.text.slice(-half)
            : "[工具输出已压缩，需要时重新查证]");
          return { ...part, text };
        });
        retained[index] = { ...message, content };
        after = estimateContext(retained);
        if (after <= limit) return { messages: retained, before, after };
      }
    }
  }
  return { messages: retained, before, after };
}

function shortenEvidence(text: string, maxChars: number) {
  try {
    const value = JSON.parse(text);
    const entries: { evidenceID: string; text: string }[] = Array.isArray(value?.evidence) ? value.evidence : [value];
    if (!entries.length || !entries.every((entry) => typeof entry?.evidenceID === "string" && typeof entry.text === "string"))
      return;
    const perEntry = Math.floor(maxChars / entries.length);
    const shortened = entries.map((entry) => ({
      ...entry,
      text: entry.text.length > perEntry ? entry.text.slice(0, perEntry) + "\n[片段已缩短]" : entry.text,
    }));
    return JSON.stringify(Array.isArray(value.evidence) ? { ...value, evidence: shortened } : shortened[0]);
  } catch {
    return;
  }
}
