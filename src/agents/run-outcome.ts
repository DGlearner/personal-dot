import type { Span } from "@opentelemetry/api";
import type { Store } from "../infra/db.js";
import type { RunTracing } from "../infra/langfuse.js";
import type { Receipt, Run, RunUsage, Task, TaskStatus } from "../types.js";
import type { DotDefinition, PreparedDot } from "./definition.js";

function summarizeTitle(prompt: string) {
  const lines = prompt.trim().split(/\r?\n/).filter((line) => line.trim());
  const first = lines[0]?.trim().replace(/^#{1,6}\s+/, "") ?? "";
  const opening = /^(?:你好|您好|嗨|hello\b|hi\b)[，,！!。\s]*/i;
  const topic = first.replace(opening, "").replace(/^(?:请(?:问|你)?\s*|(?=(?:帮|给)我))(?:(?:帮|给)我\s*)?/, "");
  const sentence = topic.split(/[。！？!?；;]/, 1)[0]?.trim();
  const title = sentence || lines[1]?.trim() || (opening.test(first) ? "问候与交流" : first);
  const characters = Array.from(title);
  return characters.length > 28 ? characters.slice(0, 28).join("") + "…" : title;
}

export function saveRunOutcome({
  store, dot, task, run, status, receipt, reason, commit, emitAssistant, usage, budget, toolCalls, searchedReviewMemories,
  verifiedSource, verifiedHandoff, preparedSource, turnID, event, tracing, span,
}: {
  store: Store; dot: DotDefinition; task: Task; run: Run; status: TaskStatus; receipt: Receipt; reason?: string;
  commit?: () => void; emitAssistant?: boolean; usage: RunUsage; budget: { tokens: number; requests: number; tools: number }; toolCalls: number;
  searchedReviewMemories: Map<string, NonNullable<Receipt["reviewMemoryReferences"]>[number]>;
  verifiedSource?: Task; verifiedHandoff?: Task["evidenceHandoff"]; preparedSource?: PreparedDot["repositorySource"];
  turnID?: string; event: (type: string, data: unknown) => void; tracing?: RunTracing; span?: Span;
}) {
  if (searchedReviewMemories.size) {
    const references = new Map(searchedReviewMemories);
    for (const reference of receipt.reviewMemoryReferences ?? []) references.set(reference.id, reference);
    receipt = { ...receipt, reviewMemoryReferences: [...references.values()] };
  }
  if (verifiedSource?.receipt?.citations.length && !receipt.evidenceSource) {
    const seen = new Set(receipt.citations.map(({ evidenceID }) => evidenceID));
    const mergedCitations = [
      ...receipt.citations,
      ...verifiedSource.receipt.citations.filter(({ evidenceID }) => !seen.has(evidenceID)).slice(0, 6),
    ];
    receipt = { ...receipt, citations: mergedCitations,
      evidenceSource: { taskID: verifiedSource.id, runID: verifiedSource.receipt.runID },
      gaps: [...new Set([...receipt.gaps, ...verifiedSource.receipt.gaps])] };
  }
  store.transaction(() => {
    commit?.();
    const savedTask = store.task(task.id);
    if (status === "completed" && dot.enrichCompletedReceipt)
      receipt = dot.enrichCompletedReceipt(store, savedTask, receipt);
    const title = savedTask.title ?? summarizeTitle(savedTask.prompt);
    const repositorySource = receipt.repositorySource ?? preparedSource ?? run.repositorySource;
    store.saveTask({ ...savedTask, title, status, receipt,
      evidenceHandoff: verifiedHandoff ?? savedTask.evidenceHandoff });
    store.put("run", { ...run, status, reason, usage, repositorySource });
    if (emitAssistant && status === "completed" && receipt.conclusion.trim())
      event("assistant", { text: receipt.conclusion });
    event("run_stopped", { status, reason, receipt, usage, turnID,
      budget: { tokens: budget.tokens, requests: budget.requests, tools: budget.tools }, toolCalls });
    store.pruneRunDeltas(task.id, run.id);
  });
  tracing?.finish(span, status, reason, {
    model_requests: usage.requests,
    tool_calls: toolCalls,
    total_tokens: usage.requests === 0 || usage.reportedRequests > 0 ? usage.totalTokens : undefined,
    reported_model_requests: usage.reportedRequests,
    citation_count: receipt.citations.length,
    gap_count: receipt.gaps.length,
  });
}
