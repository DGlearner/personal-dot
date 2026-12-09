import type { DotExecutionPolicy } from "../definition.js";
import type { Receipt } from "../../types.js";

const lookupTools = new Set(["search_repo", "find_repo_evidence", "list_repo_files", "read_repo_lines"]);
const totalBudget = 24_000;
const locateBudget = 3_000;
const summaryReserve = 5_000;
export const deepLimits = { tokens: 48_000, requests: 12 };
export type InspectBudgetStrategy = "current" | "tokens-only" | "adaptive";

function resultText(result: unknown) {
  return (result as { content?: { type: string; text?: string }[] })?.content
    ?.find((part) => part.type === "text")?.text;
}

function lookupFound(name: string, result: unknown) {
  if (name === "read_repo_lines") return true;
  const text = resultText(result);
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
  options: {
    strategy: InspectBudgetStrategy;
    explicitDeep?: boolean;
    nextChecks: () => string[];
    raiseBudget?: (limits: typeof deepLimits, reason: string) => boolean;
  } = { strategy: "current", nextChecks: () => [] },
): DotExecutionPolicy {
  let requested = false;
  let summarizing = false;
  let finalText = false;
  let searched = false;
  let misses = 0;
  let expanded = false;
  let lastChecks = "";
  let usedDirectoryFallback = false;
  let missingPath = false;
  let usedFinalCheck = false;
  const unreadLeads = new Map<string, number>();
  const seenResults = new Set<string>();

  return {
    history: keepHistory ? { messages: 4, tokens: 1_500 } : { messages: 0, tokens: 0 },
    useMemory: !brief,
    allowPeerConsultation: !brief,
    useLatestQuestion: true,
    carryPreviousGaps: keepHistory,
    fitInputToBudget: true,
    useDirectModelOptions: requiresEvidence && options.strategy === "adaptive",
    preserveToolResults: requiresEvidence ? ["find_repo_evidence", "read_repo_lines"] : undefined,
    contextInputLimit: options.explicitDeep ? 3_600 : undefined,
    request({ remainingTokens, remainingRequests, remainingTools, plannedInput, tokenLimit }) {
      if (!requiresEvidence) return {};
      const adaptive = options.strategy === "adaptive";
      const evidenceAvailable = hasEvidence();
      const reserve = options.explicitDeep ? 9_000 : summaryReserve;
      let evidenceAllowance = remainingTokens - reserve;
      const pressure = evidenceAllowance < plannedInput + 1_024 || remainingRequests <= 2;
      const toolPressure = adaptive && remainingTools <= 2;
      const checks = options.nextChecks();
      const lead = unreadLeads.entries().next().value;
      const fingerprint = checks.join("\n");
      const canContinue = adaptive && !toolPressure && tokenLimit < deepLimits.tokens && checks.length > 0 &&
        fingerprint !== lastChecks && misses < 2 && evidenceAvailable && !finalText;
      const upgraded = canContinue && (pressure || (brief && requested)) &&
        options.raiseBudget?.(deepLimits, "pending_evidence_with_next_source");
      if (upgraded) {
        expanded = true;
        evidenceAllowance += deepLimits.tokens - tokenLimit;
        remainingRequests += 4;
      }
      if (canContinue && (pressure || (brief && requested))) lastChecks = fingerprint;
      summarizing = finalText || toolPressure || (brief && requested && !expanded) || (evidenceAvailable &&
        (misses >= 2 || evidenceAllowance < plannedInput + 1_024 || remainingRequests <= 2));
      if (summarizing && !finalText && options.explicitDeep && lead && !usedFinalCheck && !toolPressure &&
          remainingRequests >= 2 && remainingTokens > plannedInput * 2 + 4_096) {
        usedFinalCheck = true;
        summarizing = false;
        return { phase: "evidence", reason: "read_located_source", tool: "read_repo_lines", reserveToolFor: "record_evidence",
          maxTokens: 768, instruction: "先核对这个尚未读到正文的线索，再总结。按检索结果读取 " + lead[0] + " 第 " + lead[1] + " 行附近。" };
      }
      const firstLookup = !requested;
      requested = true;
      if (summarizing) return {
        instruction: finalText
          ? "只用本轮已经查到的材料，直接回答原问题，给出结论和证据不足之处。现在用普通文本回答。"
          : "查证已结束。直接根据本轮已读证据回答原问题，并用 record_evidence 提交结论。" +
            (adaptive ? "逐项写出用户要验证的环节。未核实的调用关系或分支写进 gaps，保留下一步线索。" +
              (lead ? "如果无法核实，明确说明尚未读到 " + lead[0] + " 附近的实现。" : "") : ""),
        tool: finalText || (adaptive && remainingTools === 0) ? undefined : "record_evidence",
        noTools: finalText || (adaptive && remainingTools === 0),
        reserveToolFor: adaptive ? "record_evidence" : undefined,
        reason: toolPressure ? "tool_limit_reserve" : misses >= 2 ? "leads_exhausted"
          : remainingRequests <= 2 ? "request_limit_reserve" : evidenceAllowance < plannedInput + 1_024 && evidenceAvailable
            ? "token_limit_reserve" : undefined,
        resetAnswer: true,
        maxTokens: brief ? 1_024 : options.explicitDeep ? 2_560 : 2_048,
        phase: "summary",
      };
      // Reserve one short retry after a lookup with no source evidence.
      const directoryFallback = adaptive && !usedDirectoryFallback &&
        (missingPath || (options.explicitDeep && misses > 0 && !evidenceAvailable));
      if (directoryFallback) usedDirectoryFallback = true;
      const lookupAllowance = adaptive && !firstLookup && !evidenceAvailable
        ? locateBudget + (options.explicitDeep ? 5_000 : 2_000) : locateBudget;
      const tokenAllowance = evidenceAvailable ? evidenceAllowance : remainingTokens - (tokenLimit - lookupAllowance);
      return {
        phase: evidenceAvailable ? "evidence" : "locate",
        reserveToolFor: adaptive ? "record_evidence" : undefined,
        instruction: directoryFallback
          ? "上一轮搜索未定位到源码。调用 list_repo_files 时省略 prefix，查看当前允许范围的文件，再按文件名确认入口和下游实现。"
          : options.explicitDeep && evidenceAvailable ? "优先核对业务入口与实际消费该字段的函数，避免反复搜索字段定义。既看到调试返回时，再读正常路径的入口、判断和返回。按已知路径分批读取必要的小段，避免读无关的同名实现。" : undefined,
        tokenAllowance,
        tool: directoryFallback ? "list_repo_files"
          : (brief && !expanded) || (firstLookup && adaptive) ? "find_repo_evidence" : undefined,
        maxTokens: evidenceAvailable && !brief ? 2_048 : 1_024,
      };
    },
    blockTool(name) {
      if (finalText || (summarizing && name !== "record_evidence"))
        return "本轮已进入总结，请用已有证据回答。";
      if (brief && !expanded && name === "find_repo_evidence") {
        if (searched) return "组件查证限一次搜索。";
        searched = true;
      }
    },
    saveAfterBudget: (name) => name === "record_evidence",
    observeTool(name, result, isError) {
      if ((brief && !expanded) || !lookupTools.has(name)) return;
      if (name === "read_repo_lines" && isError && resultText(result)?.includes("FILE_NOT_FOUND"))
        missingPath = true;
      if (options.explicitDeep && !isError) {
        try {
          const data = JSON.parse(resultText(result) ?? "null");
          if (name === "search_repo" && Array.isArray(data)) {
            for (const hit of data.slice(0, 4)) {
              if (typeof hit.path === "string" && typeof hit.line === "number" &&
                  !/(?:^|\/)(?:docs\/|readme\b|[^/]*prompt\.[^/]+$)/i.test(hit.path))
                unreadLeads.set(hit.path, hit.line);
            }
          }
          if (name === "read_repo_lines" && data?.path) unreadLeads.delete(data.path);
          if (name === "find_repo_evidence" && Array.isArray(data?.evidence))
            for (const item of data.evidence) unreadLeads.delete(item.path);
        } catch {
          // A non-JSON tool result supplies no source location.
        }
      }
      const key = JSON.stringify((result as { content?: unknown })?.content);
      const repeated = options.strategy === "adaptive" && seenResults.has(key);
      if (key) seenResults.add(key);
      misses = !isError && !repeated && lookupFound(name, result) ? 0 : misses + 1;
      if (misses >= 2 && !hasEvidence() && !(options.explicitDeep && !usedDirectoryFallback))
        return "连续两次查找都未取得可引用的源码。请提供相关文件名或更具体的关键词，我会从那里继续查证。";
    },
    finishTurn(answer, remainingRequests, remainingTools) {
      if (summarizing && !finalText && remainingRequests > 0 && options.strategy === "adaptive" &&
          remainingTools > 2 && hasEvidence() && misses < 2 && options.nextChecks().length &&
          options.nextChecks().join("\n") !== lastChecks) return "continue";
      if (summarizing && !finalText && !answer.trim() && hasEvidence() && remainingRequests > 0) {
        finalText = true;
        return "continue";
      }
      return summarizing ? "end" : undefined;
    },
    acceptsText: (usedSpecializedTool) => !requiresEvidence && !usedSpecializedTool,
    failure(reason, answer, detail) {
      if (reason === "MODEL_FAILED") {
        const partial = partialReceipt(answer);
        const retry = "模型暂时无法完成源码查证。你可以重试，或指定要查看的文件和行为。";
        return {
          status: "awaiting_user", reason,
          receipt: { ...partial, conclusion: answer || retry, gaps: [...partial.gaps, ...(answer ? [retry] : [])] },
        };
      }
      const gap = reason === "RUN_TIMEOUT" ? "已达到查证运行时限。"
        : reason === "CONTEXT_LIMIT" ? "已达到上下文容量上限。"
        : reason === "TOOL_BUDGET_EXHAUSTED" ? "已达到本轮工具调用限制。"
        : reason === "BUDGET_EXHAUSTED" ? detail === "phase_budget"
          ? "当前查证阶段的剩余额度不足以发起下一次请求。" : "已达到本轮模型用量预算。" : undefined;
      if (!gap) return;
      const partial = partialReceipt(answer);
      return {
        status: "awaiting_user", reason,
        receipt: { ...partial, runID, gaps: [...partial.gaps, gap + " 已保留当前进度，可缩小查证范围后继续。"] },
      };
    },
  };
}
