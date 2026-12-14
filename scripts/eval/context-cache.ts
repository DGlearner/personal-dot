// Synthetic conversations, one HTTP request per turn. No workspace data.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { configuredModel, type PiModel } from "../../src/infra/model.js";
import { Store } from "../../src/infra/db.js";
import { GitWorkspace } from "../../src/infra/git.js";
import { createApp } from "../../src/server.js";
import type { Task } from "../../src/types.js";
import { requestMeter } from "./flash-suite.js";
import { deepSeekUsage } from "../../src/infra/deepseek-usage.js";
import { sourceIdentity } from "./archive.js";
import { evaluationTracing } from "./tracing.js";
import { cacheProtocol, summarizeCache } from "./cache-probe.js";

const { modes, questions, expected, long, requestLimit } = cacheProtocol(process.argv.slice(2));
const source = configuredModel({ ...process.env, PERSONAL_DOT_MODEL: "deepseek-v4-flash" });
if (!source || new URL(source.model.baseUrl).origin !== "https://api.deepseek.com" ||
    source.model.api !== "openai-completions") throw new Error("FLASH_CONFIG_REQUIRED");
const meter = requestMeter(requestLimit, fetch);
const batch = { ...sourceIdentity(), name: "context-cache-" + Date.now() };
type MeteredTurn = { input: number; hit: number; output: number; appended: boolean; sourceVisible?: boolean };
const report: (MeteredTurn & { mode: string; turn: number; passed: boolean; traceID?: string; acknowledgement?: string })[] = [];
for (const mode of modes) {
  const store = new Store(":memory:");
  // An existing draft belongs to an earlier conversation. Keep the service
  // list out of task.prompt in that case, or it appears twice on turn one.
  const task: Task = { id: "demo", createdAt: new Date().toISOString(), mode, dotID: mode,
    prompt: mode === "review" ? "整理这份面试问答。" : questions[0]!,
    repositoryID: null, baseCommitSha: null, allowedPaths: [], worktreePath: null,
    status: mode === "review" ? "completed" : "created", writeAuthorized: false };
  store.saveTask(task);
  if (mode === "review") store.event(task.id, "draft", "run_stopped", { status: "completed", receipt: {
    runID: "draft", conclusion: "已整理问答", citations: [], gaps: [],
    review: { draftID: "draft", summaryTitle: "星港一面", summaryMarkdown: "### 一、缓存", quote: "", feedback: "合成问答", practice: "" },
  } });
  const salt = randomUUID();
  const stats: MeteredTurn[] = [];
  let previous: unknown[] = [];
  let turnIndex = 0;
  const model: PiModel = { ...source, async streamFn(m, context, options) {
    const stream = await source.streamFn(m, context, { ...options, maxRetries: 0, fetch: async (url, init) => {
      if (stats.length !== turnIndex) throw new Error("ONE_REQUEST_PER_TURN");
      const body = JSON.parse(String(init?.body));
      // Isolate the message prefix across runs without changing it between turns.
      if (body.messages[0]?.role !== "system") throw new Error("SYSTEM_REQUIRED");
      body.messages[0].content = "模拟会话 " + salt + "\n" + body.messages[0].content;
      const appended = previous.length > 0 && JSON.stringify(body.messages.slice(0, previous.length)) === JSON.stringify(previous);
      previous = body.messages;
      const sourceVisible = turnIndex > 0 ? JSON.stringify(body.messages).includes(expected[turnIndex]!) : undefined;
      stats.push({ input: 0, hit: 0, output: 0, appended, sourceVisible });
      return meter.fetch(url, { ...init, body: JSON.stringify(body) });
    } });
    void stream.result().then(message => {
      const raw = deepSeekUsage(message.usage);
      const hit = raw?.hit ?? (raw?.miss !== undefined ? raw.input - raw.miss : undefined);
      if (raw && hit !== undefined) Object.assign(stats.at(-1)!, { input: raw.input, hit, output: raw.output });
    }).catch(() => {});
    return stream;
  } };
  const tracing = evaluationTracing({ ...batch, id: (long ? "long-" : "cache-") + mode, dot: mode, runner: "cache" });
  const app = createApp({ store, git: new GitWorkspace(), model, tracing });
  try {
    for (const [turn, question] of questions.entries()) {
      turnIndex = turn;
      if (tracing) tracing.turn = turn + 1;
      if (mode === "review" && turn === 1) store.put("workspace_review_title", { id: "draft", title: "星港技术一面" });
      const res = await app.inject({ method: "POST", url: "/api/tasks/demo/runs",
        payload: turn || mode === "review" ? { answer: question } : {},
        headers: { host: "localhost", "idempotency-key": "cache-demo-" + turn } });
      if (res.statusCode !== 202) throw new Error("START_FAILED");
      const end = Date.now() + 60_000;
      while (store.task(task.id).receipt?.runID !== res.json().id && Date.now() < end) await delay(30);
      const saved = store.task(task.id);
      if (stats.length !== turn + 1 || !stats[turn]?.input || saved.receipt?.runID !== res.json().id)
        throw new Error("INCOMPLETE_PROBE " + JSON.stringify({ status: saved.status, http: meter.statuses, requests: meter.requests }));
      const passed = saved.status === "completed" && saved.receipt?.conclusion.trim() === expected[turn];
      const entry = { mode, traceID: tracing?.traceID, turn: turn + 1, ...stats[turn], passed,
        ...(turn === 0 ? { acknowledgement: saved.receipt?.conclusion.slice(0, 30) } : {}) };
      report.push(entry);
      console.log(entry);
      if (turn + 1 < questions.length) await delay(2000);
    }
    const matched = report.filter(r => r.mode === mode && r.passed).length;
    tracing?.score({ passed: matched === questions.length, goals: questions.length, matched, requests: stats.length,
      tools: store.events(task.id, 0).filter(e => e.type === "tool_finished").length });
  } finally {
    await app.close();
    store.close();
  }
}
const file = ".runtime/evals/" + batch.name + ".json";
mkdirSync(".runtime/evals", { recursive: true });
const summary = summarizeCache(report);
console.table(summary);
writeFileSync(file, JSON.stringify({ version: long ? 3 : 2, ...batch, model: source.model.id,
  thinking: source.thinkingLevel, summary, report }, null, 2), { flag: "wx" });
console.log(file);
if (!report.every(row => row.passed)) process.exitCode = 1;
