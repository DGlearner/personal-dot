// Explicit opt-in only. No user's repository or workspace DB. Traces contain metrics and IDs only.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createApp } from "../../src/server.js";
import { Store } from "../../src/infra/db.js";
import { GitWorkspace } from "../../src/infra/git.js";
import { configuredModel, configuredDotModels, type PiModel } from "../../src/infra/model.js";
import type { Run, Task } from "../../src/types.js";
import { demoRepo } from "../demo-repo.js";
import { createHash } from "node:crypto";
import { observeFirstText } from "../../src/infra/langfuse.js";
import { deepSeekUsage } from "../../src/infra/deepseek-usage.js";
import { startEvaluation } from "./archive.js";
import { evaluationTracing } from "./tracing.js";
import { demoPrompt, scoreDemo } from "./demo-judge.js";

const limit = Number(process.argv[2]);
if (!Number.isInteger(limit) || limit < 1 || limit > 6) throw new Error("Specify a request cap from 1 to 6");
const provider = configuredDotModels().get("zhuma") ?? configuredModel();
if (!provider) throw new Error("MODEL_CONFIG_INCOMPLETE");
const config = [provider.model.id, provider.model.api, provider.thinkingLevel, provider.model.contextWindow,
  createHash("sha256").update(provider.model.baseUrl).digest("hex").slice(0, 12), "limit=" + limit].join(" / ");
const archive = startEvaluation("live", config, process.argv.slice(3));
const id = "live-zhuma-literals";
const tracing = evaluationTracing({ ...archive.identity, id, dot: "zhuma", runner: "live" });
let requests = 0;
const send = globalThis.fetch;
const origin = new URL(provider.model.baseUrl).origin;
const cappedFetch: typeof fetch = async (input, init) => {
  if (requests >= limit) throw new Error("REQUEST_CAP");
  if (new URL(input instanceof Request ? input.url : String(input)).origin !== origin) throw new Error("INVALID_ORIGIN");
  ++requests;
  try {
    const response = await send(input, { ...init, redirect: "error" });
    console.log("request", requests, "HTTP", response.status);
    return response;
  } catch (error) {
    console.log("network", (error as { cause?: { code?: string } }).cause?.code ?? "unavailable");
    throw error;
  }
};
// Only record feedback from the synthetic evidence tool, never a full prompt.
const feedback = new Map<string, { isError: boolean; result: string }>();
const firstTextMs: number[] = [];
let cacheReports = 0;
const model: PiModel = { ...provider, async streamFn(m, context, options) {
  for (const message of context.messages) {
    if (message.role !== "toolResult" || message.toolName !== "record_evidence" || feedback.has(message.toolCallId)) continue;
    const result = message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("").slice(0, 1000);
    feedback.set(message.toolCallId, { isError: message.isError, result });
  }
  const start = performance.now();
  const original = await provider.streamFn(m, context, { ...options, fetch: cappedFetch, maxRetries: 0 });
  const stream = observeFirstText(original, () => firstTextMs.push(Math.round(performance.now() - start)));
  void stream.result().then(({ usage }) => {
    const raw = deepSeekUsage(usage);
    if (raw?.hit !== undefined || raw?.miss !== undefined || usage.cacheRead > 0) ++cacheReports;
  }).catch(() => {});
  return stream;
} };
const root = await mkdtemp(join(tmpdir(), "dot-synthetic-"));
const store = new Store(":memory:");
const git = new GitWorkspace(root);
const app = createApp({ store, git, model, tracing });
globalThis.fetch = cappedFetch;
try {
  const path = demoRepo(root);
  const baseCommitSha = await git.resolveCommit({ path }, "HEAD");
  store.put("repository", { id: "demo", path, name: "Demo", defaultRef: "HEAD" });
  const task: Task = { id: "demo", createdAt: new Date().toISOString(), mode: "inspect", dotID: "zhuma",
    repositoryID: "demo", baseCommitSha, allowedPaths: [], worktreePath: null, status: "created", writeAuthorized: false,
    prompt: demoPrompt };
  store.saveTask(task);
  const response = await app.inject({ method: "POST", url: "/api/tasks/demo/runs", payload: {},
    headers: { host: "localhost", "idempotency-key": "demo-live-run" } });
  if (response.statusCode !== 202) throw new Error("START_FAILED");
  const started = Date.now();
  while (Date.now() - started < 95_000 && !store.task(task.id).receipt) await delay(100);
  const { status, receipt } = store.task(task.id);
  const run = store.require<Run>("run", response.json().id);
  const matched = scoreDemo(receipt, baseCommitSha);
  const tools = store.events(task.id, 0).filter(e => e.type === "tool_finished");
  const usage = run.usage;
  const completeUsage = usage && requests > 0 && usage.reportedRequests === requests;
  const passed = matched.every(Boolean) && status === "completed";
  tracing?.score({ passed, goals: matched.length, matched: matched.filter(Boolean).length, requests, tools: tools.length });
  const traceID = tracing?.traceID;
  const snapshot = archive([{ id, traceID, area: "筑码源码查证", scope: "真实模型", passed,
    run: { status, expected: "completed", reason: run.reason, goals: matched.length, matched: matched.filter(Boolean).length,
      requests, firstTextMs, elapsedMs: Date.now() - started, tools: tools.length, trace: tools.map(t => String(t.data.name)),
      toolErrors: tools.filter(t => t.data.isError).length, tokens: completeUsage ? usage.totalTokens : undefined,
      input: completeUsage ? usage.input + usage.cacheRead + usage.cacheWrite : undefined,
      cached: completeUsage && cacheReports === requests ? usage.cacheRead : undefined } }],
    {}, { matched, cacheReports, reportedRequests: usage?.reportedRequests, evidenceFeedback: [...feedback.values()] });
  console.log(JSON.stringify({ snapshot, traceID, requests, status, reason: run.reason, elapsedMs: Date.now() - started,
    tokens: run.usage?.totalTokens, matched, steps: receipt?.taskPlan?.steps, gaps: receipt?.gaps,
    evidenceFeedback: [...feedback.values()], tools: store.events(task.id, 0)
      .filter(e => e.type === "tool_finished").map(e => [e.data.name, e.data.isError]) }));
  if (!passed) process.exitCode = 1;
} finally {
  globalThis.fetch = send;
  await app.close();
  store.close();
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
