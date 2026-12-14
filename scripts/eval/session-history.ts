// Exercise the HTTP -> Runtime -> Pi path, without reading user data or contacting a provider.
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { estimateContext } from "../../src/agents/session-context.js";
import { GitWorkspace } from "../../src/infra/git.js";
import { createApp } from "../../src/server.js";
import type { Task } from "../../src/types.js";
import { cacheProtocol } from "./cache-probe.js";
import { scriptedModel, withStore } from "./support.js";

const { values } = parseArgs({ options: { strict: { type: "boolean" }, pressure: { type: "boolean" } } });
const { questions } = cacheProtocol(["--long", "chat"]);
const source = questions[0] + "\nONLY-FIRST-TURN-R72A6C";
const prompts = [source, ...questions.slice(1), ...Array.from({ length: 40 }, (_, i) =>
  "只输出同一份清单中服务 " + (i + 7) + " 的项目编号，不要解释。")];
const modes = ["chat", "resume", "review", "inspect"] as const;
const reply = (turn: number) => values.pressure && turn > 1
  ? "第 " + turn + " 轮。" + "这里是合成的长回答。".repeat(210) + "结论 " + turn : "收到";

async function probe(mode: typeof modes[number]) {
  return withStore(async store => {
    const task: Task = { id: "probe", mode, dotID: mode === "inspect" ? "zhuma" : mode, prompt: source,
      createdAt: new Date().toISOString(), status: "created", writeAuthorized: false,
      repositoryID: null, worktreePath: null, baseCommitSha: null, allowedPaths: [] };
    store.saveTask(task);
    const rows: { turn: number; visible: boolean; appended: boolean; latest: boolean;
      usersIntact: boolean; toolsStable: boolean; messages: number; estimatedTokens: number }[] = [];
    let previous: string[] = [];
    let previousInstructions = "";
    let previousTools = "";
    let routes = 0;
    const model = scriptedModel(context => {
      const instructions = getCurrentSystemPrompt(context.messages);
      if (instructions.includes("给用户问题分类")) {
        routes++;
        return [{ type: "text", text: "conversation" }];
      }
      const messages = context.messages.filter(m => m.role !== "system").map(({ role, content }) => JSON.stringify([role, content]));
      const turn = rows.length + 1;
      const tools = JSON.stringify(getCurrentTools(context.messages));
      const toolsStable = turn === 1 || previousTools === tools;
      const usersIntact = prompts.slice(0, turn).every((prompt, i) => messages[2 * i] === JSON.stringify(["user", prompt]));
      const visible = context.messages.some(m => m.role === "user" && m.content === source);
      const latest = (turn === 1 || (messages.at(-3) === previous.at(-1) &&
        messages.at(-2) === JSON.stringify(["assistant", [{ type: "text", text: reply(turn - 1) }]]))) &&
        messages.at(-1) === JSON.stringify(["user", prompts[turn - 1]]);
      const appended = turn > 1 && latest && instructions === previousInstructions &&
        messages.length === previous.length + 2 && previous.every((item, index) => messages[index] === item);
      rows.push({ turn, visible, appended, latest, toolsStable, usersIntact,
        messages: messages.length, estimatedTokens: estimateContext(context.messages) });
      previous = messages;
      previousTools = tools;
      previousInstructions = instructions;
      return [{ type: "text", text: reply(turn) }];
    });
    const app = createApp({ store, git: new GitWorkspace(), model });
    try {
      for (const [i, answer] of prompts.entries()) {
        const response = await app.inject({ method: "POST", url: "/api/tasks/probe/runs",
          headers: { host: "localhost", "idempotency-key": "history-probe-" + i }, payload: i ? { answer } : {} });
        if (response.statusCode !== 202) throw new Error(mode + " not started at " + (i + 1));
        const runID = response.json().id;
        for (let n = 0; n < 500 && store.task(task.id).receipt?.runID !== runID; n++) await delay(5);
        const result = store.task(task.id);
        if (result.receipt?.runID !== runID || result.status !== "completed" || rows.length !== i + 1)
          throw new Error(mode + " did not complete with a single main request at " + (i + 1));
      }
      const compactions = Number(store.db.prepare(
        "SELECT count(*) AS n FROM timeline WHERE task=? AND json_extract(data,'$.type')='context_compacted'",
      ).get(task.id)?.n);
      const checkpoints = [10, 20, 50].map(turns => {
        const sample = rows.slice(0, turns);
        return { dot: task.dotID, turns, visible: sample.filter(r => r.visible).length,
          appended: sample.filter(r => r.appended).length, lastMessages: sample.at(-1)!.messages,
          estimatedTokens: sample.reduce((total, r) => total + r.estimatedTokens, 0) };
      });
      const restored = store.db.prepare("SELECT json_extract(data, '$.data') AS stats FROM timeline " +
        "WHERE task=? AND json_extract(data,'$.type')='history_restored' ORDER BY seq").all(task.id)
        .map(({ stats }) => JSON.parse(String(stats)));
      const bounded = restored.length === rows.length && restored.every(r => r.estimatedTokens <= r.limit);
      const passed = !compactions && bounded && rows.every((r, index) => {
        const changed = restored[index]?.excerptThrough !== restored[index - 1]?.excerptThrough;
        return r.latest && r.toolsStable && r.usersIntact && r.visible && r.messages === r.turn * 2 - 1 &&
          (!index || r.appended || (values.pressure && changed));
      }) && (!values.pressure || restored.some(r => r.excerptedReplies > 0));
      return { mode, passed, routes, compactions, firstMissing: rows.find(r => !r.visible)?.turn, checkpoints, rows, restored };
    } finally { await app.close(); }
  });
}

const results = [];
for (const mode of modes) results.push(await probe(mode));
const path = ".runtime/evals/session-history-" + Date.now() + ".json";
mkdirSync(".runtime/evals", { recursive: true });
writeFileSync(path, JSON.stringify({ protocol: values.pressure ? "pressure-v1" : "session-history-v1",
  model: "scripted", results }, null, 2) + "\n", { flag: "wx" });
console.table(results.flatMap(r => r.checkpoints));
console.log(path);
if (values.strict && results.some(r => !r.passed)) process.exitCode = 1;
