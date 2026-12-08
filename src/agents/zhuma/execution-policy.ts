import type { DotExecutionPolicy } from "../definition.js";
import type { Receipt } from "../../types.js";

const lookupTools = new Set(["search_repo", "find_repo_evidence", "list_repo_files", "read_repo_lines"]);

function lookupFound(name: string, result: unknown) {
  if (name === "read_repo_lines") return true;
  const text = (result as { content?: { type: string; text?: string }[] })?.content
    ?.find((part) => part.type === "text")?.text;
  if (!text) return false;
  try {
    const value = JSON.parse(text);
    const matches = name === "search_repo" ? value : name === "list_repo_files" ? value?.files : value?.evidence;
    return Array.isArray(matches) && matches.length > 0;
  } catch {
    return false;
  }
}

export function inspectExecutionPolicy(
  runID: string, brief: boolean, keepHistory: boolean, requiresEvidence: boolean, hasEvidence: () => boolean,
  partialReceipt: (answer: string) => Receipt,
): DotExecutionPolicy {
  let requested = false;
  let summarizing = false;
  let finalText = false;
  let searched = false;
  let misses = 0;

  return {
    history: keepHistory ? { messages: 4, tokens: 1_500 } : { messages: 0, tokens: 0 },
    useMemory: !brief,
    allowPeerConsultation: !brief,
    useLatestQuestion: true,
    carryPreviousGaps: keepHistory,
    fitInputToBudget: true,
    request({ remainingTokens, remainingRequests, plannedInput }) {
      summarizing = finalText || (brief && requested) || (hasEvidence() &&
        (misses >= 2 || remainingTokens <= Math.max(10_000, plannedInput * 2 + 3_072) || remainingRequests <= 2));
      requested = true;
      if (summarizing) return {
        instruction: finalText
          ? "只用本轮已经查到的材料，直接回答原问题，给出结论和证据不足之处。现在用普通文本回答。"
          : "查证已结束。直接根据本轮已读证据回答原问题，并用 record_evidence 提交结论。",
        tool: finalText ? undefined : "record_evidence",
        noTools: finalText,
        resetAnswer: true,
        maxTokens: brief ? 1_024 : 2_048,
      };
      return brief ? { tool: "find_repo_evidence", maxTokens: 1_024 } : {};
    },
    blockTool(name) {
      if (finalText || (summarizing && name !== "record_evidence"))
        return "本轮已进入总结，请用已有证据回答。";
      if (brief && name === "find_repo_evidence") {
        if (searched) return "组件查证限一次搜索。";
        searched = true;
      }
    },
    saveAfterBudget: (name) => name === "record_evidence",
    observeTool(name, result, isError) {
      if (brief || !lookupTools.has(name)) return;
      misses = !isError && lookupFound(name, result) ? 0 : misses + 1;
      if (misses >= 2 && !hasEvidence())
        return "连续两次查找都未取得可引用的源码。请提供相关文件名或更具体的关键词，我会从那里继续查证。";
    },
    finishTurn(answer, remainingRequests) {
      if (summarizing && !finalText && !answer.trim() && hasEvidence() && remainingRequests > 0) {
        finalText = true;
        return "continue";
      }
      return summarizing ? "end" : undefined;
    },
    acceptsText: (usedSpecializedTool) =>
      (requiresEvidence ? hasEvidence() : !usedSpecializedTool) && (!usedSpecializedTool || summarizing),
    failure(reason, answer) {
      if (reason === "MODEL_FAILED") {
        const partial = partialReceipt(answer);
        const retry = "模型暂时无法完成源码查证。你可以重试，或指定要查看的文件和行为。";
        return {
          status: "awaiting_user", reason,
          receipt: { ...partial, conclusion: answer || retry, gaps: [...partial.gaps, ...(answer ? [retry] : [])] },
        };
      }
      const gap = reason === "CONTEXT_LIMIT" ? "已达到上下文容量上限。"
        : reason === "TOOL_BUDGET_EXHAUSTED" ? "已达到本轮工具调用限制。"
        : reason === "BUDGET_EXHAUSTED" ? "已达到本轮模型用量预算。" : undefined;
      if (!gap) return;
      const partial = partialReceipt(answer);
      return {
        status: "awaiting_user", reason,
        receipt: { ...partial, runID, gaps: [...partial.gaps, gap + " 已保留当前进度，可缩小查证范围后继续。"] },
      };
    },
  };
}
