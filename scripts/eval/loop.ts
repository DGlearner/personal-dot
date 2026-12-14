import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { demoRepo } from "../demo-repo.js";
import { createApp } from "../../src/server.js";
import { GitWorkspace } from "../../src/infra/git.js";
import { scriptedModel, syntheticTask, withStore } from "./support.js";
import type { Result, RunSample } from "./report.js";
import type { Run } from "../../src/types.js";
import type { ToolCall } from "@earendil-works/pi-ai";
import { demoPrompt, scoreDemo } from "./demo-judge.js";
import { recoveryCase, restarts } from "./recovery.js";

const scenarios = ["happy", "wrong-file", "wrong-value", "repeat", "rephrase", "blocked"] as const;
type Scenario = typeof scenarios[number];

async function exercise(scenario: Scenario, git: GitWorkspace, path: string, sha: string): Promise<Result> {
  return withStore(async store => {
    const task = syntheticTask("inspect", "demo");
    task.prompt = demoPrompt;
    task.repositoryID = "demo";
    task.baseCommitSha = sha;
    store.put("repository", { id: "demo", path, name: "Demo", defaultRef: "HEAD" });
    store.saveTask(task);
    let requests = 0, submissions = 0;
    const refs = new Map<string, string>();
    const model = scriptedModel(context => {
      ++requests;
      const call = (name: string, args: ToolCall["arguments"]) =>
        [{ type: "toolCall" as const, id: "step-" + requests, name, arguments: args }];
      for (const message of context.messages) {
        if (message.role !== "toolResult" || message.isError) continue;
        for (const part of message.content) {
          if (part.type !== "text") continue;
          const data = JSON.parse(part.text);
          for (const item of data.evidence ?? [data]) if (item.evidenceID) refs.set(item.path, item.evidenceID);
        }
      }
      if (requests === 1) return call("find_repo_evidence", { queries: ["answer", "assert.equal"] });
      for (const file of ["answer.mjs", "answer.test.mjs"]) {
        if (!refs.has(file)) return call("read_repo_lines", { path: file, startLine: 1, endLine: 10 });
      }
      const first = ++submissions === 1;
      const claims = first ? [{ target: 1, support: "supported", conclusion: '导出值为 "TODO personal-dot fixture"',
        evidenceIDs: [refs.get("answer.mjs")!] }] : [];
      if (scenario === "blocked") return call("record_evidence", { claims, gaps: [],
        blockedTargets: [{ target: 2, reason: "模拟缺少断言证据" }] });
      const wrong = scenario === "repeat" || scenario === "rephrase" || (first && scenario === "wrong-value");
      const prefix = scenario === "rephrase" ? "第" + submissions + "次核对，" : "";
      claims.push({ target: 2, support: "supported", conclusion: prefix +
        (wrong ? '期望值为 "wrong"' : '期望值为 "Verified personal-dot fixture"'),
        evidenceIDs: [refs.get(first && scenario === "wrong-file" ? "answer.mjs" : "answer.test.mjs")!] });
      return call("record_evidence", { claims, gaps: [] });
    });
    const app = createApp({ store, git, model });
    try {
      const response = await app.inject({ method: "POST", url: "/api/tasks/demo/runs", payload: {},
        headers: { host: "localhost", "idempotency-key": "eval-loop" } });
      if (response.statusCode !== 202) throw new Error("START_FAILED");
      const start = Date.now();
      while (Date.now() - start < 15_000 && !store.task(task.id).receipt) await delay(10);
      const { status, receipt } = store.task(task.id);
      const { reason } = store.require<Run>("run", response.json().id);
      const events = store.events(task.id, 0).filter(e => e.type === "tool_finished");
      const pause = ["repeat", "rephrase", "blocked"].includes(scenario);
      const expected = pause ? "awaiting_user" : "completed";
      const matches = scoreDemo(receipt, sha).map((match, index) =>
        match && receipt?.taskPlan?.steps[index]?.status === "completed");
      const run: RunSample = { status, expected, reason, requests, tools: events.length, goals: 2,
        submissions, matched: matches.filter(Boolean).length, toolErrors: events.filter(e => e.data.isError).length,
        trace: events.map(e => String(e.data.name)) };
      // Pausing after burning the whole budget is not a successful stop.
      const passed = status === expected && matches[0] === true && Boolean(matches[1]) === !pause &&
        !receipt?.conclusion.includes('"wrong"') && !run.toolErrors &&
        (!pause || (receipt?.taskPlan?.steps[1]?.status === "blocked" && reason === "EVIDENCE_REQUIRED" && submissions <= 2));
      return { id: "loop-" + scenario, scope: "模拟模型", area: "筑码 ReAct 循环", passed, run,
        failure: passed ? undefined : "期望 " + expected + "，实际 " + status + "，" + (reason ?? "目标未达标") + "，提交 " + submissions + " 次" };
    } finally { await app.close(); }
  });
}

export async function loopCases() {
  const root = await mkdtemp(join(tmpdir(), "dot-loop-"));
  try {
    const git = new GitWorkspace(root);
    const path = demoRepo(root);
    const sha = await git.resolveCommit({ path }, "HEAD");
    const results: Result[] = [];
    for (const scenario of scenarios) results.push(await exercise(scenario, git, path, sha));
    for (const scenario of restarts) results.push(await recoveryCase(root, scenario, git, path, sha));
    return results;
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 4 }); }
}
