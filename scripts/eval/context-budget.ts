// Isolated CLI: no external model, Git checkout or user database. Fixed inputs, tool order and output charges.
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { estimateContext } from "../../src/agents/session-context.js";
import { Store } from "../../src/infra/db.js";
import { GitWorkspace } from "../../src/infra/git.js";
import { fixtureModel } from "../../src/infra/model.js";
import { createApp } from "../../src/server.js";
import type { Run, Task } from "../../src/types.js";
import { digest } from "../../src/utils.js";
import { assessContextMatrix } from "./context-check.js";

const scenarios = [
  { name: "two-files", files: 2, chars: 3200, repair: false },
  { name: "repair", files: 3, chars: 3250, repair: true },
  { name: "six-files", files: 6, chars: 3600, repair: true },
  { name: "eight-files", files: 8, chars: 4200, repair: true },
];
async function simulate(scenario: typeof scenarios[number], cap: number) {
  const store = new Store(":memory:");
  const task: Task = { id: "fixture", mode: "inspect", dotID: "zhuma", repositoryID: "repo",
    baseCommitSha: "a".repeat(40), prompt: "核对完整链路中的全部常量。仅查证合成模块 PROBE42 的实现，给出各文件末尾的原文取值。",
    allowedPaths: [], worktreePath: null, writeAuthorized: false, createdAt: new Date().toISOString(), status: "created" };
  store.put("repository", { id: "repo", name: "Demo", path: "mock", defaultRef: "HEAD" });
  store.saveTask(task);
  const git = new GitWorkspace();
  const files = Array.from({ length: scenario.files }, (_, i) => "src/module" + i + ".ts");
  const marker = (i: number) => "export const key" + i + " = " + (401 + i) + ";";
  git.readLines = async (_repo, commitSha, path, startLine, endLine) => {
    const text = ("// " + "x".repeat(Math.floor(scenario.chars / 80) - 4) + "\n").repeat(79) + marker(files.indexOf(path));
    return { path, commitSha, startLine, endLine, text, contentDigest: digest(text) };
  };
  let reads = 0, injected = false, feedbackVisible = false, questionKept = true, visible = 0;
  const model = fixtureModel(task);
  const app = createApp({ store, git, budgets: { researchMaxTokens: cap }, model: { ...model, async streamFn(m, context, opts) {
    const route = opts?.maxTokens === 32;
    const forced = (await opts?.onPayload?.({}, m) as { tool_choice?: { function?: { name?: string } } } | undefined)
      ?.tool_choice?.function?.name;
    const call = (name: string, args: ToolCall["arguments"]): AssistantMessage["content"] => [
      { type: "toolCall", id: name + "-" + reads + "-" + injected, name, arguments: args },
    ];
    let content: AssistantMessage["content"];
    if (route) content = [{ type: "text", text: "deep" }];
    else {
      questionKept &&= context.messages.some(message => message.role === "user" && JSON.stringify(message).includes("PROBE42"));
      const citations = new Map<string, string>();
      for (const msg of context.messages) {
        if (msg.role !== "toolResult" || msg.content[0]?.type !== "text") continue;
        if (msg.isError && msg.toolName === "record_evidence") feedbackVisible ||= msg.content[0].text.includes("claims");
        if (msg.toolName !== "read_repo_lines") continue;
        try {
          const item = JSON.parse(msg.content[0].text);
          if (item.evidenceID && item.text?.includes(marker(files.indexOf(item.path)))) citations.set(item.path, item.evidenceID);
        } catch { /* Malformed fragments do not count as accessible evidence. */ }
      }
      visible = citations.size;
      if (forced !== "record_evidence" && reads < files.length)
        content = call("read_repo_lines", { path: files[reads++], startLine: 1, endLine: 80 });
      else if (scenario.repair && !injected && reads === files.length) {
        injected = true;
        content = call("record_evidence", { claims: [{}] });
      } else if (questionKept && visible === files.length && (!scenario.repair || feedbackVisible))
        content = call("record_evidence", { claims: files.map((path, i) => ({
          conclusion: marker(i), evidenceIDs: [citations.get(path)!],
        })), gaps: [] });
      else content = [{ type: "text", text: "缺少原文或参数校验反馈。" }];
    }
    const reason = content[0]?.type === "toolCall" ? "toolUse" : "stop";
    const stream = createAssistantMessageEventStream();
    const input = estimateContext(context.messages), output = route ? 4 : 100;
    stream.push({ type: "done", reason, message: { role: "assistant", content, timestamp: Date.now(),
      api: m.api, provider: m.provider, model: m.id, stopReason: reason, usage: {
        input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      } } });
    return stream;
  } } });
  try {
    const response = await app.inject({ method: "POST", url: "/api/tasks/fixture/runs", payload: {},
      headers: { host: "localhost", "idempotency-key": "context-benchmark" } });
    if (response.statusCode !== 202) throw new Error("START_FAILED");
    const id = response.json().id;
    const until = Date.now() + 15_000;
    while (store.task(task.id).receipt?.runID !== id && Date.now() < until) await delay(10);
    const run = store.require<Run>("run", id);
    const receipt = store.task(task.id).receipt;
    if (!run.usage || !receipt || receipt.runID !== id) throw new Error("INCOMPLETE_BENCHMARK");
    const events = store.events(task.id, 0);
    const budget = events.find(e => e.type === "run_stopped")?.data.budget as { tokens: number; requests: number };
    if (budget?.tokens !== cap || budget.requests !== 12) throw new Error("UNEXPECTED_BUDGET");
    const success = run.status === "completed" && questionKept && files.every((path, i) =>
      receipt.claims?.some(c => c.conclusion === marker(i) && c.evidenceIDs.some(key =>
        receipt.citations.some(cite => cite.evidenceID === key && cite.path === path))));
    return { cap, scenario: scenario.name, success, visible, feedback: injected ? feedbackVisible : null, questionKept,
      compactions: events.filter(e => e.type === "context_compacted").length,
      requests: run.usage.requests, estimatedTokens: run.usage.totalTokens, reason: run.reason };
  } finally {
    await app.close();
    store.close();
  }
}

if (process.argv.slice(2).some(arg => arg !== "--strict")) throw new Error("UNKNOWN_OPTION");
if (process.env.PERSONAL_DOT_INSPECT_BUDGET_STRATEGY && process.env.PERSONAL_DOT_INSPECT_BUDGET_STRATEGY !== "adaptive")
  throw new Error("ADAPTIVE_STRATEGY_REQUIRED");
const results = [];
for (const cap of [24_000, 48_000, 96_000]) for (const scenario of scenarios)
  results.push(await simulate(scenario, cap));
console.table(results);
const report = ".runtime/evals/context-budget-" + Date.now() + ".json";
mkdirSync(".runtime/evals", { recursive: true });
const failures = assessContextMatrix(results);
writeFileSync(report, JSON.stringify({ version: 1, kind: "scripted", scenarios, results, failures }, null, 2));
console.log(report);
if (failures.length) {
  console.error(failures);
  if (process.argv.includes("--strict")) process.exitCode = 1;
}
