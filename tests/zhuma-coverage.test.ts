import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import { demoRepo } from "../scripts/demo-repo.js";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import { fixtureModel } from "../src/infra/model.js";
import { createApp } from "../src/server.js";
import type { Run, Task } from "../src/types.js";

const goals = ["导出常量定义", "断言期望值"];

for (const scenario of ["cross-file", "budget", "empty", "blocked", "invalid-plan", "text-only"] as const) {
  test("筑码多目标查证 · " + scenario, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "zhuma-coverage-"));
    const store = new Store(":memory:");
    const git = new GitWorkspace(root);
    const fixture = fixtureModel({} as Task);
    let calls = 0;
    let lookup = 0;
    let followUp = false;
    const app = createApp({ store, git, model: {
      ...fixture,
      streamFn(model, context, options) {
        ++calls;
        const tools = (name: string, args: ToolCall["arguments"]): AssistantMessage["content"] =>
          [{ type: "toolCall", id: randomUUID(), name, arguments: args }];
        let tokens = 500;
        let content: AssistantMessage["content"];
        if (options?.maxTokens === 32) {
          content = [{ type: "text", text: followUp ? "deep" : "multi" }];
          tokens = 120;
        } else if (options?.maxTokens === 256) {
          content = [{ type: "text", text: JSON.stringify(scenario === "invalid-plan" ? goals.slice(0, 1) : goals) }];
          tokens = 180;
        } else {
          const results = context.messages.flatMap(message => message.role === "toolResult" && !message.isError
            ? message.content.flatMap(part => {
              if (part.type !== "text") return [];
              const value = JSON.parse(part.text);
              return value.evidence ?? (value.evidenceID ? [value] : []);
            }) : []);
          const evidenceFor = (path: string) => results.find(item => item.path === path)?.evidenceID;
          if (scenario === "empty") {
            content = tools("search_repo", { query: "missing-" + (++lookup) });
          } else if (followUp) {
            assert.match(JSON.stringify(context.messages), /断言期望值/);
            content = evidenceFor("answer.test.mjs")
              ? tools("record_evidence", { claims: [{ conclusion: "测试断言更新后的常量。", evidenceIDs: [evidenceFor("answer.test.mjs")] }], gaps: [] })
              : tools("read_repo_lines", { path: "answer.test.mjs", startLine: 1, endLine: 5 });
          } else if (++lookup === 1) {
            content = tools("read_repo_lines", { path: "answer.mjs", startLine: 1, endLine: 1 });
          } else if (scenario === "text-only") {
            if (lookup === 3) {
              const payload = options?.onPayload?.({}, model);
              assert.ok(payload);
              assert.match(JSON.stringify(context.messages), /逐项核对/);
            }
            content = [{ type: "text", text: "只读到了导出常量。" }];
          } else if (lookup === 2) {
            content = tools("record_evidence", {
              claims: [{ conclusion: "当前常量是演示值。", support: "supported", evidenceIDs: [evidenceFor("answer.mjs")], target: 1 }],
              gaps: [],
              ...(scenario === "blocked" ? { blockedTargets: [{ target: 2, reason: "当前读取范围没有测试正文" }] } : {}),
            });
            if (scenario === "budget") tokens = 24_000;
          } else if (!evidenceFor("answer.test.mjs")) {
            content = tools("read_repo_lines", { path: "answer.test.mjs", startLine: 1, endLine: 5 });
          } else {
            content = tools("record_evidence", {
              claims: [{ conclusion: "测试断言更新后的常量。", support: "supported",
                evidenceIDs: [evidenceFor("answer.test.mjs")], target: 2 }],
              gaps: [],
            });
          }
        }
        const reason = content[0]?.type === "toolCall" ? "toolUse" : "stop";
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason, message: {
          role: "assistant", content, timestamp: Date.now(), api: model.api, provider: model.provider,
          model: model.id, stopReason: reason,
          usage: { input: tokens - 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: tokens,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        } });
        return stream;
      },
    } });
    try {
      const path = demoRepo(root);
      const baseCommitSha = await git.resolveCommit({ path }, "HEAD");
      store.put("repository", { id: "repo", path, name: "Sample", defaultRef: "HEAD" });
      const task: Task = {
        id: "coverage", mode: "inspect", dotID: "zhuma", repositoryID: "repo", baseCommitSha,
        prompt: "这个导出常量是什么值？测试断言期望什么值？",
        status: "created", createdAt: new Date().toISOString(), writeAuthorized: false, allowedPaths: [], worktreePath: null,
      };
      store.saveTask(task);
      async function run(answer?: string) {
        const response = await app.inject({
          method: "POST", url: "/api/tasks/coverage/runs", payload: answer ? { answer } : {},
          headers: { host: "localhost", "content-type": "application/json", "idempotency-key": randomUUID() },
        });
        assert.equal(response.statusCode, 202, response.body);
        const { id } = response.json() as Run;
        for (let i = 0; i < 400; i++) {
          const saved = store.task(task.id);
          if (saved.runID === id && saved.receipt?.runID === id) return saved;
          await delay(15);
        }
        throw new Error("查证未结束");
      }
      const saved = await run();
      const updates = store.events(task.id, 0).filter(event => event.type === "task_plan_updated");
      if (scenario === "invalid-plan") {
        assert.equal(updates.length, 0);
        assert.equal(saved.receipt?.taskPlan, undefined);
      } else {
        assert.deepEqual(saved.receipt?.taskPlan?.steps.map(step => step.objective), goals);
        assert.deepEqual(updates.at(-1)?.data, saved.receipt?.taskPlan);
      }
      const result = store.require<Run>("run", saved.runID!);
      t.diagnostic(JSON.stringify({ fixture: true, calls, tokens: result.usage?.totalTokens, status: saved.status }));
      if (scenario === "invalid-plan") {
        assert.equal(calls, 2);
        assert.equal(saved.status, "awaiting_user");
        assert.match(saved.receipt!.gaps.join(" "), /查证目标/);
        return;
      }
      if (scenario === "text-only") {
        assert.equal(saved.status, "awaiting_user");
        assert.equal(calls, 5);
        assert.equal(saved.receipt!.claims, undefined);
        assert.deepEqual(saved.receipt!.citations.map(({ path }) => path), ["answer.mjs"]);
        assert.match(saved.receipt!.gaps.join(" "), /导出常量定义.*断言期望值/);
        return;
      }
      if (scenario === "cross-file") {
        assert.deepEqual(saved.receipt?.taskPlan?.steps.map(step => step.status), ["completed", "completed"]);
        assert.equal(saved.status, "completed");
        assert.equal(calls, 6);
        assert.equal(result.usage?.totalTokens, 2300);
        assert.deepEqual(saved.receipt!.claims?.map(({ conclusion }) => conclusion), ["当前常量是演示值。", "测试断言更新后的常量。"]);
        assert.deepEqual(saved.receipt!.citations.map(({ path }) => path), ["answer.mjs", "answer.test.mjs"]);
        assert.deepEqual(saved.receipt!.gaps, []);
      } else {
        assert.equal(saved.status, "awaiting_user");
        assert.equal(calls, 4);
        if (scenario === "empty") {
          assert.deepEqual(saved.receipt!.citations, []);
          assert.match(saved.receipt!.gaps.join(" "), /导出常量定义/);
        } else {
          assert.deepEqual(saved.receipt!.citations.map(({ path }) => path), ["answer.mjs"]);
          assert.equal(saved.receipt!.claims?.length, 1);
        }
        assert.match(saved.receipt!.gaps.join(" "), /断言期望值/);
        if (scenario === "budget") assert.equal(result.reason, "BUDGET_EXHAUSTED");
        if (scenario === "blocked") {
          assert.deepEqual(saved.receipt?.taskPlan?.steps.map(step => step.status), ["completed", "blocked"]);
          assert.match(saved.receipt!.taskPlan!.steps[1]!.reason!, /当前读取范围没有测试正文/);
          assert.match(saved.receipt!.gaps.join(" "), /当前读取范围没有测试正文/);
          followUp = true;
          const before = calls;
          const resumed = await run("继续查上一轮剩下的部分");
          assert.equal(resumed.status, "completed");
          assert.equal(resumed.receipt!.citations[0]?.commitSha, baseCommitSha);
          assert.equal(resumed.receipt!.citations[0]?.path, "answer.test.mjs");
          assert.equal(calls - before, 3);
          assert.equal(store.require<Run>("run", resumed.runID!).usage?.totalTokens, 1120);
        }
      }
    } finally {
      await app.close();
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}
