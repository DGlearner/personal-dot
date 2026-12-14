// Opt-in, real DeepSeek requests. This runner never opens the user's workspace database.
import { mkdtemp, rm } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { routeGroupMessage } from "../../src/agents/group-routing.js";
import { Store } from "../../src/infra/db.js";
import { GitWorkspace } from "../../src/infra/git.js";
import { deepSeekUsage } from "../../src/infra/deepseek-usage.js";
import { estimateDeepSeekCost } from "../../src/infra/deepseek-pricing.js";
import { observeFirstText } from "../../src/infra/langfuse.js";
import { configuredModel, type PiModel } from "../../src/infra/model.js";
import { createApp } from "../../src/server.js";
import type { Run, Task, ReviewMemory } from "../../src/types.js";
import { demoRepo } from "../demo-repo.js";
import { startEvaluation } from "./archive.js";
import { evaluationTracing } from "./tracing.js";
import { contribution, flashCases, members, requestMeter } from "./flash-suite.js";
import { critical, fullBank, score, sourceFiles, type Sample, type Scenario } from "./flash-bank.js";
import type { Result } from "./report.js";

const provider = configuredModel({ ...process.env, PERSONAL_DOT_MODEL: "deepseek-v4-flash" });
if (!provider || new URL(provider.model.baseUrl).origin !== "https://api.deepseek.com") throw new Error("FLASH_CONFIG_REQUIRED");
const args = process.argv.slice(2);
const single = args[0] === "--case", full = args[0] === "--full";
const repeat = full && args[1] === "--repeat-key";
const selection = single ? fullBank.filter(q => q.id === args[1]) : full ? fullBank : fullBank.slice(0, flashCases.length);
if (!selection.length) throw new Error("UNKNOWN_CASE");
const config = ["flash-suite", single ? args[1] : full ? "full" : "smoke", provider.model.id, provider.model.api, provider.thinkingLevel, provider.model.contextWindow].join(" / ");
const archive = startEvaluation("live", config, args.slice(single || repeat ? 2 : full ? 1 : 0));
const archiveRepeat = repeat ? startEvaluation("live", config + " / stability", []) : undefined;
const originalFetch = globalThis.fetch;
const maxRequests = [...selection, ...(repeat ? [...critical, ...critical] : [])].reduce((sum,q) => sum + q.limit, 0);
const total = requestMeter(maxRequests, originalFetch);
const results: Result[] = [];
const details = [];

async function evaluate(q: Scenario, source: PiModel, root: string, batch = archive.identity, id = q.id) {
  const meter = requestMeter(q.limit, total.fetch);
  const firstTextMs: number[] = [];
  const tracing = evaluationTracing({ ...batch, id, runner: "flash",
    dot: q.mode === "inspect" ? "zhuma" : q.mode === "room" ? "group" : q.mode });
  let currentTurn = 1, requestNumber = 0;
  const usage: { turn: number; request: number; input: number; cached?: number; output: number; tokens: number; usd?: number }[] = [];
  const feedback = new Map<string, string>();
  const model: PiModel = { ...source, async streamFn(m, context, options) {
    for (const msg of context.messages) {
      if (msg.role === "toolResult" && msg.toolName === "record_evidence")
        feedback.set(msg.toolCallId, msg.content.flatMap(p => p.type === "text" ? [p.text] : []).join("").slice(0, 800));
    }
    const start = Date.now();
    const turn = currentTurn, request = ++requestNumber;
    const original = await source.streamFn(m, context, { ...options, fetch: meter.fetch, maxRetries: 0 });
    const stream = observeFirstText(original, () => firstTextMs.push(Date.now() - start));
    void stream.result().then(message => {
      const raw = deepSeekUsage(message.usage);
      if (!raw) return;
      const cached = raw.hit ?? (raw.miss !== undefined ? raw.input - raw.miss : undefined);
      const usd = cached === undefined ? undefined : estimateDeepSeekCost(m, {
        input: raw.input - cached, cacheRead: cached, cacheWrite: 0, output: raw.output,
      }, new Date(start))?.cost.total;
      usage.push({ turn, request, input: raw.input, cached, output: raw.output, tokens: raw.total, usd });
    }).catch(() => {});
    return stream;
  } };
  const store = new Store(":memory:");
  const git = new GitWorkspace(root);
  const app = createApp({ store, git, model, tracing });
  const sample: Sample = { texts: [], receipts: [], counts: [] };
  let taskID = "demo";
  let status = "failed", reason: string | undefined;
  let started = Date.now();
  const trace: string[] = [];
  let toolErrors = 0;
  globalThis.fetch = meter.fetch;
  try {
    if (q.mode === "group") {
      const decide = (provider?: PiModel) => routeGroupMessage(q.prompt, members, q.owner ?
        { ownerId: q.owner, status: "completed", topic: "文件导出测试用例表", recent: ["已列出正常导出和权限不足两种场景。"] } :
        undefined, provider);
      sample.route = tracing ? (await tracing.route(id, batch.name, model, decide)).route : await decide(model);
      status = sample.route.action === "clarify" ? "awaiting_user" : "completed";
    } else if (q.mode === "room") {
      let counter = 0;
      const post = async (url: string, payload: object) => {
        const res = await app.inject({ method: "POST", url, payload, headers: { host: "localhost", "idempotency-key": "flash-room-" + ++counter } });
        if (res.statusCode >= 300) throw new Error("GROUP_START_FAILED");
        return res.json();
      };
      const group = await post("/api/groups", { name: "模拟项目组", memberIDs: ["resume", "review"] });
      const route = await post("/api/groups/" + group.id + "/route", { message: q.prompt });
      sample.route = route;
      if (route.ownerId !== "resume" || !route.respondentIds?.includes("review")) throw new Error("GROUP_MEMBER_MISSING");
      taskID = (await post("/api/tasks", { groupID: group.id, mode: "resume", prompt: q.prompt })).id;
      const run = await post("/api/tasks/" + taskID + "/runs", { mentions: route.respondentIds, autoClaim: true, turnID: route.turnID });
      const deadline = Date.now() + 95_000;
      while (store.task(taskID).receipt?.runID !== run.id && Date.now() < deadline) await delay(30);
      const saved = store.task(taskID);
      status = saved.status;
      sample.receipt = saved.receipt;
      const events = store.events(taskID, 0).filter(e => e.runID === run.id);
      sample.texts = events.filter(e => e.type === "assistant").map(e => String(e.data.text)).slice(-1);
      sample.peer = events.find(e => e.type === "dot_answer" && e.data.from === "review" && e.data.status === "completed")?.data.answer;
    } else {
      const task: Task = { id: "demo", createdAt: new Date().toISOString(), mode: q.mode, prompt: q.prompt,
        dotID: q.mode === "inspect" ? "zhuma" : q.mode, repositoryID: null, baseCommitSha: null, allowedPaths: [],
        worktreePath: null, status: "created", writeAuthorized: false };
      if (q.mode === "inspect") {
        const path = demoRepo(root);
        if (q.project) {
          for (const [file, lines] of Object.entries(sourceFiles)) writeFileSync(join(path, file), lines.join("\n") + "\n");
          const gitArgs = { cwd: path, windowsHide: true };
          execFileSync("git", ["add", "--", ...Object.keys(sourceFiles)], gitArgs);
          execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "-c", "commit.gpgSign=false",
            "-c", "core.hooksPath=" + join(path, ".disabled-hooks"), "commit", "-qm", "Synthetic delivery flow"], gitArgs);
        }
        sample.sha = task.baseCommitSha = await git.resolveCommit({ path }, "HEAD");
        task.repositoryID = "demo";
        store.put("repository", { id: "demo", path, name: "Demo", defaultRef: "HEAD" });
      }
      if (q.mode === "resume") task.resumeInput = { projectName: "星港工单", projectSummary: "合成工单流转平台",
        period: "2025.01-2025.06", techStack: ["Java", "MySQL"], contribution: q.material ?? contribution, target: "后端开发" };
      store.saveTask(task);
      for (let i = 0; i < (q.drafts ?? 0); i++) {
        const draftID = i ? "draft-b" : "draft-a";
        store.event(task.id, draftID, "run_stopped", { status: "completed", receipt: {
          runID: draftID, conclusion: "已整理问答", citations: [], gaps: [],
          review: { draftID, summaryTitle: i ? "珊瑚二面" : "星港一面", summaryMarkdown: i ?
            "### 一、队列\n- 如何处理重复消息？" : "### 一、缓存\n- 如何设置过期时间？", quote: "", feedback: "合成问答", practice: "" },
        } });
      }
      await app.ready();
      started = Date.now();
      for (const [turn, answer] of [undefined, ...(q.turns ?? [])].entries()) {
        currentTurn = turn + 1;
        requestNumber = 0;
        if (tracing) tracing.turn = currentTurn;
        const res = await app.inject({ method: "POST", url: "/api/tasks/demo/runs", payload: answer ? { answer } : {},
          headers: { host: "localhost", "idempotency-key": "flash-turn-" + turn } });
        if (res.statusCode !== 202) throw new Error("START_FAILED");
        const { id } = res.json<Run>();
        const end = Date.now() + 95_000;
        while (store.task("demo").receipt?.runID !== id && Date.now() < end) await delay(30);
        const saved = store.task("demo");
        if (saved.receipt?.runID !== id) throw new Error("TIMEOUT");
        sample.receipt = saved.receipt;
        sample.receipts!.push(saved.receipt);
        sample.counts!.push(store.list("workspace_review").length);
        sample.texts!.push(saved.receipt.conclusion);
        status = saved.status;
        reason = store.require<Run>("run", id).reason;
        if (status !== "completed" && status !== "awaiting_user") break;
      }
      sample.writes = store.list("workspace_review").length;
      sample.saved = store.list<ReviewMemory>("workspace_review").map(({ id, title }) => ({ id, title }));
    }
  } catch (error) {
    status = "failed";
    reason = error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : "EVALUATION_ERROR";
  } finally {
    globalThis.fetch = originalFetch;
  }
  try {
    for (const event of store.events(taskID, 0)) {
      if (event.type !== "tool_finished") continue;
      trace.push(String(event.data.name));
      if (event.data.isError) ++toolErrors;
    }
    const elapsedMs = Date.now() - started;
    const checks = score(q, sample);
    const missing = Object.keys(checks).filter(key => !checks[key]);
    const requests = meter.requests;
    if (meter.capped) reason = "REQUEST_CAP";
    else if (!requests) reason ??= "NO_MODEL_CALL";
    else if (meter.statuses.length !== requests || meter.statuses.some(n => n !== 200)) reason = "PROVIDER_HTTP_ERROR";
    const passed = !missing.length && status === "completed" && !reason;
    const full = requests > 0 && usage.length === requests;
    const sum = (key: keyof typeof usage[number]) => full && usage.every(u => u[key] !== undefined)
      ? usage.reduce((n, u) => n + u[key]!, 0) : undefined;
    const goals = Object.keys(checks).length, matched = goals - missing.length;
    const traceID = tracing?.traceID;
    tracing?.score({ passed, goals, matched, requests, tools: trace.length });
    const result: Result & { traceID?: string } = { id, traceID, area: q.area, scope: "真实模型", passed,
      failure: passed ? undefined : [reason ?? status, ...missing].join(" · "),
      run: { status, expected: "completed", reason, requests, tools: trace.length, trace, toolErrors, goals,
        matched, tokens: sum("tokens"), input: sum("input"), cached: sum("cached"),
        elapsedMs, firstTextMs, usd: sum("usd") } };
    usage.sort((a,b) => a.turn - b.turn || a.request - b.request);
    console.log(JSON.stringify({ id, traceID, passed, reason, requests, elapsedMs, checks, http: meter.statuses, trace }));
    return { result, detail: { id, traceID, checks, usage, statuses: meter.statuses, feedback: [...feedback.values()], ...sample } };
  } finally {
    try { await app.close(); } finally { store.close(); }
  }
}

const root = await mkdtemp(join(tmpdir(), "dot-flash-"));
try {
  for (const q of selection) {
    const { result, detail } = await evaluate(q, provider, root);
    results.push(result);
    details.push(detail);
    if (detail.statuses.some(n => n === 401 || n === 403 || n === 429)) throw new Error("PROVIDER_UNAVAILABLE");
  }
  const snapshot = archive(results, {}, details);
  console.log(JSON.stringify({ report: snapshot.path, requests: total.requests, metrics: snapshot.metrics }));
  if (results.some(c => !c.passed)) process.exitCode = 1;
  if (archiveRepeat) {
    const trials = results.filter(c => critical.some(q => q.id === c.id));
    const extra = [];
    for (const round of [2, 3]) for (const q of critical) {
      const id = q.id + "-round-" + round;
      const { result, detail } = await evaluate(q, provider, root, archiveRepeat.identity, id);
      trials.push(result);
      extra.push(detail);
      if (detail.statuses.some(n => n === 401 || n === 403 || n === 429)) throw new Error("PROVIDER_UNAVAILABLE");
    }
    const stability = archiveRepeat(trials, {}, { first: snapshot.name, extra });
    console.log(JSON.stringify({ report: stability.path, requests: total.requests, metrics: stability.metrics }));
    if (trials.some(c => !c.passed)) process.exitCode = 1;
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
