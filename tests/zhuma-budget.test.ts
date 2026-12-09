import assert from "node:assert/strict";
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
import { inspectExecutionPolicy } from "../src/agents/zhuma/execution-policy.js";

test("brief inspection expands once only after it has evidence and a concrete pending check", () => {
  let evidence = false;
  let checks: string[] = [];
  const promoted: { tokens: number; requests: number }[] = [];
  const policy = inspectExecutionPolicy("run", true, false, true, () => evidence,
    () => ({ runID: "run", conclusion: "", citations: [], gaps: [] }), {
      strategy: "adaptive", nextChecks: () => checks,
      raiseBudget(limits) { promoted.push(limits); return promoted.length === 1; },
    });
  const request = policy.request!;
  assert.equal(request({ remainingTokens: 24_000, remainingRequests: 8, remainingTools: 16, plannedInput: 500, tokenLimit: 24_000 }).tool,
    "find_repo_evidence");
  evidence = true;
  assert.equal(request({ remainingTokens: 22_000, remainingRequests: 7, remainingTools: 15, plannedInput: 500, tokenLimit: 24_000 }).phase,
    "summary");
  assert.equal(promoted.length, 0);
  checks = ["核对下一步调用 writeDraft"];
  assert.equal(policy.finishTurn?.("", 6, 14), "continue");
  const expanded = request({ remainingTokens: 21_000, remainingRequests: 6, remainingTools: 14, plannedInput: 700, tokenLimit: 24_000 });
  assert.equal(expanded.phase, "evidence");
  assert.equal(expanded.tokenAllowance, 40_000);
  request({ remainingTokens: 9_000, remainingRequests: 2, remainingTools: 10, plannedInput: 2_000, tokenLimit: 48_000 });
  assert.deepEqual(promoted, [{ tokens: 48_000, requests: 12 }]);
});

const scenarios = [
  { name: "简写组件题", question: "fixture作用", behavior: "brief", requests: 3, tokens: 1940, status: "completed", reason: undefined },
  { name: "简查有待证实环节时累计升档并补读源码", question: "fixture作用", behavior: "briefPromotion", requests: 5, tokens: 3700, status: "completed", reason: undefined },
  { name: "组件查证零证据时拒绝无依据的文本结论", question: "未知组件作用", behavior: "noEvidence", requests: 3, tokens: 1940, status: "awaiting_user", reason: "EVIDENCE_REQUIRED" },
  { name: "普通咨询可直接回复", question: "你好，你可以帮我做什么？", behavior: "conversation", requests: 2, tokens: 1060, status: "completed", reason: undefined },
  { name: "非固定句式的组件题", question: "为什么项目需要 fixture？", behavior: "routed", requests: 3, tokens: 1940, status: "completed", reason: undefined },
  { name: "项目亮点查证", question: "项目有哪些亮点吗", behavior: "highlights", requests: 3, tokens: 1940, status: "completed", reason: undefined },
  { name: "长会话中的上文追问", question: "刚才提到的第一个常量如何定义？", behavior: "history", requests: 3, tokens: 4420, status: "completed", reason: undefined },
  { name: "跨文件查证接近预算", question: "结合实现与测试查证 fixture 的行为", behavior: "deep", requests: 4, tokens: 18180, status: "completed", reason: undefined },
  { name: "服务商末次计量超出估算但已生成结论", question: "结合实现与测试查证 fixture 的行为", behavior: "overrun", requests: 4, tokens: 26180, status: "completed", reason: undefined },
  { name: "剩余预算不足以再发请求", question: "结合实现与测试查证 fixture 的行为", behavior: "preflight", requests: 2, tokens: 24000, status: "awaiting_user", reason: "BUDGET_EXHAUSTED" },
  { name: "显式深查的服务商超报停止后续请求", question: "请梳理 fixture 从入口走到输出的完整链路", behavior: "deepLimit", requests: 3, tokens: 49060, status: "awaiting_user", reason: "BUDGET_EXHAUSTED" },
  { name: "搜索批次达到工具限制前为结构化结论留出最后一次工具调用", question: "结合实现与测试查证 fixture 的行为", behavior: "toolReserve", requests: 3, tokens: 1940, status: "completed", reason: undefined },
  { name: "同一关键词连续查空时暂停", question: "请查模块入口和代码位置", behavior: "repeat", requests: 3, tokens: 1940, status: "awaiting_user", reason: "USER_REQUIRED" },
  { name: "不同关键词连续查空时暂停", question: "请查模块入口和代码位置", behavior: "requests", requests: 3, tokens: 1940, status: "awaiting_user", reason: "USER_REQUIRED" },
] as const;

for (const scenario of scenarios) {
  test("筑码预算 · " + scenario.name, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "personal-dot-budget-"));
    const store = new Store(join(directory, "sessions.sqlite"));
    const fixture = fixtureModel({} as Task);
    let calls = 0;
    const app = createApp({
      store, git: new GitWorkspace(), model: {
        ...fixture,
        async streamFn(model, context, options) {
          const request = ++calls;
          const payload = await options?.onPayload?.({}, model) as
            { tool_choice?: { function?: { name?: string } } } | undefined;
          const forced = payload?.tool_choice?.function?.name;
          const toolCall = (name: string, args: ToolCall["arguments"]): AssistantMessage["content"] =>
            [{ type: "toolCall", id: "tool-" + request, name, arguments: args }];
          let content: AssistantMessage["content"];
          let tokens = 880;
          const routing = options?.maxTokens === 32;
          const { behavior } = scenario;
          if (behavior === "highlights" && !routing) {
            assert.match(JSON.stringify(context.messages), /解决的问题、如何实现以及带来的价值/);
          }
          if (routing) {
            assert.doesNotMatch(JSON.stringify(context.messages), /HISTORY_SOURCE/);
            const route = behavior === "highlights" ? "highlights"
              : behavior === "conversation" ? "conversation"
              : ["brief", "briefPromotion", "routed", "noEvidence"].includes(behavior) ? "brief" : "deep";
            content = [{ type: "text", text: route }];
            tokens = 180;
          } else if (behavior === "repeat" || behavior === "requests") {
            content = toolCall("search_repo", { query: behavior === "repeat" ? "missing" : "missing-" + request });
          } else if (forced === "find_repo_evidence" && ["brief", "briefPromotion", "routed", "noEvidence"].includes(behavior)) {
            content = toolCall("find_repo_evidence", { query: behavior === "noEvidence" ? "missing-component" : "fixture" });
          } else if (behavior === "noEvidence") {
            const result = context.messages.find((message) => message.role === "toolResult");
            const part = result?.content[0];
            assert.ok(part?.type === "text");
            assert.deepEqual(JSON.parse(part.text).evidence, []);
            content = [{ type: "text", text: "这个组件负责调度所有任务。" }];
          } else if (behavior === "conversation") {
            content = [{ type: "text", text: "你好，我可以帮你查证项目源码。" }];
          } else {
            const evidence = context.messages.flatMap((message) => {
              if (message.role !== "toolResult" || message.isError) return [];
              return message.content.flatMap((part) => {
                if (part.type !== "text") return [];
                const value = JSON.parse(part.text);
                return value.evidence ?? (value.evidenceID ? [value] : []);
              });
            });
            if (behavior === "toolReserve" && request === 2) {
              content = Array.from({ length: 18 }, (_, i) => ({
                type: "toolCall", id: "batch-" + i, name: "read_repo_lines",
                arguments: { path: "answer.mjs", startLine: 1, endLine: i + 1 },
              }));
            } else if (forced === "record_evidence" || ((behavior === "history" || behavior === "highlights") && evidence.length) ||
                (behavior === "briefPromotion" && request === 5)) {
              assert.ok(evidence.length, "summary has source evidence");
              content = toolCall("record_evidence", {
                claims: [{ conclusion: "演示常量用于工作台验收。", evidenceIDs: evidence.slice(0, 8).map(({ evidenceID }: { evidenceID: string }) => evidenceID) }],
                gaps: behavior === "toolReserve" ? ["未核对测试入口，下一步查看 answer.test.mjs。"] : [],
                ...(behavior === "briefPromotion" && request === 3
                  ? { nextChecks: [{ gap: "还需核对测试引用的实现", symbol: "answer.mjs", evidenceID: evidence.find(({ path }: { path: string }) => path === "answer.mjs")?.evidenceID }] }
                  : {}),
              });
              if (behavior === "overrun") tokens = 10_000;
              if (behavior === "deep") tokens = 2_000;
              if (behavior === "history") tokens = 2_120;
            } else {
              const path = behavior === "briefPromotion" || !evidence.length ? "answer.mjs" : "answer.test.mjs";
              content = toolCall("read_repo_lines", { path, startLine: 1, endLine: 10 });
              if (behavior === "deep" || behavior === "overrun") tokens = 8_000;
              if (behavior === "preflight") tokens = 23_820;
              if (behavior === "deepLimit" && evidence.length) tokens = 48_000;
              if (behavior === "history") {
                assert.match(JSON.stringify(context.messages), /HISTORY_SOURCE/);
                tokens = 2_120;
              }
            }
          }
          const reason = content.some(({ type }) => type === "toolCall") ? "toolUse" : "stop";
          const stream = createAssistantMessageEventStream();
          const output = routing ? 4 : 40;
          const cacheRead = request > 1 ? 256 : 0;
          stream.push({ type: "done", reason, message: {
            role: "assistant", content, timestamp: Date.now(), api: model.api, provider: model.provider,
            model: model.id, stopReason: reason,
            usage: {
              input: tokens - output - cacheRead, output, cacheRead, cacheWrite: 0, totalTokens: tokens,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          } });
          return stream;
        },
      },
    });
    try {
      const path = demoRepo(directory);
      const sha = await new GitWorkspace().resolveCommit({ path }, "HEAD");
      store.put("repository", { id: "repo", name: "Demo", path, defaultRef: "HEAD" });
      const task: Task = {
        id: "budget-test", mode: "inspect", dotID: "zhuma", repositoryID: "repo",
        baseCommitSha: sha, prompt: "HISTORY_SOURCE " + "上一轮的历史内容。".repeat(130),
        allowedPaths: [], worktreePath: null, writeAuthorized: false,
        createdAt: new Date().toISOString(), status: "completed",
      };
      store.saveTask(task);
      store.event(task.id, "previous", "run_stopped", { status: "completed", receipt: { conclusion: "上一轮讨论过演示常量。" } });
      const response = await app.inject({
        method: "POST", url: "/api/tasks/budget-test/runs", payload: { answer: scenario.question },
        headers: { host: "localhost", "content-type": "application/json", "idempotency-key": "test-budget-scenario" },
      });
      assert.equal(response.statusCode, 202, response.body);
      for (let attempt = 0; attempt < 300; attempt++) {
        if (["completed", "failed", "awaiting_user"].includes(store.task(task.id).status)) break;
        await delay(10);
      }
      const saved = store.task(task.id);
      const run = store.require<Run>("run", saved.runID!);
      t.diagnostic(JSON.stringify({ calls, tokens: run.usage?.totalTokens, status: saved.status, reason: run.reason }));
      assert.equal(saved.status, scenario.status);
      assert.equal(run.reason, scenario.reason);
      assert.equal(calls, scenario.requests);
      assert.equal(run.usage?.totalTokens, scenario.tokens);
      if (scenario.behavior === "briefPromotion") {
        const events = store.events(task.id, 0).filter(({ runID }) => runID === run.id);
        const changes = events.filter(({ type }) => type === "budget_changed");
        assert.equal(changes.length, 1);
        assert.deepEqual(changes[0]?.data.limits, { tokens: 48_000, requests: 12 });
        assert.equal(changes[0]?.data.requests, 3);
        assert.equal(changes[0]?.data.totalTokens, 1940);
        assert.equal(saved.receipt?.gaps.length, 0);
        assert.ok(saved.receipt?.citations.some(({ path }) => path === "answer.mjs"));
      }
      if (scenario.behavior === "overrun" || scenario.behavior === "preflight")
        assert.equal(saved.receipt?.citations[0]?.path, "answer.mjs");
      if (scenario.behavior === "deepLimit") {
        const events = store.events(task.id, 0).filter(({ runID }) => runID === run.id);
        assert.equal(events.filter(({ type }) => type === "budget_changed").length, 1);
        assert.equal(events.find(({ type }) => type === "budget_stop")?.data.reason, "provider_usage_overrun");
        assert.equal(saved.receipt?.citations[0]?.path, "answer.mjs");
      }
      if (scenario.behavior === "highlights")
        assert.equal(saved.receipt?.citations[0]?.kind, "implementation");
      if (scenario.behavior === "toolReserve") {
        const events = store.events(task.id, 0).filter(({ runID }) => runID === run.id);
        assert.equal(events.find(({ type, data }) => type === "model_requested" && data.reason === "tool_limit_reserve")?.data.toolCalls, 15);
        assert.equal(events.find(({ type }) => type === "run_stopped")?.data.toolCalls, 16);
        assert.equal(saved.receipt?.citations[0]?.path, "answer.mjs");
        assert.match(saved.receipt?.gaps.join("\n") ?? "", /answer\.test\.mjs/);
      }
      if (scenario.behavior === "overrun")
        assert.match(saved.receipt?.conclusion ?? "", /演示常量用于工作台验收/);
      if (scenario.behavior === "repeat" || scenario.behavior === "requests")
        assert.match(saved.receipt?.conclusion ?? "", /提供相关文件名或更具体的关键词/);
      if (scenario.behavior === "noEvidence") {
        assert.deepEqual(saved.receipt?.citations, []);
        assert.match(saved.receipt?.gaps.join("\n") ?? "", /未找到可引用的仓库证据/);
        assert.doesNotMatch(saved.receipt?.conclusion ?? "", /负责调度所有任务/);
      }
      if (scenario.behavior === "conversation") {
        assert.deepEqual(saved.receipt?.citations, []);
        assert.match(saved.receipt?.conclusion ?? "", /可以帮你查证项目源码/);
      }
    } finally {
      await app.close();
      store.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}
