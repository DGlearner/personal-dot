import type { DotExecutionPolicy } from "../definition.js";
import type { TaskPlan } from "../task-plan.js";
import { budgetProfiles } from "../budget.js";
import type { Receipt } from "../../types.js";

const lookupTools = new Set(["search_repo", "find_repo_evidence", "list_repo_files", "read_repo_lines"]);
const locateBudget = 3_000;
const summaryReserve = 5_000;
export const deepLimits = budgetProfiles.research.expandableTo!;
export type InspectBudgetStrategy = "current" | "tokens-only" | "adaptive";
export type InspectStage = "init" | "locate" | "evidence" | "final_check" | "summarize" | "final_text" | "done";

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
    plan?: TaskPlan;
    raiseBudget?: (limits: typeof deepLimits, reason: string) => boolean;
    expansionLimit?: typeof deepLimits;
  } = { strategy: "current", nextChecks: () => [] },
): DotExecutionPolicy {
  const ceiling = options.expansionLimit ?? deepLimits;
  const fsm = {
    stage: "init" as InspectStage,
    misses: 0,
    searchedBrief: false,
    expanded: false,
    budgetExpandable: !options.explicitDeep,
    lastChecks: "",
    usedDirectoryFallback: false,
    missingPath: false,
    usedFinalCheck: false,
    requestedCoverageSummary: false,
    unreadLeads: new Map<string, number>(),
    seenResults: new Set<string>(),
  };

  function maybePromoteBudget(
    remainingTokens: number, remainingRequests: number, remainingTools: number, plannedInput: number, tokenLimit: number,
  ) {
    const adaptive = options.strategy === "adaptive";
    const evidenceAvailable = hasEvidence();
    const reserve = options.explicitDeep ? 9_000 : summaryReserve;
    let evidenceAllowance = remainingTokens - reserve;
    const pressure = evidenceAllowance < plannedInput + 1_024 || remainingRequests <= 2;
    const toolPressure = adaptive && remainingTools <= 2;
    const checks = options.nextChecks();
    const fingerprint = checks.join("\n");
    const canContinue = adaptive && !toolPressure && tokenLimit < ceiling.tokens && checks.length > 0 &&
      fingerprint !== fsm.lastChecks && fsm.misses < 2 && evidenceAvailable && fsm.stage !== "final_text";
    const attemptedUpgrade = canContinue && (pressure || (brief && fsm.stage !== "init"));
    const upgraded = attemptedUpgrade && options.raiseBudget?.(ceiling, "pending_evidence_with_next_source");
    if (upgraded) {
      fsm.expanded = true;
      evidenceAllowance += ceiling.tokens - tokenLimit;
      remainingRequests += Math.max(0, ceiling.requests - budgetProfiles.research.base.requests);
    }
    if (attemptedUpgrade) {
      fsm.lastChecks = fingerprint;
      if (!upgraded) fsm.budgetExpandable = false;
    }
    fsm.budgetExpandable = !upgraded && tokenLimit < ceiling.tokens && !(attemptedUpgrade && !upgraded);
    return { adaptive, evidenceAvailable, evidenceAllowance, remainingRequests, toolPressure };
  }

  function transitionStage(state: {
    adaptive: boolean; evidenceAvailable: boolean; evidenceAllowance: number;
    remainingTokens: number; remainingRequests: number; toolPressure: boolean; plannedInput: number;
  }) {
    const lead = fsm.unreadLeads.entries().next().value;
    if (fsm.stage === "final_text") return { stage: "final_text" as const, lead };
    const shouldSummarize = state.toolPressure || (brief && fsm.stage !== "init" && !fsm.expanded) ||
      (state.evidenceAvailable && (fsm.misses >= 2 || state.evidenceAllowance < state.plannedInput + 1_024 || state.remainingRequests <= 2));
    if (shouldSummarize && options.explicitDeep && lead && !fsm.usedFinalCheck && !state.toolPressure &&
        state.remainingRequests >= 2 && state.remainingTokens > state.plannedInput * 2 + 4_096) {
      fsm.usedFinalCheck = true;
      fsm.stage = "final_check";
      return { stage: "final_check" as const, lead };
    }
    if (shouldSummarize || fsm.requestedCoverageSummary) {
      fsm.stage = "summarize";
      const reason = state.toolPressure ? "tool_limit_reserve" : fsm.misses >= 2 ? "leads_exhausted"
        : state.remainingRequests <= 2 ? "request_limit_reserve"
          : state.evidenceAllowance < state.plannedInput + 1_024 && state.evidenceAvailable ? "token_limit_reserve" : undefined;
      return { stage: "summarize" as const, lead, reason };
    }
    fsm.stage = state.evidenceAvailable ? "evidence" : "locate";
    return { stage: fsm.stage, lead };
  }

  function planForStage(
    transition: ReturnType<typeof transitionStage>,
    firstLookup: boolean,
    state: {
      adaptive: boolean; evidenceAvailable: boolean; evidenceAllowance: number;
      remainingTokens: number; remainingTools: number; tokenLimit: number;
    },
  ) {
    const { stage, lead } = transition;
    const pending = options.plan?.unfinished.filter(step => step.status !== "blocked")
      .map(step => step.id + ". " + step.objective) ?? [];
    const coverageInstruction = pending.length
      ? "\n仍需查证的目标：\n" + pending.join("\n") + "\n逐项核对。先前有据的主张已保存，可只提交新增主张。"
      : "";
    if (stage === "final_check" && lead) {
      return {
        phase: "evidence" as const, reason: "read_located_source", tool: "read_repo_lines",
        reserveToolFor: "record_evidence", maxTokens: 768,
        instruction: "先核对这个尚未读到正文的线索，再总结。按检索结果读取 " + lead[0] + " 第 " + lead[1] + " 行附近。",
      };
    }
    if (stage === "final_text" || stage === "summarize") {
      const finalText = stage === "final_text";
      return {
        instruction: finalText
          ? "只用本轮已经查到的材料，直接回答原问题，给出结论和证据不足之处。现在用普通文本回答。"
          : "查证已结束。直接根据本轮已读证据回答原问题，并用 record_evidence 提交结论。" +
            (state.adaptive ? "逐项写出用户要验证的环节。未核实的调用关系或分支写进 gaps，保留下一步线索。" +
              (lead ? "如果无法核实，明确说明尚未读到 " + lead[0] + " 附近的实现。" : "") : "") + coverageInstruction,
        tool: finalText || (state.adaptive && state.remainingTools === 0) ? undefined : "record_evidence",
        noTools: finalText || (state.adaptive && state.remainingTools === 0),
        reserveToolFor: state.adaptive ? "record_evidence" : undefined,
        reason: transition.reason,
        resetAnswer: true,
        maxTokens: brief ? 1_024 : options.explicitDeep ? 2_560 : 2_048,
        phase: "summary" as const,
      };
    }
    const directoryFallback = state.adaptive && !fsm.usedDirectoryFallback &&
      (fsm.missingPath || (options.explicitDeep && fsm.misses > 0 && !state.evidenceAvailable));
    if (directoryFallback) fsm.usedDirectoryFallback = true;
    const lookupAllowance = state.adaptive && !firstLookup && !state.evidenceAvailable
      ? locateBudget + (options.explicitDeep ? 5_000 : 2_000) : locateBudget;
    const tokenAllowance = state.evidenceAvailable ? state.evidenceAllowance
      : options.strategy === "tokens-only" ? state.remainingTokens
        : state.remainingTokens - (state.tokenLimit - lookupAllowance);
    return {
      phase: stage === "evidence" ? "evidence" as const : "locate" as const,
      reserveToolFor: state.adaptive ? "record_evidence" : undefined,
      instruction: (directoryFallback
        ? "上一轮搜索未定位到源码。调用 list_repo_files 时省略 prefix，查看当前允许范围的文件，再按文件名确认入口和下游实现。"
        : options.explicitDeep && state.evidenceAvailable ? "优先核对业务入口与实际消费该字段的函数，避免反复搜索字段定义。既看到调试返回时，再读正常路径的入口、判断和返回。按已知路径分批读取必要的小段，避免读无关的同名实现。" : "") + coverageInstruction || undefined,
      tokenAllowance,
      tool: directoryFallback ? "list_repo_files"
        : (brief && !fsm.expanded) || (firstLookup && state.adaptive) ? "find_repo_evidence" : undefined,
      maxTokens: state.evidenceAvailable && !brief ? 2_048 : 1_024,
    };
  }

  return {
    historyScope: !keepHistory ? "isolated" : requiresEvidence ? "reference" : "session",
    useMemory: !brief,
    allowPeerConsultation: !brief,
    useLatestQuestion: true,
    carryPreviousGaps: keepHistory,
    calibrateInput: true,
    useDirectModelOptions: requiresEvidence && options.strategy === "adaptive",
    preserveToolResults: requiresEvidence ? ["find_repo_evidence", "read_repo_lines"] : undefined,
    request({ remainingTokens, remainingRequests, remainingTools, plannedInput, tokenLimit }) {
      if (!requiresEvidence) return {};
      const firstLookup = fsm.stage === "init";
      const promoted = maybePromoteBudget(remainingTokens, remainingRequests, remainingTools, plannedInput, tokenLimit);
      const transition = transitionStage({ ...promoted, remainingTokens, plannedInput });
      return planForStage(transition, firstLookup, { ...promoted, remainingTokens, remainingTools, tokenLimit });
    },
    blockTool(name) {
      if (fsm.stage === "final_text" || (fsm.stage === "summarize" && name !== "record_evidence"))
        return "本轮已进入总结，请用已有证据回答。";
      if (brief && !fsm.expanded && name === "find_repo_evidence") {
        if (fsm.searchedBrief) return "组件查证限一次搜索。";
        fsm.searchedBrief = true;
      }
    },
    saveAfterBudget: (name) => name === "record_evidence",
    observeTool(name, result, isError) {
      if ((brief && !fsm.expanded) || !lookupTools.has(name)) return;
      if (name === "read_repo_lines" && isError && resultText(result)?.includes("FILE_NOT_FOUND"))
        fsm.missingPath = true;
      if (options.explicitDeep && !isError) {
        try {
          const data = JSON.parse(resultText(result) ?? "null");
          if (name === "search_repo" && Array.isArray(data)) {
            for (const hit of data.slice(0, 4)) {
              if (typeof hit.path === "string" && typeof hit.line === "number" &&
                  !/(?:^|\/)(?:docs\/|readme\b|[^/]*prompt\.[^/]+$)/i.test(hit.path))
                fsm.unreadLeads.set(hit.path, hit.line);
            }
          }
          if (name === "read_repo_lines" && data?.path) fsm.unreadLeads.delete(data.path);
          if (name === "find_repo_evidence" && Array.isArray(data?.evidence))
            for (const item of data.evidence) fsm.unreadLeads.delete(item.path);
        } catch {
          // A non-JSON tool result supplies no source location.
        }
      }
      const key = JSON.stringify((result as { content?: unknown })?.content);
      const repeated = options.strategy === "adaptive" && fsm.seenResults.has(key);
      if (key) fsm.seenResults.add(key);
      fsm.misses = !isError && !repeated && lookupFound(name, result) ? 0 : fsm.misses + 1;
      if (fsm.misses >= 2 && !hasEvidence() && !(options.explicitDeep && !fsm.usedDirectoryFallback))
        return "连续两次查找都未取得可引用的源码。请提供相关文件名或更具体的关键词，我会从那里继续查证。";
    },
    finishTurn(answer, remainingRequests, remainingTools) {
      if (options.plan?.stalled || (options.plan && fsm.misses >= 2)) return "end";
      if (answer.trim() && fsm.stage === "evidence" && hasEvidence() && options.plan && !options.plan.completed &&
          remainingRequests > 0 && remainingTools > 0 && !fsm.requestedCoverageSummary) {
        fsm.requestedCoverageSummary = true;
        return "continue";
      }
      if (fsm.stage === "summarize" && fsm.budgetExpandable && remainingRequests > 0 && options.strategy === "adaptive" &&
          remainingTools > 2 && hasEvidence() && fsm.misses < 2 && options.nextChecks().length &&
          options.nextChecks().join("\n") !== fsm.lastChecks) return "continue";
      if (fsm.stage === "summarize" && !answer.trim() && hasEvidence() && remainingRequests > 0) {
        fsm.stage = "final_text";
        return "continue";
      }
      return fsm.stage === "summarize" || fsm.stage === "final_text" ? "end" : undefined;
    },
    acceptsText: (usedSpecializedTool) => !requiresEvidence && !usedSpecializedTool,
    failure(reason, answer, detail) {
      if (reason === "MODEL_FAILED") {
        const partial = partialReceipt(answer);
        const retry = "模型暂时无法完成源码查证。你可以重试，或指定要查看的文件和行为。";
        if (options.plan && partial.claims?.length)
          return { status: "awaiting_user", reason, receipt: { ...partial, gaps: [...partial.gaps, retry] } };
        return {
          status: "awaiting_user", reason,
          receipt: { ...partial, conclusion: answer || retry, gaps: [...partial.gaps, ...(answer ? [retry] : [])] },
        };
      }
      const gap = reason === "RUN_TIMEOUT" ? "已达到查证运行时限。"
        : reason === "CONTEXT_LIMIT" ? "已达到上下文容量上限。"
        : reason === "TOOL_BUDGET_EXHAUSTED" ? "已达到本轮工具调用限制。"
        : reason === "BUDGET_EXHAUSTED" && detail === "cost_budget" ? "下一次查证可能超出本轮费用限额。"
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
