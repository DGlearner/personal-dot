export type RunSample = {
  status: string; expected: "completed" | "awaiting_user"; reason?: string;
  goals: number; matched: number; requests: number; tools: number; toolErrors: number;
  trace?: string[]; submissions?: number; tokens?: number; input?: number; cached?: number;
  elapsedMs?: number; firstTextMs?: number[]; usd?: number;
  recovery?: "resume" | "reject";
};
export type Result = {
  area: string; id: string; scope: string; passed: boolean; failure?: string; run?: RunSample;
};
export type Metrics = Record<string, number | undefined>;
export type Snapshot = {
  version: 1; mode: "offline" | "live"; name: string; date: string; suite: string; code: string;
  revision: string; config: string; cases: Result[]; metrics: Metrics;
};

export function summarize(cases: Result[]): Metrics {
  byId(cases);
  const runs = cases.flatMap(c => c.run ?? []);
  const tasks = cases.filter(c => c.run?.expected === "completed");
  const goals = tasks.reduce((n, c) => n + c.run!.goals, 0);
  const sum = (key: keyof RunSample) => runs.length && runs.every(r => Number.isFinite(r[key]))
    ? runs.reduce((n, r) => n + Number(r[key]), 0) : undefined;
  const input = sum("input"), cached = sum("cached"), requests = sum("requests");
  const times = runs.flatMap(r => r.firstTextMs ?? []).sort((a, b) => a - b);
  const successful = tasks.filter(c => c.passed && c.run!.status === "completed");
  const resumes = cases.filter(c => c.run?.recovery === "resume");
  const stale = cases.filter(c => c.run?.recovery === "reject");
  return {
    resumeCases: resumes.length || undefined, staleCases: stale.length || undefined,
    resumeRate: resumes.length ? resumes.filter(c => c.passed).length / resumes.length : undefined,
    rejectedStaleRate: stale.length ? stale.filter(c => c.passed).length / stale.length : undefined,
    passRate: cases.filter(c => c.passed).length / cases.length,
    taskSuccess: tasks.length ? successful.length / tasks.length : undefined,
    goalCoverage: goals ? tasks.reduce((n, c) => n + c.run!.matched, 0) / goals : undefined,
    falseCompletions: runs.filter(r => r.status === "completed" &&
      (r.expected !== "completed" || r.matched < r.goals)).length,
    requests, tools: sum("tools"), toolErrors: sum("toolErrors"), submissions: sum("submissions"),
    tokens: sum("tokens"), estimatedUSD: sum("usd"),
    tokensPerSuccess: successful.length && successful.every(c => c.run!.tokens !== undefined)
      ? successful.reduce((n, c) => n + c.run!.tokens!, 0) / successful.length : undefined,
    cacheHitRate: input && cached !== undefined ? cached / input : undefined,
    elapsedMs: sum("elapsedMs"),
    textCoverage: requests && runs.every(r => r.firstTextMs) ? times.length / requests : undefined,
    ttftP50: times[Math.ceil(times.length * 0.5) - 1], ttftP95: times[Math.ceil(times.length * 0.95) - 1],
  };
}

function byId(cases: Result[]) {
  const index = new Map(cases.map(c => [c.id, c]));
  if (!cases.length || index.size !== cases.length || cases.some(c => !c.id || typeof c.passed !== "boolean"))
    throw new Error("INVALID_CASES");
  for (const { id, run } of cases) {
    if (!run) continue;
    const counters = [run.requests, run.tools, run.toolErrors, run.goals, run.matched];
    if (counters.some(n => !Number.isSafeInteger(n) || n < 0) || run.matched > run.goals ||
        run.toolErrors > run.tools || !["completed", "awaiting_user"].includes(run.expected))
      throw new Error("INVALID_COUNTERS: " + id);
  }
  return index;
}

export function compare(before: Snapshot, after: Snapshot) {
  if (before.version !== 1 || after.version !== 1 || before.mode !== after.mode ||
      before.suite !== after.suite || before.config !== after.config)
    throw new Error("评测版本、题集、模式或运行配置不同，无法直接对比");
  const prior = byId(before.cases);
  if (prior.size !== byId(after.cases).size) throw new Error("CASE_SET_CHANGED");
  const regressed: string[] = [], improved: string[] = [];
  const moreCalls: string[] = [], fewerCalls: string[] = [];
  const runs = [];
  for (const item of after.cases) {
    const old = prior.get(item.id);
    if (!old || old.area !== item.area || old.scope !== item.scope ||
        old.run?.goals !== item.run?.goals || old.run?.expected !== item.run?.expected || old.run?.recovery !== item.run?.recovery)
      throw new Error("CASE_CHANGED: " + item.id);
    if (old.passed !== item.passed) (item.passed ? improved : regressed).push(item.id);
    if (!item.run || !old.run) continue;
    const requests = item.run.requests - old.run.requests, tools = item.run.tools - old.run.tools;
    const matched = item.run.matched - old.run.matched;
    if (old.passed && item.passed && !matched && old.run.status === item.run.status) {
      if (requests > 0 || tools > 0) moreCalls.push(item.id);
      else if (requests < 0 || tools < 0) fewerCalls.push(item.id);
    }
    const changed = old.run.trace && item.run.trace && JSON.stringify(old.run.trace) !== JSON.stringify(item.run.trace);
    runs.push({ id: item.id, requests, tools, matched,
      trace: changed ? { before: old.run.trace!, after: item.run.trace! } : undefined,
      tokens: item.run.tokens !== undefined && old.run.tokens !== undefined ? item.run.tokens - old.run.tokens : undefined });
  }
  const metrics: Record<string, { change: number; relative?: number }> = {};
  for (const [key, value] of Object.entries(after.metrics)) {
    const base = before.metrics[key];
    if (base === undefined || value === undefined) continue;
    metrics[key] = { change: value - base, relative: base ? (value - base) / base : undefined };
  }
  return { against: before.name, regressed, improved, moreCalls, fewerCalls, metrics, runs };
}
