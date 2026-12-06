import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Store } from "../infra/db.js";
import type { GitWorkspace } from "../infra/git.js";
import type { TestRunner } from "../infra/sandbox.js";
import type { Receipt, Run, Task, TaskStatus } from "../types.js";

export type RunContext = {
  task: Task;
  run: Run;
  answer?: string;
  store: Store;
  git: GitWorkspace;
  sandbox: TestRunner;
  signal: AbortSignal;
  requestInput: (question: string) => void;
  event: (type: string, data: unknown) => void;
  transition: (status: TaskStatus) => void;
};

export type RunOutcome = {
  status: TaskStatus;
  receipt: Receipt;
  reason?: string;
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
  systemInstructions?: string;
  evidenceAvailable?: () => boolean;
  shouldEnd: () => boolean;
  receipt: (answerText: string) => Receipt;
  partialReceipt?: (answerText: string) => Receipt;
  complete: (receipt: Receipt) => RunOutcome | Promise<RunOutcome>;
};

export type DotDefinition = {
  systemPrompt: string;
  capabilities?: {
    description: string;
    skills?: { id: string; name: string }[];
    builtIn?: string[];
  };
  assertStartable?: (task: Task) => void;
  immediateReply?: (task: Task, answer?: string) => string | undefined;
  prepare: (context: RunContext) => PreparedDot;
};
