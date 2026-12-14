import { test } from "node:test";
import assert from "node:assert/strict";
import { compare, summarize, type Snapshot, type Result } from "../scripts/eval/report.js";
import { markdown, startEvaluation } from "../scripts/eval/archive.js";

const row = (id: string, passed: boolean, requests = 2): Result => ({
  id, area: "筑码", scope: "模拟模型", passed, run: { requests, tools: 2, toolErrors: 0, goals: 2,
    matched: passed ? 2 : 1, status: "completed", expected: "completed" },
});
const report = (...cases: Result[]): Snapshot => ({
  version: 1, mode: "offline", name: "test", date: "date", suite: "s", code: "c", revision: "head", config: "fixture",
  cases, metrics: summarize(cases),
});

test("equal pass rates still report case regressions, improvements and request deltas", () => {
  const a = report(row("one", true, 4), row("two", false));
  const b = report(row("two", true), row("one", false, 1));
  const delta = compare(a, b);
  assert.deepEqual(delta.regressed, ["one"]);
  assert.deepEqual(delta.improved, ["two"]);
  assert.equal(delta.metrics.requests?.change, -3);
  assert.equal(delta.metrics.requests?.relative, -0.5);
  assert.equal(delta.metrics.passRate?.change, 0);
  assert.equal(delta.runs.find(item => item.id === "one")?.requests, -3);
  assert.equal(b.metrics.falseCompletions, 1);
  assert.equal(b.metrics.goalCoverage, 0.75);
  assert.equal(b.metrics.tokens, undefined);
});

test("never compare different suites, modes, model settings, missing or duplicated cases", () => {
  const a = report(row("a", true));
  for (const b of [{ ...a, suite: "v2" }, { ...a, config: "other" }, { ...a, mode: "live" as const },
    report(row("b", true)), { ...a, cases: [row("a", true), row("a", true)] }]) {
    assert.throws(() => compare(a, b));
  }
});

test("opposite request deltas cannot mask a per-task increase or a changed trace", () => {
  const a = report(row("a", true, 2), row("b", true, 4));
  const b = report(row("b", true, 2), row("a", true, 4));
  a.cases[0]!.run!.trace = ["read_repo_lines", "record_evidence"];
  b.cases[1]!.run!.trace = ["search_repo", "record_evidence"];
  const delta = compare(a, b);
  assert.equal(delta.metrics.requests?.change, 0);
  assert.deepEqual(delta.moreCalls, ["a"]);
  assert.deepEqual(delta.fewerCalls, ["b"]);
  assert.match(markdown(b, a), /a.*read_repo_lines.*search_repo/);
});

test("an extra call fixing a previously failed case is separate from equivalent-result overhead", () => {
  const a = report(row("fixed", false, 1), row("mixed", true, 1));
  const b = report(row("fixed", true, 2), row("mixed", true, 2));
  b.cases[1]!.run!.tools = 1;
  const delta = compare(a, b);
  assert.deepEqual(delta.improved, ["fixed"]);
  assert.deepEqual(delta.moreCalls, ["mixed"]);
  assert.deepEqual(delta.fewerCalls, []);
});

test("duplicate IDs or impossible counters fail even on the initial baseline", () => {
  assert.throws(() => summarize([row("same", true), row("same", true)]));
  assert.throws(() => summarize([row("bad", true, -1)]));
  const bad = row("bad", true);
  bad.run!.matched = 3;
  assert.throws(() => summarize([bad]));
});

test("recovery metrics separate valid resumes and rejected stale checkpoints", () => {
  const ok = row("resume", true), wrong = row("bad", false), stale = row("stale", true, 0);
  ok.run!.recovery = wrong.run!.recovery = "resume";
  Object.assign(stale.run!, { recovery: "reject", expected: "awaiting_user", status: "awaiting_user", matched: 0 });
  const metrics = summarize([ok, wrong, stale, row("normal", true)]);
  assert.equal(metrics.resumeRate, 0.5);
  assert.equal(metrics.rejectedStaleRate, 1);
  assert.equal(metrics.resumeCases, 2);
  assert.equal(metrics.staleCases, 1);
  assert.equal(summarize([row("normal", true)]).resumeRate, undefined);
});

test("expected pauses count as correct behavior without inflating task success or usage coverage", () => {
  const pause = row("stalled", true);
  Object.assign(pause.run!, { expected: "awaiting_user", status: "awaiting_user", matched: 1 });
  const live = row("live", true);
  Object.assign(live.run!, { tokens: 140, cached: 75, input: 100 });
  const metrics = summarize([live, pause]);
  assert.equal(metrics.goalCoverage, 1);
  assert.equal(metrics.taskSuccess, 1);
  assert.equal(metrics.tokens, undefined);
  assert.equal(metrics.passRate, 1);
  assert.equal(summarize([live]).cacheHitRate, 0.75);
  const failed = row("live", false);
  const change = compare(report(live), report(failed));
  assert.equal(change.metrics.tokens, undefined);
  assert.equal(change.metrics.falseCompletions?.relative, undefined);
});

test("strict checks require an explicit baseline and reject malformed options before execution", () => {
  assert.throws(() => startEvaluation("offline", "scripted", ["--strict"]), /--against/);
  assert.throws(() => startEvaluation("offline", "scripted", ["--against", "../wrong"]), /INVALID_REPORT_NAME/);
  assert.throws(() => startEvaluation("live", "test", ["--strict"]), /offline/);
  assert.throws(() => startEvaluation("offline", "scripted", ["--aginst", "x"]), /--aginst/);
});

test("live reports correlate each case with its Langfuse trace and expose the batch identity before execution", () => {
  const archive = startEvaluation("live", "flash-suite / test", []);
  assert.match(archive.identity.name, /^live-/);
  assert.match(archive.identity.code, /^[0-9a-f]{64}$/);
  const recorded = { ...row("recall", true), traceID: "c".repeat(32) };
  const text = markdown({ ...report(recorded), mode: "live" });
  assert.ok(text.includes(recorded.traceID));
  assert.ok(!markdown({ ...report(row("no-trace", true)), mode: "live" }).includes("Trace ID"));
});
