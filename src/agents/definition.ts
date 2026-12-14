import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai";
import type { Store } from "../infra/db.js";
import type { GitWorkspace } from "../infra/git.js";
import type { Receipt, Run, RunUsage, Task, TaskStatus } from "../types.js";
import type { PiModel } from "../infra/model.js";
import type { BudgetProfileName } from "./budget.js";
import type { RunCheckpoints } from "./checkpoint.js";
import type { TaskPlan } from "./task-plan.js";
import type { HistoryScope } from "./session-context.js";

export type WorkflowToolTracing = { tool: (tool: AgentTool<any>) => AgentTool<any> };

export type RunContext = {
  createPlan?: (objectives: readonly string[]) => TaskPlan;
  checkpoints?: RunCheckpoints;
  task: Task;
  run: Run;
  answer?: string;
  sourceOnly?: string;
  rememberRepositorySource?: (source: NonNullable<Receipt["repositorySource"]>) => void;
  raiseBudget?: (limits: { tokens: number; requests: number }, reason: string) => boolean;
  expansionLimit?: { tokens: number; requests: number };
  selectedDraftRunID?: string;
  modelAvailable?: boolean;
  runWorkflow?: <T>(name: string, work: (context: {
    provider?: PiModel;
    signal: AbortSignal;
    usage: RunUsage;
    contextLimit: number;
    checkCost?: (plannedInput: number, maxTokens: number, phase: string) => void;
    canRequest: (reserve?: { requests: number; tokens: number }) => boolean;
    tracing?: WorkflowToolTracing;
  }) => Promise<T>, limits?: { requests: number; tokens: number }) => Promise<T>;
  requestModel?: (context: TranscriptContext, options: { phase: string; timeoutMs: number; maxTokens: number }) => Promise<AssistantMessage>;
  step?: <T>(name: string, work: () => Promise<T>) => Promise<T>;
  store: Store;
  git: GitWorkspace;
  signal: AbortSignal;
  event: (type: string, data: unknown) => void;
};

export type RunOutcome = {
  status: TaskStatus;
  receipt: Receipt;
  reason?: string;
  commit?: () => void;
};

export function awaitingInput(
  receipt: Receipt,
  gap: string,
  reason: string,
): RunOutcome {
  return {
    status: "awaiting_user",
    receipt: { ...receipt, gaps: [...receipt.gaps, gap] },
    reason,
  };
}

export type PreparedDot = {
  tools: AgentTool<any>[];
  handoff?: Receipt;
  promptContext?: Record<string, unknown>;
  repositorySource?: Receipt["repositorySource"];
  systemInstructions?: string;
  executionMode?: "conversation" | "task";
  question?: string;
  describeTools?: boolean;
  toolsDescriptionIntro?: string;
  policy?: DotExecutionPolicy;
  shouldEnd: () => boolean;
  receipt: (answerText: string) => Receipt;
  complete: (receipt: Receipt) => RunOutcome | Promise<RunOutcome>;
};

export type DotExecutionPolicy = {
  /** Describe whether prior conversation is relevant. The shared context manager owns sizing. */
  historyScope?: HistoryScope;
  useMemory?: boolean;
  allowPeerConsultation?: boolean;
  useLatestQuestion?: boolean;
  carryPreviousGaps?: boolean;
  calibrateInput?: boolean;
  useDirectModelOptions?: boolean;
  preserveToolResults?: readonly string[];
  request?: (state: {
    remainingTokens: number; remainingRequests: number; remainingTools: number; plannedInput: number; tokenLimit: number;
  }) => {
    instruction?: string;
    tool?: string;
    noTools?: boolean;
    maxTokens?: number;
    resetAnswer?: boolean;
    phase?: "locate" | "evidence" | "summary";
    tokenAllowance?: number;
    reserveToolFor?: string;
    reason?: string;
  };
  blockTool?: (name: string) => string | undefined;
  saveAfterBudget?: (name: string) => boolean;
  observeTool?: (name: string, result: unknown, isError: boolean) => string | undefined;
  finishTurn?: (answer: string, remainingRequests: number, remainingTools: number) => "end" | "continue" | undefined;
  acceptsText?: (usedSpecializedTool: boolean) => boolean;
  failure?: (reason: string, answer: string, detail?: "phase_budget" | "cost_budget") => RunOutcome | undefined;
};

export type DotDefinition = {
  budgetProfile?: BudgetProfileName;
  systemPrompt: string;
  capabilities?: {
    description: string;
    skills?: { id: string; name: string }[];
    builtIn?: string[];
  };
  immediateReply?: (task: Task, answer?: string) => string | undefined;
  prepare: (context: RunContext) => PreparedDot | RunOutcome | Promise<PreparedDot | RunOutcome>;
  enrichCompletedReceipt?: (store: Store, task: Task, receipt: Receipt) => Receipt;
};
