import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { zhuma } from "../../src/agents/zhuma/index.js";
import { checkpointKind, type InvestigationCheckpoint } from "../../src/agents/zhuma/checkpoint.js";
import { Store } from "../../src/infra/db.js";
import type { GitWorkspace } from "../../src/infra/git.js";
import { createApp } from "../../src/server.js";
import type { Run } from "../../src/types.js";
import { demoPrompt, scoreDemo } from "./demo-judge.js";
import { scriptedModel, syntheticTask } from "./support.js";
import type { Result } from "./report.js";

export const restarts = ["plan", "partial", "digest", "scope"] as const;
type Restart = typeof restarts[number];

// Stop between persisted steps, without finishing the first run. Only the
// second run's model requests and tools are included in recovery costs.
async function interrupt(file: string, scenario: Restart, git: GitWorkspace, path: string, sha: string) {
  const store = new Store(file);
  try {
    const task = { ...syntheticTask("inspect", "demo"), prompt: demoPrompt, repositoryID: "demo", baseCommitSha: sha };
    const run: Run = { id: "first", taskID: task.id, createdAt: task.createdAt, status: "executing", configuration: "offline" };
    store.put("repository", { id: "demo", path, name: "Demo", defaultRef: "HEAD" });
    store.saveTask({ ...task, runID: run.id, status: "executing" });
    store.put("run", run);
    const prepared = await zhuma.prepare({ task, run, store, git, event() {}, signal: new AbortController().signal,
      requestModel: async () => { throw new Error("UNEXPECTED_PLANNER"); } });
    if (!("tools" in prepared)) throw new Error("PLAN_MISSING");
    if (scenario === "plan") return;
    const read = prepared.tools.find(t => t.name === "read_repo_lines")!;
    const part = (await read.execute("initial", { path: "answer.mjs", startLine: 1, endLine: 1 })).content[0]!;
    if (part.type !== "text") throw new Error("SOURCE_MISSING");
    const { evidenceID } = JSON.parse(part.text);
    await prepared.tools.find(t => t.name === "record_evidence")!.execute("record", { gaps: [],
      claims: [{ target: 1, support: "supported", evidenceIDs: [evidenceID], conclusion: '导出值为 "TODO personal-dot fixture"' }] });
    const checkpoint = store.require<InvestigationCheckpoint>(checkpointKind, task.id);
    if (!checkpoint.coverage || !evidenceID || checkpoint.coverage.findings.citations[0]?.evidenceID !== evidenceID)
      throw new Error("CLAIM_MISSING");
    if (scenario === "digest") {
      checkpoint.coverage.findings.citations[0]!.contentDigest = "invalid";
      store.put(checkpointKind, checkpoint);
    }
  } finally { store.close(); }
}

export async function recoveryCase(root: string, scenario: Restart, git: GitWorkspace, path: string, sha: string): Promise<Result> {
  const file = join(root, scenario + ".sqlite");
  await interrupt(file, scenario, git, path, sha);
  const store = new Store(file);
  const reject = scenario === "scope" || scenario === "digest";
  const files = scenario === "plan" ? ["answer.mjs", "answer.test.mjs"] : ["answer.test.mjs"];
  let requests = 0;
  const model = scriptedModel(context => {
    const id = "resume-" + ++requests;
    const refs = new Map<string, string>();
    for (const msg of context.messages) {
      if (msg.role !== "toolResult" || msg.isError || msg.toolName !== "read_repo_lines") continue;
      const part = msg.content[0];
      if (part?.type !== "text") continue;
      const read = JSON.parse(part.text);
      refs.set(read.path, read.evidenceID);
    }
    const next = files.find(name => !refs.has(name));
    if (next) return [{ type: "toolCall", id, name: "read_repo_lines", arguments: { path: next, startLine: 1, endLine: 10 } }];
    return [{ type: "toolCall", id, name: "record_evidence", arguments: { gaps: [], claims: files.map(name => ({
      target: name === "answer.mjs" ? 1 : 2, support: "supported", evidenceIDs: [refs.get(name)!],
      conclusion: name === "answer.mjs" ? '导出值为 "TODO personal-dot fixture"' : '期望值为 "Verified personal-dot fixture"',
    })) } }];
  });
  const app = createApp({ store, git, model });
  try {
    await app.ready();
    const interrupted = store.require<Run>("run", "first").reason === "RUN_INTERRUPTED" && requests === 0;
    const response = await app.inject({ method: "POST", url: "/api/tasks/demo/runs",
      payload: { answer: "继续", ...(scenario === "scope" ? { sourceOnly: "answer.mjs" } : {}) },
      headers: { host: "localhost", "idempotency-key": "eval-restart" } });
    if (response.statusCode !== 202) throw new Error("RESTART_FAILED");
    const { id } = response.json<Run>();
    const start = Date.now();
    while (Date.now() - start < 15_000 && store.task("demo").receipt?.runID !== id) await delay(10);
    const { status, receipt } = store.task("demo");
    const { reason } = store.require<Run>("run", id);
    const events = store.events("demo", 0).filter(e => e.type === "tool_finished");
    const trace = events.map(e => String(e.data.name));
    const matched = scoreDemo(receipt, sha).filter(Boolean).length;
    const toolErrors = events.filter(e => e.data.isError).length;
    const expected = reject ? "awaiting_user" : "completed";
    const passed = interrupted && receipt?.runID === id && status === expected && !toolErrors &&
      (reject ? reason === "EVIDENCE_REQUIRED" && !requests && !trace.length && !receipt.citations.length && !receipt.claims?.length
        : matched === 2 && receipt.taskPlan?.steps.length === 2 && receipt.taskPlan.steps.every(s => s.status === "completed") &&
          store.require<InvestigationCheckpoint>(checkpointKind, "demo").runID === id);
    return { id: "restart-" + scenario, area: "筑码断点续查", scope: "模拟模型", passed,
      failure: passed ? undefined : "恢复未达标，终态 " + status + "，请求 " + requests + " 次，命中 " + matched + " 个目标",
      run: { recovery: reject ? "reject" : "resume", expected, status, reason, requests, tools: events.length, toolErrors,
        submissions: trace.filter(name => name === "record_evidence").length, goals: 2, matched, trace } };
  } finally { await app.close(); store.close(); }
}
