import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
import { execFileSync } from "node:child_process";

test("筑码 runs 记住已解析的项目，区分 Git 分支与代码分支，并保留有依据的查证进度", async () => {
  const root = await mkdtemp(join(tmpdir(), "zhuma-source-runs-"));
  const dbPath = join(root, "state.sqlite");
  const git = new GitWorkspace(root);
  let store = new Store(dbPath);
  const fixture = fixtureModel({} as Task);
  const openApp = () => createApp({ store, git, dotModels: new Map([["zhuma", {
    ...fixture,
    streamFn(model, context, options) {
      const prompt = JSON.stringify(context.messages.filter((message) => message.role === "user"));
      const toolResults = context.messages.filter((message) => message.role === "toolResult");
      const toolCall = (name: string, args: ToolCall["arguments"]): AssistantMessage["content"] =>
        [{ type: "toolCall", id: randomUUID(), name, arguments: args }];
      let content: AssistantMessage["content"];
      if (options?.maxTokens === 32) {
        content = [{ type: "text", text: "brief" }];
      } else if (!toolResults.length) {
        content = toolCall("find_repo_evidence", { query: "fixture" });
      } else if (/只输出散文/.test(prompt) || (/暂存检查/.test(prompt) && toolResults.some(({ toolName }) => toolName === "record_evidence"))) {
        content = [{ type: "text", text: "已读到常量声明。尚未核实调用方，不能确定重试是否会发生。" }];
      } else {
        const part = toolResults[0]?.content[0];
        assert.equal(part?.type, "text");
        const evidence = JSON.parse(part!.text).evidence as { evidenceID: string; path: string }[];
        const { evidenceID, path } = evidence.find((entry) => entry.path === "answer.mjs")!;
        content = toolCall("record_evidence", {
          claims: [{ conclusion: "实现定义了导出的 answer 常量。", evidenceIDs: [evidenceID], support: "supported" },
            ...(prompt.includes("简历") ? [{ conclusion: "真实重试行为未核实。", evidenceIDs: [evidenceID], support: "insufficient" }] : [])],
          gaps: ["尚未查证运行时的调用方。"],
          ...(prompt.includes("暂存检查") ? { nextChecks: [{ gap: "未核实重试的调用方", symbol: path, evidenceID }] } : {}),
        });
      }
      const reason = content[0]?.type === "text" ? "stop" : "toolUse";
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason, message: {
        role: "assistant", content, timestamp: Date.now(), api: model.api, provider: model.provider,
        model: model.id, stopReason: reason,
        usage: { input: 30, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 35,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } });
      return stream;
    },
  }]]) });
  let app = openApp();
  const post = (url: string, payload: object) => app.inject({
    method: "POST", url, payload,
    headers: { host: "localhost", "content-type": "application/json", "idempotency-key": randomUUID() },
  });
  async function create(payload: object) {
    const response = await post("/api/tasks", payload);
    assert.equal(response.statusCode, 200, response.body);
    return response.json() as Task;
  }
  async function run(taskID: string, payload: object = {}) {
    const response = await post("/api/tasks/" + taskID + "/runs", payload);
    assert.equal(response.statusCode, 202, response.body);
    const { id } = response.json() as Run;
    for (let attempt = 0; attempt < 400; attempt++) {
      const current = store.task(taskID);
      if (current.runID === id && !["planning", "executing"].includes(current.status)) return current;
      await delay(15);
    }
    throw new Error("Run timed out");
  }
  try {
    const alpha = demoRepo(root);
    const beta = demoRepo(root);
    await writeFile(join(beta, "answer.mjs"), "export const answer = 'beta fixture';\n");
    execFileSync("git", ["-C", beta, "add", "answer.mjs"]);
    execFileSync("git", ["-C", beta, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
      "-c", "commit.gpgSign=false", "commit", "-qm", "Beta marker"]);
    const alphaSha = await git.resolveCommit({ path: alpha }, "HEAD");
    const betaSha = await git.resolveCommit({ path: beta }, "HEAD");
    store.put("repository", { id: "alpha", name: "Alpha", path: alpha, defaultRef: "HEAD" });
    store.put("repository", { id: "beta", name: "Beta", path: beta, defaultRef: "HEAD" });
    const session = await create({ mode: "inspect", repositoryID: "alpha", prompt: "查证导出的常量" });
    const old = await run(session.id);
    assert.equal(old.status, "completed");
    const overview = await run(session.id, { answer: "我想看看Beta这个项目" });
    assert.equal(overview.status, "awaiting_user");
    assert.equal(overview.receipt?.repositorySource?.commitSha, betaSha);
    await app.close();
    store.close();
    store = new Store(dbPath);
    app = openApp();

    const gitQuestion = await run(session.id, { answer: "当前在哪个 Git 分支" });
    assert.equal(gitQuestion.receipt?.repositorySource?.commitSha, betaSha, "无概览也应记住已解析的仓库");
    assert.match(gitQuestion.receipt?.conclusion ?? "", /Beta.*固定提交/);
    assert.equal(store.require<Run>("run", gitQuestion.runID!).usage?.requests, 0);
    const codeQuestion = await run(session.id, { answer: "当前失败分支怎么处理重试" });
    assert.equal(codeQuestion.receipt?.claims?.[0]?.support, "supported", "代码分支应进入查证");
    assert.equal(codeQuestion.receipt?.repositorySource?.commitSha, betaSha);
    const partial = await run(session.id, { answer: "只输出散文" });
    assert.equal(partial.status, "awaiting_user", "只有正文和引用不算完成查证");
    assert.match(partial.receipt?.conclusion ?? "", /未核实调用方/);
    assert.ok(partial.receipt?.gaps.length);
    assert.ok(partial.receipt?.citations.length);
    assert.equal(partial.receipt?.claims, undefined);
    const staged = await run(session.id, { answer: "暂存检查" });
    assert.equal(staged.status, "awaiting_user");
    assert.equal(staged.receipt?.claims?.[0]?.support, "supported");
    assert.match(staged.receipt?.gaps.join("\n") ?? "", /未核实重试的调用方。下一步查 answer\.mjs/);

    const scoped = await run(session.id, { answer: "核对源码", sourceOnly: "answer.mjs" });
    assert.equal(scoped.receipt?.repositorySource?.readScope, "answer.mjs");
    assert.equal(scoped.receipt?.citations[0]?.commitSha, betaSha);
    assert.equal(scoped.activeRepositorySource?.readScope, undefined);
    for (const [result, sha, pattern] of [[old, alphaSha, /TODO personal-dot/], [scoped, betaSha, /beta fixture/]] as const) {
      const cite = result.receipt?.citations[0];
      const opened = await app.inject({ url: "/api/tasks/" + session.id + "/runs/" + result.runID + "/evidence/" + cite?.evidenceID,
        headers: { host: "localhost" } });
      assert.equal(opened.statusCode, 200, opened.body);
      assert.equal(opened.json().commitSha, sha);
      assert.match(opened.json().text, pattern);
    }
    store.put("repository", { id: "alpha-alias", name: "Alpha", path: beta, defaultRef: "HEAD" });
    const ambiguous = await run(session.id, { answer: "查证 Alpha 的实现" });
    assert.equal(ambiguous.status, "awaiting_user");
    assert.equal(ambiguous.activeRepositorySource?.commitSha, betaSha);
    store.put("repository", { id: "broken", name: "Broken", path: alpha, defaultRef: "missing-ref" });
    const rejected = await run(session.id, { answer: "我想看看Broken这个项目" });
    assert.equal(rejected.status, "failed");
    assert.equal(rejected.activeRepositorySource?.commitSha, betaSha);

    store.put("chat_group", { id: "joint", name: "简历协作", memberIDs: ["zhuma", "resume"] });
    const groupSource = await create({ mode: "inspect", groupID: "joint", repositoryID: "beta", prompt: "请查证简历可用的常量" });
    const groupRun = await run(groupSource.id);
    assert.equal(groupRun.status, "completed");
    assert.equal(groupRun.receipt?.claims?.length, 2);
    const draft = await create({ mode: "resume", groupID: "joint", prompt: "生成项目经历", resumeInput: {
      projectName: "Beta", target: "开发", contribution: "实现导出的常量",
      sourceTaskID: groupSource.id, sourceRunID: groupRun.runID,
    } });
    assert.deepEqual(draft.evidenceHandoff?.claims.map(({ support }) => support), ["supported"]);
    assert.deepEqual(draft.evidenceHandoff?.citations.map(({ commitSha }) => commitSha), [betaSha]);
    const drafted = await run(draft.id);
    assert.equal(drafted.status, "completed");
    assert.equal(drafted.receipt?.evidenceSource?.runID, groupRun.runID);
  } finally {
    await app.close();
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
