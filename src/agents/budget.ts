import type { Usage } from "@earendil-works/pi-ai";
import { recordModelUsage, type PiModel } from "../infra/model.js";
import { estimateDeepSeekCost, isDeepSeekModel } from "../infra/deepseek-pricing.js";
import { estimateContext } from "./session-context.js";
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

export type RunBudgets = { researchMaxTokens?: number; deepSeekMaxUSD?: number };

/** Use the tariff at run start. Charge past calls by reported usage, plan new input as a cache miss. */
export class RunCost {
  constructor(
    private readonly model: PiModel["model"],
    private readonly usage: RunUsage,
    private readonly startedAt: Date,
    readonly limitUSD?: number,
  ) {}

  spentUSD() {
    if (this.usage.requests === 0) return 0;
    if (this.usage.reportedRequests !== this.usage.requests) return;
    return estimateDeepSeekCost(this.model, this.usage, this.startedAt)?.cost.total;
  }

  allows(input: number, output: number) {
    if (this.limitUSD === undefined || !isDeepSeekModel(this.model)) return true;
    const spent = this.spentUSD();
    const next = estimateDeepSeekCost(this.model, { input, output, cacheRead: 0, cacheWrite: 0 }, this.startedAt);
    return spent !== undefined && !!next && spent + next.cost.total <= this.limitUSD;
  }
}

export function configuredRunBudgets(env: NodeJS.ProcessEnv = process.env): RunBudgets {
  const tokens = env.PERSONAL_DOT_RESEARCH_MAX_TOKENS?.trim();
  const usd = env.PERSONAL_DOT_DEEPSEEK_RUN_USD?.trim();
  if (tokens && (!Number.isSafeInteger(Number(tokens)) || Number(tokens) < budgetProfiles.research.base.tokens ||
      Number(tokens) > 96_000)) throw new Error("RESEARCH_MAX_TOKENS_INVALID");
  if (usd && (!Number.isFinite(Number(usd)) || Number(usd) <= 0)) throw new Error("DEEPSEEK_RUN_USD_INVALID");
  return { ...(tokens && { researchMaxTokens: Number(tokens) }), ...(usd && { deepSeekMaxUSD: Number(usd) }) };
}

export function resolveBudgetProfile(
  dotProfile: BudgetProfileName | undefined,
  task: Pick<Task, "groupID" | "mode" | "collaboration">,
  sourceOnly?: string,
  budgets: RunBudgets = {},
): BudgetProfile {
  if (task.groupID && task.mode !== "inspect" && !task.collaboration && !sourceOnly) {
    return budgetProfiles.coordinator;
  }
  const profile = budgetProfiles[dotProfile ?? "standard"];
  if (profile.name === "research" && profile.expandableTo && budgets.researchMaxTokens &&
      !task.groupID && !task.collaboration)
    return { ...profile, expandableTo: { ...profile.expandableTo, tokens: budgets.researchMaxTokens } };
  return profile;
}

/** Shared token budget pool across a root group turn and its delegated peer runs. */
export class TurnBudgetPool {
  private spentTokens = 0;
  private reservedTokens = 0;

  constructor(public readonly maxTokens: number) {}

  charge(delta: number) {
    if (delta > 0) this.spentTokens += delta;
  }

  reserve(tokens: number) {
    if (!Number.isSafeInteger(tokens) || tokens <= 0 || tokens > this.remaining()) return;
    this.reservedTokens += tokens;
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      this.reservedTokens -= tokens;
    };
  }

  remaining() {
    return Math.max(0, this.maxTokens - this.spentTokens - this.reservedTokens);
  }

  exceeded() {
    return this.spentTokens > this.maxTokens;
  }

  // Batch workflows account for their own RunUsage outside the Pi loop.
  // Meter only the shared pool here, using the stream's existing result promise.
  workflowProvider(provider: PiModel): PiModel {
    return { ...provider, streamFn: async (model, context, options) => {
      const release = this.reserve(estimateContext(context.messages) + (options?.maxTokens ?? 2048));
      if (!release) throw new Error("BUDGET_EXHAUSTED");
      try {
        const stream = await provider.streamFn(model, context, options);
        void stream.result().then(message => {
          const usage: RunUsage = { source: "provider", requests: 1, reportedRequests: 0,
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
          recordModelUsage(usage, message.usage);
          this.charge(usage.totalTokens);
          release();
        }, release);
        return stream;
      } catch (error) {
        release();
        throw error;
      }
    } };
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
  // Each run drives one sequential Pi loop. Peer runs have separate ledgers.
  private release?: () => void;

  private reserve(tokens: number) {
    if (!this.turnPool) return true;
    if (this.release) return false;
    this.release = this.turnPool.reserve(tokens);
    return !!this.release;
  }

  releaseReservation() {
    this.release?.();
    this.release = undefined;
  }

  reserveDirectRequest(estimatedInput: number, maxTokens: number) {
    return this.canDirectRequest(estimatedInput, maxTokens) && this.reserve(estimatedInput + maxTokens);
  }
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

  // Accept or decline the actual projection. Run and stage limits never rewrite messages.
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
    if (!this.reserve(plannedInput + maxTokens))
      return { ok: false, reason: "token_preflight", plannedInput, maxTokens };
    return { ok: true, plannedInput, maxTokens };
  }

  commitUsage(messageUsage: Usage, options?: { calibrate?: boolean; estimatedInput?: number }) {
    this.releaseReservation();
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
    if (!pending && (!currentFailure || canSaveAfterBudget)) {
      const reason = blockTool?.(name);
      if (reason) return { block: true, reason, failure: currentFailure };
    }
    if (reservedTool && (!currentFailure || canSaveAfterBudget)) {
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
