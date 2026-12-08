import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { demoRepo } from "../scripts/demo-repo.js";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import { fixtureModel } from "../src/infra/model.js";
import { createApp } from "../src/server.js";
import type { Task } from "../src/types.js";

test("restores older SQLite conversations as native Pi messages after restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "personal-dot-context-"));
  try {
    const database = join(directory, "history.sqlite");
    const task: Task = {
      id: "old-task", dotID: "chat", customDotID: "test-dot", mode: "chat",
      prompt: "请记住这段信息。" + "历史内容。".repeat(200),
      status: "completed", createdAt: new Date().toISOString(), repositoryID: null,
      baseCommitSha: null, allowedPaths: [], worktreePath: null, writeAuthorized: false,
    };
    const oldStore = new Store(database);
    try {
      oldStore.put("custom_dot", { id: "test-dot", name: "测试助手", role: "协助复盘。" });
      oldStore.saveTask(task);
      oldStore.event(task.id, "old-run", "run_started", {});
      oldStore.event(task.id, "old-run", "run_stopped", {
        status: "completed",
        receipt: { conclusion: "之前的回答。" + "说明。".repeat(250) },
      });
    } finally {
      oldStore.close();
    }
    const store = new Store(database);
    const fixture = fixtureModel(task);
    const observed: Parameters<typeof fixture.streamFn>[1][] = [];
    const app = createApp({ store, git: new GitWorkspace(), model: {
      ...fixture,
      streamFn(model, context, options) {
        observed.push(context);
        return fixture.streamFn(model, context, options);
      },
    } });
    try {
      const response = await app.inject({
        method: "POST", url: "/api/tasks/old-task/runs", payload: { answer: "继续解释" },
        headers: { host: "localhost", "content-type": "application/json", "idempotency-key": "native-history-test" },
      });
      assert.equal(response.statusCode, 202, response.body);
      for (let attempt = 0; attempt < 100 && store.task(task.id).status === "planning"; attempt++)
        await delay(10);
      assert.equal(observed.length, 1);
      const messages = observed[0]!.messages.filter(({ role }) => role !== "system");
      assert.deepEqual(messages.map(({ role }) => role), ["user", "assistant", "user"]);
      assert.equal(messages[0]?.content, task.prompt);
      assert.deepEqual(messages[1]?.content, [
        { type: "text", text: "之前的回答。" + "说明。".repeat(250) },
      ]);
      assert.match(JSON.stringify(messages[2]?.content), /继续解释/);
      assert.doesNotMatch(JSON.stringify(messages[2]?.content), /recentConversation/);
    } finally {
      await app.close();
      store.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("component lookup omits unrelated history and uses the second request to finish", async () => {
  const directory = await mkdtemp(join(tmpdir(), "personal-dot-lookup-"));
  const store = new Store(join(directory, "history.sqlite"));
  const fixture = fixtureModel({} as Task);
  let requests = 0;
  let routingRequests = 0;
  const app = createApp({
    store, git: new GitWorkspace(), model: {
      ...fixture,
      async streamFn(model, context, options) {
        const routing = options?.maxTokens === 32;
        const request = routing ? ++routingRequests : ++requests;
        const payload = await options?.onPayload?.({}, model);
        let content: AssistantMessage["content"];
        if (routing) {
          assert.doesNotMatch(JSON.stringify(context.messages), /UNRELATED_TOPIC|它是演示用的常量/);
          if (request === 5) throw new Error("provider unavailable");
          content = [{ type: "text", text: request === 2 ? "deep" : "brief" }];
        } else if (request === 1 || request === 4 || request === 7) {
          assert.doesNotMatch(JSON.stringify(context.messages), /UNRELATED_TOPIC/);
          assert.deepEqual(payload, { tool_choice: { type: "function", function: { name: "find_repo_evidence" } } });
          content = [{ type: "toolCall", id: "find", name: "find_repo_evidence", arguments: { query: "fixture" } }];
        } else if (request === 2 || request === 8) {
          assert.deepEqual(payload, { tool_choice: { type: "function", function: { name: "record_evidence" } } });
          const result = context.messages.find(({ role }) => role === "toolResult");
          assert.ok(result?.role === "toolResult");
          const text = result.content[0];
          assert.ok(text?.type === "text");
          const { evidence } = JSON.parse(text.text);
          assert.equal(evidence[0].path, "answer.mjs");
          content = [{
            type: "toolCall", id: "finish", name: "record_evidence",
            arguments: { claims: [{ conclusion: "它是演示用的常量。", evidenceIDs: [evidence[0].evidenceID] }], gaps: [] },
          }];
        } else if (request === 3) {
          assert.match(JSON.stringify(context.messages), /它是演示用的常量/);
          content = [{ type: "text", text: "它在 answer.mjs 中定义。" }];
        } else if (request === 6) {
          assert.equal(options?.toolChoice, "none");
          assert.match(JSON.stringify(context.messages), /现在用普通文本回答/);
          content = [{ type: "text", text: "fixture 常量用于演示。" }];
        } else {
          assert.deepEqual(payload, { tool_choice: { type: "function", function: { name: "record_evidence" } } });
          content = [];
        }
        const reason = !routing && [1, 2, 4, 7, 8].includes(request) ? "toolUse" : "stop";
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason, message: {
          role: "assistant", content, timestamp: Date.now(), api: model.api, provider: model.provider, model: model.id,
          stopReason: reason,
          usage: {
            input: 500, output: 40, cacheRead: 20, cacheWrite: 0, totalTokens: 560,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        } });
        return stream;
      },
    },
  });
  try {
    const path = demoRepo(directory);
    const git = new GitWorkspace();
    const sha = await git.resolveCommit({ path }, "HEAD");
    store.put("repository", { id: "repo", name: "Demo", path, defaultRef: "HEAD" });
    const task: Task = {
      id: "lookup", dotID: "zhuma", mode: "inspect", prompt: "UNRELATED_TOPIC",
      status: "completed", createdAt: new Date().toISOString(), repositoryID: "repo",
      baseCommitSha: sha, allowedPaths: [], worktreePath: null, writeAuthorized: false,
    };
    store.saveTask(task);
    store.event(task.id, "prior", "run_stopped", { status: "completed", receipt: { conclusion: "UNRELATED_TOPIC 的旧答案。" } });
    async function ask(answer: string, key: string) {
      const response = await app.inject({
        method: "POST", url: "/api/tasks/lookup/runs", payload: { answer },
        headers: { host: "localhost", "content-type": "application/json", "idempotency-key": key },
      });
      assert.equal(response.statusCode, 202, response.body);
      for (let i = 0; i < 200; i++) {
        const saved = store.task(task.id);
        if (saved.status === "completed" || saved.status === "awaiting_user" || saved.status === "failed") return saved;
        await delay(10);
      }
      throw new Error("Lookup run timed out");
    }
    const first = await ask("fixture作用", "lookup-first");
    assert.equal(first.status, "completed");
    assert.equal(first.receipt?.citations[0]?.path, "answer.mjs");
    assert.equal(requests, 2);
    const usage = store.events(task.id, 0).filter((event) => event.type === "model_usage");
    assert.deepEqual(usage.map(({ data }) => [data.input, data.output, data.cacheRead]), [[500, 40, 20], [500, 40, 20], [500, 40, 20]]);
    assert.equal(usage[0]?.data.phase, "route");
    const followUp = await ask("刚才说的常量在哪里定义？", "lookup-next");
    assert.equal(followUp.status, "awaiting_user");
    assert.match(followUp.receipt?.gaps.join("\n") ?? "", /未找到可引用的仓库证据/);
    assert.equal(requests, 3);
    const incomplete = await ask("fixture用途", "lookup-incomplete");
    assert.equal(incomplete.status, "completed");
    assert.match(incomplete.receipt?.conclusion ?? "", /用于演示/);
    assert.equal(incomplete.receipt?.citations[0]?.path, "answer.mjs");
    assert.equal(requests, 6);
    const classified = await ask("为什么这个仓库需要 fixture？", "lookup-classified");
    assert.equal(classified.status, "completed");
    assert.equal(classified.receipt?.citations[0]?.path, "answer.mjs");
    assert.equal(requests, 8);
    const unavailable = await ask("这里又为什么需要 fixture？", "lookup-unavailable");
    assert.equal(unavailable.status, "awaiting_user");
    assert.match(unavailable.receipt?.conclusion ?? "", /暂时无法判断/);
    assert.equal(requests, 8);
    assert.equal(routingRequests, 5);
  } finally {
    await app.close();
    store.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});
