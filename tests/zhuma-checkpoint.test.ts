import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import { demoRepo } from "../scripts/demo-repo.js";
import { zhuma } from "../src/agents/zhuma/index.js";
import { checkpointKind, type InvestigationCheckpoint } from "../src/agents/zhuma/checkpoint.js";
import { createApp } from "../src/server.js";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import { fixtureModel } from "../src/infra/model.js";
import type { Run, Task } from "../src/types.js";

for (const scenario of ["plan", "progress", "file-scope", "different-scope", "different-commit", "different-digest", "stale-run", "different-task", "ordinary"] as const) {
  test("筑码离线断点 · " + scenario, async () => {
    const root = await mkdtemp(join(tmpdir(), "zhuma-checkpoint-"));
    const dbPath = join(root, "state.sqlite");
    let store = new Store(dbPath);
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const git = new GitWorkspace(root);
      const path = demoRepo(root);
      const sha = await git.resolveCommit({ path }, "HEAD");
      const scoped = scenario === "file-scope";
      const original: Task = {
        id: "task", mode: "inspect", dotID: "zhuma", repositoryID: "repo", baseCommitSha: sha,
        prompt: "核对常量定义和测试预期", status: "created", createdAt: new Date().toISOString(),
        writeAuthorized: false, worktreePath: null, allowedPaths: [],
      };
      store.put("repository", { id: "repo", name: "Sample", path, defaultRef: "HEAD" });
      const run: Run = { id: "interrupted", taskID: original.id, status: "executing", createdAt: original.createdAt, configuration: "fixture" };
      const fixture = fixtureModel(original);
      const message = (content: AssistantMessage["content"]): AssistantMessage => ({
        role: "assistant", content, timestamp: Date.now(), api: fixture.model.api, provider: fixture.model.provider,
        model: fixture.model.id, stopReason: content[0]?.type === "toolCall" ? "toolUse" : "stop",
        usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      });
      store.put("run", run);
      store.saveTask({ ...original, status: "executing", runID: run.id });
      const prepared = await zhuma.prepare({
        task: original, run, store, git, signal: new AbortController().signal, event() {},
        sourceOnly: scoped ? "answer.mjs" : undefined,
        requestModel: async (_context, opts) => message([{ type: "text", text: opts.phase === "route"
          ? "multi" : JSON.stringify(["常量定义", "测试预期"]) }]),
      });
      assert.ok("tools" in prepared);
      if (scenario !== "plan") {
        const read = prepared.tools.find(tool => tool.name === "read_repo_lines")!;
        const result = await read.execute("read", { path: "answer.mjs", startLine: 1, endLine: 1 });
        const part = result.content[0]!;
        assert.equal(part.type, "text");
        const { evidenceID } = JSON.parse(part.text);
        const submit = prepared.tools.find(tool => tool.name === "record_evidence")!;
        await submit.execute("record", {
          claims: [{ ...(!scoped ? { target: 1 } : {}), conclusion: "已核实导出定义。", support: "supported", evidenceIDs: [evidenceID] }],
          gaps: [], nextChecks: [{ gap: "核对测试预期", symbol: "answer.mjs", evidenceID }],
          ...(!scoped ? { blockedTargets: [{ target: 2, reason: "中断前尚未定位测试" }] } : {}),
        });
      }
      const saved = store.require<InvestigationCheckpoint>(checkpointKind, original.id);
      assert.equal(saved.source.commitSha, sha);
      assert.equal((saved.coverage?.findings ?? saved.findings)?.claims?.length, scenario === "plan" ? 0 : 1);
      assert.doesNotMatch(JSON.stringify(saved), /TODO personal-dot fixture/);
      if (scenario === "stale-run")
        store.put(checkpointKind, { ...saved, runID: "old-run" });
      if (scenario === "different-digest") {
        const cite = saved.coverage!.findings.citations[0]!;
        cite.contentDigest = "bad-digest";
        store.put(checkpointKind, saved);
      }
      if (scenario === "different-task") {
        store.put("run", { ...run, id: "foreign-run", taskID: "another-task" });
        store.put(checkpointKind, { ...saved, runID: "foreign-run" });
      }
      if (scenario === "different-commit")
        store.saveTask({ ...store.task(original.id), baseCommitSha: "b".repeat(40) });
      store.close();
      store = new Store(dbPath);
      let calls = 0;
      const isolated = ["different-scope", "different-commit", "different-digest", "stale-run", "different-task"].includes(scenario);
      app = createApp({ store, git, model: {
        ...fixture,
        streamFn(_model, context, opts) {
          calls++;
          const input = JSON.stringify(context.messages);
          let reply: AssistantMessage;
          if (scenario === "ordinary") {
            assert.doesNotMatch(input, /investigationCheckpoint|中断前尚未定位测试|已核实导出定义/);
            reply = message([{ type: "text", text: opts?.maxTokens === 32 ? "conversation" : "你好。" }]);
          } else {
            assert.doesNotMatch(input, /调查已经完成/);
            assert.match(input, /核对常量定义和测试预期/);
            if (scenario !== "plan") {
              assert.match(input, /已核实导出定义/);
              assert.match(input, scoped ? /核对测试预期/ : /中断前尚未定位测试/);
            }
            const evidence = context.messages.flatMap(item => item.role === "toolResult" && !item.isError
              ? item.content.flatMap(part => part.type === "text" ? [JSON.parse(part.text)] : []) : []);
            const available = evidence.filter(item => item.evidenceID);
            const done = scenario === "plan" ? available.length === 2 : available.length === 1;
            const toolCall: Pick<ToolCall, "name" | "arguments"> = done ? {
              name: "record_evidence", arguments: {
                claims: available.map(item => ({
                  ...(!scoped ? { target: item.path === "answer.mjs" ? 1 : 2 } : {}),
                  conclusion: "已读取对应定义。", support: "supported", evidenceIDs: [item.evidenceID],
                })),
                gaps: scoped ? ["测试文件超出本轮范围"] : [],
              },
            } : {
              name: "read_repo_lines", arguments: {
                path: scoped || (scenario === "plan" && !available.length) ? "answer.mjs" : "answer.test.mjs", startLine: 1, endLine: 5,
              },
            };
            reply = message([{ type: "toolCall", id: "call-" + calls, ...toolCall }]);
          }
          const stream = createAssistantMessageEventStream();
          stream.push({ type: "done", reason: reply.stopReason === "toolUse" ? "toolUse" : "stop", message: reply });
          return stream;
        },
      } });
      await app.ready();
      assert.equal(calls, 0);
      assert.equal(store.task(original.id).status, "awaiting_user");
      assert.equal(store.task(original.id).runID, run.id);
      assert.equal(store.require<Run>("run", run.id).reason, "RUN_INTERRUPTED");
      const response = await app.inject({
        method: "POST", url: "/api/tasks/task/runs",
        payload: { answer: scenario === "ordinary" ? "你好" : "继续",
          ...(scoped || scenario === "different-scope" ? { sourceOnly: "answer.mjs" } : {}) },
        headers: { host: "localhost", "content-type": "application/json", "idempotency-key": "fixture-resume" },
      });
      assert.equal(response.statusCode, 202, response.body);
      const newRunID = response.json().id;
      let task = store.task(original.id);
      for (let i = 0; task.receipt?.runID !== newRunID && i < 400; i++) {
        await delay(10);
        task = store.task(original.id);
      }
      assert.ok(task.receipt);
      assert.equal(task.receipt.runID, newRunID);
      if (isolated) {
        assert.equal(calls, 0);
        assert.equal(task.status, "awaiting_user");
        assert.match(task.receipt.conclusion, /没有可恢复的进度/);
        assert.deepEqual(task.receipt.citations, []);
      } else if (scenario === "ordinary") {
        assert.equal(task.receipt.taskPlan, undefined);
        assert.equal(task.receipt.conclusion, "你好。");
        assert.equal(store.require<InvestigationCheckpoint>(checkpointKind, original.id).runID, run.id);
      } else if (scoped) {
        assert.equal(task.status, "completed");
        assert.equal(task.receipt.repositorySource?.readScope, "answer.mjs");
        assert.match(task.receipt.gaps.join(), /测试文件超出本轮范围/);
        assert.ok(task.receipt.claims?.some(claim => claim.conclusion === "已核实导出定义。"));
      } else {
        assert.equal(task.status, "completed");
        assert.deepEqual(task.receipt.taskPlan?.steps.map(step => step.status), ["completed", "completed"]);
        assert.deepEqual(task.receipt.citations.map(cite => cite.path), ["answer.mjs", "answer.test.mjs"]);
        assert.equal(calls, scenario === "plan" ? 3 : 2);
        assert.equal(store.require<InvestigationCheckpoint>(checkpointKind, original.id).runID, newRunID);
      }
    } finally {
      await app?.close();
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}
