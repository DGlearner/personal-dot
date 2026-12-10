import type { Usage } from "@earendil-works/pi-ai";
import { recordModelUsage } from "../infra/model.js";
import type { RunUsage, Task } from "../types.js";
import { digest } from "../utils.js";

export type BudgetLimits = {
  requests: number;
  tools: number;
  tokens: number;
  timeMs: number;
};

export type BudgetProfileName = "light" | "standard" | "research" | "coordinator" | "batch";

export type BudgetProfile = {
  name: BudgetProfileName;
  base: BudgetLimits;
  expandableTo?: Pick<BudgetLimits, "tokens" | "requests">;
};

export const budgetProfiles: Record<BudgetProfileName, BudgetProfile> = {
  light: {
    name: "light",
    base: { requests: 6, tools: 8, tokens: 16_000, timeMs: 60_000 },
  },
  standard: {
    name: "standard",
    base: { requests: 8, tools: 16, tokens: 24_000, timeMs: 90_000 },
  },
  research: {
    name: "research",
    base: { requests: 8, tools: 16, tokens: 24_000, timeMs: 90_000 },
    expandableTo: { tokens: 48_000, requests: 12 },
  },
  coordinator: {
    name: "coordinator",
    base: { requests: 8, tools: 16, tokens: 40_000, timeMs: 120_000 },
  },
  batch: {
    name: "batch",
    base: { requests: 16, tools: 16, tokens: 24_000, timeMs: 90_000 },
  },
};

export const defaultGroupTurnTokenPool = 64_000;

export function resolveBudgetProfile(
  dotProfile: BudgetProfileName | undefined,
  task: Pick<Task, "groupID" | "mode" | "collaboration">,
  sourceOnly?: string,
): BudgetProfile {
  if (task.groupID && task.mode !== "inspect" && !task.collaboration && !sourceOnly) {
    return budgetProfiles.coordinator;
  }
  return budgetProfiles[dotProfile ?? "standard"];
}

/** Shared token budget pool across a root group turn and its delegated peer runs. */
export class TurnBudgetPool {
  private spentTokens = 0;

  constructor(public readonly maxTokens: number) {}

  charge(delta: number) {
    if (delta > 0) this.spentTokens += delta;
  }

  remaining() {
    return Math.max(0, this.maxTokens - this.spentTokens);
  }

  exceeded() {
    return this.spentTokens > this.maxTokens;
  }
}

export type PreflightResult =
  | { ok: true; plannedInput: number; maxTokens: number }
  | {
      ok: false;
      reason: "request_limit" | "token_preflight";
      detail?: "phase_budget";
      plannedInput: number;
      maxTokens: number;
    };

/** Tracks per-run request, tool, and token budgets with preflight calibration and optional turn pooling. */
export class BudgetLedger {
  limits: BudgetLimits;
  toolCalls = 0;
  inputMultiplier = 1;
  expanded = false;
  private readonly repeated = new Map<string, number>();

  constructor(
    public readonly profile: BudgetProfile,
    public readonly usage: RunUsage,
    private readonly turnPool?: TurnBudgetPool,
  ) {
    this.limits = { ...profile.base };
  }

  remainingTokens() {
    const own = this.limits.tokens - this.usage.totalTokens;
    return this.turnPool ? Math.min(own, this.turnPool.remaining()) : own;
  }

  remainingRequests() {
    return this.limits.requests - this.usage.requests;
  }

  remainingTools() {
    return this.limits.tools - this.toolCalls;
  }

  expand(limits: { tokens: number; requests: number }, allowed: boolean): boolean {
    const ceiling = this.profile.expandableTo;
    if (
      this.expanded ||
      !allowed ||
      !ceiling ||
      limits.tokens > ceiling.tokens ||
      limits.requests > ceiling.requests ||
      limits.tokens < this.limits.tokens ||
      limits.requests < this.limits.requests ||
      (limits.tokens === this.limits.tokens && limits.requests === this.limits.requests)
    ) {
      return false;
    }
    this.expanded = true;
    this.limits = { ...this.limits, ...limits };
    return true;
  }

  contextInputTarget(contextLimit: number, fitInputToBudget?: boolean, policyInputLimit?: number) {
    const remaining = this.remainingTokens();
    const budgetTarget =
      fitInputToBudget && this.usage.requests < this.limits.requests && remaining >= 256
        ? Math.min(contextLimit, Math.max(0, Math.floor((remaining - 1_024) / this.inputMultiplier)))
        : contextLimit;
    return Math.min(budgetTarget, policyInputLimit ?? contextLimit);
  }

  stageInputTarget(tokenAllowance: number) {
    const available = Math.min(this.remainingTokens(), tokenAllowance);
    if (available < 256) return undefined;
    return Math.max(0, Math.floor((available - 512) / this.inputMultiplier));
  }

  preflight(estimatedInput: number, requestedOutput: number, tokenAllowance?: number): PreflightResult {
    const remaining = this.remainingTokens();
    const available = Math.min(remaining, tokenAllowance ?? remaining);
    const plannedInput = Math.ceil(estimatedInput * this.inputMultiplier);
    const maxTokens = Math.min(requestedOutput, available - plannedInput);
    if (this.usage.requests >= this.limits.requests || remaining < maxTokens || maxTokens < 256) {
      const detail =
        this.usage.requests < this.limits.requests &&
        available < remaining &&
        maxTokens < 256 &&
        remaining - plannedInput >= 256
          ? ("phase_budget" as const)
          : undefined;
      const reason =
        this.usage.requests >= this.limits.requests ? ("request_limit" as const) : ("token_preflight" as const);
      return { ok: false, reason, detail, plannedInput, maxTokens };
    }
    return { ok: true, plannedInput, maxTokens };
  }

  commitUsage(messageUsage: Usage, options?: { calibrate?: boolean; estimatedInput?: number }) {
    const beforeTotal = this.usage.totalTokens;
    recordModelUsage(this.usage, messageUsage);
    this.turnPool?.charge(Math.max(0, this.usage.totalTokens - beforeTotal));
    if (options?.calibrate && (options.estimatedInput ?? 0) > 0) {
      const actualInput = messageUsage.input + messageUsage.cacheRead + messageUsage.cacheWrite;
      if (actualInput > 0) {
        this.inputMultiplier = Math.max(this.inputMultiplier, Math.min(2, actualInput / options.estimatedInput!));
      }
    }
    return {
      exceeded: this.usage.totalTokens > this.limits.tokens || (this.turnPool?.exceeded() ?? false),
    };
  }

  checkToolCall(params: {
    name: string;
    args: unknown;
    reservedTool?: string;
    canSaveAfterBudget: boolean;
    currentFailure?: string;
    pending?: string;
    blockTool?: (name: string) => string | undefined;
  }): { block?: boolean; reason?: string; failure?: string } {
    const { name, args, reservedTool, canSaveAfterBudget, currentFailure, pending, blockTool } = params;
    if (reservedTool && (!currentFailure || canSaveAfterBudget)) {
      const reason = blockTool?.(name);
      if (reason) return { block: true, reason, failure: currentFailure };
      if (this.limits.tools - this.toolCalls <= 1 && name !== reservedTool) {
        return { block: true, reason: "剩余工具额度保留给最终提交。", failure: currentFailure };
      }
      if (this.limits.tools - this.toolCalls <= 0) {
        return { block: true, reason: "已达到本轮工具调用限制。", failure: currentFailure };
      }
    }
    if (canSaveAfterBudget) {
      if (reservedTool) ++this.toolCalls;
      return { failure: currentFailure };
    }
    const key = digest([name, args]);
    this.repeated.set(key, (this.repeated.get(key) ?? 0) + 1);
    let failure = currentFailure;
    if (++this.toolCalls > this.limits.tools || this.repeated.get(key)! > 2) {
      failure = "TOOL_BUDGET_EXHAUSTED";
    }
    if (failure || pending) {
      return { block: true, reason: failure ?? "USER_REQUIRED", failure };
    }
    const reason = !reservedTool ? blockTool?.(name) : undefined;
    if (reason) return { block: true, reason, failure };
    return { failure };
  }

  canDirectRequest(estimatedInput: number, maxTokens: number) {
    return (
      this.usage.requests < this.limits.requests &&
      this.usage.totalTokens + estimatedInput + maxTokens <= this.limits.tokens &&
      (!this.turnPool || this.turnPool.remaining() >= estimatedInput + maxTokens)
    );
  }

  canRequest(limits: { requests: number; tokens: number }, reserve?: { requests: number; tokens: number }) {
    return (
      this.usage.requests + (reserve?.requests ?? 0) < limits.requests &&
      this.usage.totalTokens + (reserve?.tokens ?? 0) < limits.tokens &&
      (!this.turnPool || this.turnPool.remaining() > (reserve?.tokens ?? 0))
    );
  }
}
