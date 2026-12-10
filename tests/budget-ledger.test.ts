import assert from "node:assert/strict";
import { test } from "node:test";
import type { Usage } from "@earendil-works/pi-ai";
import {
  BudgetLedger,
  budgetProfiles,
  resolveBudgetProfile,
  TurnBudgetPool,
} from "../src/agents/budget.js";
import type { RunUsage } from "../src/types.js";

function emptyUsage(): RunUsage {
  return {
    source: "fixture",
    requests: 0,
    reportedRequests: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
  };
}

function modelUsage(input: number, output: number, cacheRead = 0): Usage {
  return {
    input,
    output,
    cacheRead,
    cacheWrite: 0,
    totalTokens: input + output + cacheRead,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

test("resolveBudgetProfile maps Dots and group coordinator roles declaratively", () => {
  assert.equal(resolveBudgetProfile("light", { mode: "chat" }).name, "light");
  assert.equal(resolveBudgetProfile("standard", { mode: "review" }).name, "standard");
  assert.equal(resolveBudgetProfile("research", { mode: "inspect" }).name, "research");
  assert.equal(
    resolveBudgetProfile("standard", { groupID: "g1", mode: "resume" }).name,
    "coordinator",
  );
  assert.equal(
    resolveBudgetProfile("research", { groupID: "g1", mode: "inspect" }).name,
    "research",
  );
  assert.equal(
    resolveBudgetProfile("standard", {
      groupID: "g1",
      mode: "resume",
      collaboration: { rootTaskID: "t1", from: "user", requestID: "req1" },
    }).name,
    "standard",
  );
  assert.equal(
    resolveBudgetProfile("standard", { groupID: "g1", mode: "resume" }, "src").name,
    "standard",
  );
});

test("BudgetLedger preflight detects ok, request_limit, token_preflight, and phase_budget", () => {
  const usage = emptyUsage();
  const ledger = new BudgetLedger(budgetProfiles.light, usage);

  const ok = ledger.preflight(1_000, 2_048);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.maxTokens, 2_048);

  const phaseBlocked = ledger.preflight(2_900, 1_024, 3_000);
  assert.deepEqual(phaseBlocked, {
    ok: false,
    reason: "token_preflight",
    detail: "phase_budget",
    plannedInput: 2_900,
    maxTokens: 100,
  });

  usage.totalTokens = 15_900;
  const exhausted = ledger.preflight(500, 1_024);
  assert.equal(exhausted.ok, false);
  if (!exhausted.ok) {
    assert.equal(exhausted.reason, "token_preflight");
    assert.equal(exhausted.detail, undefined);
  }

  usage.totalTokens = 0;
  usage.requests = budgetProfiles.light.base.requests;
  const reqLimit = ledger.preflight(500, 1_024);
  assert.equal(reqLimit.ok, false);
  if (!reqLimit.ok) assert.equal(reqLimit.reason, "request_limit");
});

test("BudgetLedger calibrates inputMultiplier (clamped at 2x) and enforces single-use expansion", () => {
  const usage = emptyUsage();
  const ledger = new BudgetLedger(budgetProfiles.research, usage);

  const first = ledger.commitUsage(modelUsage(3_000, 500), { calibrate: true, estimatedInput: 1_000 });
  assert.equal(first.exceeded, false);
  assert.equal(ledger.inputMultiplier, 2);

  assert.equal(ledger.expand({ tokens: 50_000, requests: 12 }, true), false);
  assert.equal(ledger.expand({ tokens: 48_000, requests: 12 }, false), false);
  assert.equal(ledger.expand({ tokens: 48_000, requests: 12 }, true), true);
  assert.equal(ledger.limits.tokens, 48_000);
  assert.equal(ledger.limits.requests, 12);
  assert.equal(ledger.expand({ tokens: 48_000, requests: 12 }, true), false);

  const overrun = ledger.commitUsage(modelUsage(45_000, 500));
  assert.equal(overrun.exceeded, true);
});

test("BudgetLedger checkToolCall enforces final reservation and repeat-call circuit breaker", () => {
  const ledger = new BudgetLedger(budgetProfiles.light, emptyUsage());
  ledger.toolCalls = ledger.limits.tools - 1;

  const reservedBlocked = ledger.checkToolCall({
    name: "search_repo",
    args: { query: "x" },
    reservedTool: "record_evidence",
    canSaveAfterBudget: false,
  });
  assert.equal(reservedBlocked.block, true);

  const reservedAllowed = ledger.checkToolCall({
    name: "record_evidence",
    args: { claims: [] },
    reservedTool: "record_evidence",
    canSaveAfterBudget: false,
  });
  assert.equal(reservedAllowed.block, undefined);

  const repeatLedger = new BudgetLedger(budgetProfiles.standard, emptyUsage());
  assert.equal(repeatLedger.checkToolCall({ name: "search_repo", args: { q: "a" }, canSaveAfterBudget: false }).block, undefined);
  assert.equal(repeatLedger.checkToolCall({ name: "search_repo", args: { q: "a" }, canSaveAfterBudget: false }).block, undefined);
  const tripped = repeatLedger.checkToolCall({ name: "search_repo", args: { q: "a" }, canSaveAfterBudget: false });
  assert.equal(tripped.block, true);
  assert.equal(tripped.failure, "TOOL_BUDGET_EXHAUSTED");
});

test("TurnBudgetPool caps and accounts hierarchical parent/child token budgets", () => {
  const pool = new TurnBudgetPool(30_000);
  const parent = new BudgetLedger(budgetProfiles.coordinator, emptyUsage(), pool);
  const child = new BudgetLedger(budgetProfiles.research, emptyUsage(), pool);

  parent.commitUsage(modelUsage(8_000, 2_000));
  assert.equal(pool.remaining(), 20_000);
  assert.equal(child.remainingTokens(), 20_000);

  const childOverrun = child.commitUsage(modelUsage(18_000, 3_000));
  assert.equal(childOverrun.exceeded, true);
  assert.equal(pool.remaining(), 0);
  assert.equal(parent.remainingTokens(), 0);
  assert.equal(parent.preflight(500, 512).ok, false);
});
