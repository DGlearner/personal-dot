import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { demoRepo } from "../scripts/demo-repo.js";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import { fixtureModel } from "../src/infra/model.js";
import { localInspectRoute } from "../src/agents/zhuma/lookup-intent.js";
import { namedProjectOverviews } from "../src/agents/zhuma/project-overview.js";
import { createApp } from "../src/server.js";
import type { Run, Task } from "../src/types.js";

test("only catalog and factual overview questions are handled locally", () => {
  assert.equal(localInspectRoute("你能识别哪些项目？"), "catalog");
  assert.equal(localInspectRoute("现在你能看得到哪几个项目", "Ops-Agent"), "catalog");
  assert.equal(localInspectRoute("你能查到哪些项目了现在", "Ops-Agent"), "catalog");
  assert.equal(localInspectRoute("读取一下内容看看", "Ops-Agent"), "overview");
  assert.equal(localInspectRoute("Ops-Agent 有哪些功能？", "Ops-Agent"), "overview");
  for (const question of [
    "Kafka作用", "项目的亮点是什么", "介绍一下项目的整体架构",
    "项目有哪些功能？为什么架构这样设计？", "刚才说的第一个 topic 谁消费？",
  ]) assert.equal(localInspectRoute(question, "Ops-Agent"), undefined, question);
});

test("named project overviews resolve a unique registered alias without treating source keywords as project names", () => {
  const repos = [
    { id: "ops", name: "Ops-Agent", path: "ops", defaultRef: "HEAD" },
    { id: "dot", name: "personal-dot", path: "dot", defaultRef: "HEAD" },
  ];
  assert.deepEqual(namedProjectOverviews("personal这个项目是干嘛的", repos).map(({ id }) => id), ["dot"]);
  assert.deepEqual(namedProjectOverviews("personal 数据是怎么脱敏的？", repos), []);
  const ambiguous = [...repos, { id: "other", name: "personal-tools", path: "other", defaultRef: "HEAD" }];
  assert.deepEqual(namedProjectOverviews("personal这个项目是干嘛的", ambiguous).map(({ id }) => id), ["dot", "other"]);
  assert.deepEqual(namedProjectOverviews("personal-dot这个项目是干嘛的", ambiguous).map(({ id }) => id), ["dot"]);
});

test("筑码私聊保留上文，并在原会话选择固定仓库后查证", async () => {
  const root = await mkdtemp(join(tmpdir(), "personal-dot-private-"));
  const dbPath = join(root, "state.sqlite");
  let store = new Store(dbPath);
  const git = new GitWorkspace();
  const fixture = fixtureModel({} as Task);
  const openApp = () => createApp({ store, git, model: {
    ...fixture,
    streamFn(model, context, options) {
      const raw = JSON.stringify(context.messages);
      let content: AssistantMessage["content"];
      if (options?.maxTokens === 32) {
        content = [{ type: "text", text: raw.includes("代码库都叫什么") ? "catalog" : /请查证|你看看代码/.test(raw) ? "deep" : "conversation" }];
      } else if (/请查证|你看看代码/.test(raw)) {
        const read = context.messages.find((message) => message.role === "toolResult");
        if (!read) {
          content = [{ type: "toolCall", id: "read", name: "read_repo_lines", arguments: { path: "answer.mjs", startLine: 1, endLine: 1 } }];
        } else {
          const part = read.content[0];
          assert.ok(part?.type === "text");
          const { evidenceID } = JSON.parse(part.text);
          content = [{ type: "toolCall", id: "record", name: "record_evidence", arguments: {
            claims: [{ conclusion: "导出的是演示常量。", evidenceIDs: [evidenceID] }], gaps: [],
          } }];
        }
      } else if (raw.includes("刚才说的")) {
        assert.match(raw, /缓存用于复用读取结果/);
        content = [{ type: "text", text: "例如缓存商品详情。" }];
      } else {
        content = [{ type: "text", text: "你好，缓存用于复用读取结果。" }];
      }
      const reason = content[0]?.type === "toolCall" ? "toolUse" : "stop";
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason, message: {
        role: "assistant", content, timestamp: Date.now(), api: model.api, provider: model.provider, model: model.id,
        stopReason: reason, usage: {
          input: 30, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 35,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      } });
      return stream;
    },
  } });
  let app = openApp();
  let serial = 0;
  const post = (url: string, payload: Record<string, unknown>) => app.inject({
    method: "POST", url, payload,
    headers: { host: "localhost", "content-type": "application/json", "idempotency-key": "private-chat-" + ++serial },
  });
  try {
    const path = demoRepo(root);
    const sha = await git.resolveCommit({ path }, "HEAD");
    store.put("repository", { id: "repo", name: "Demo", path, defaultRef: "HEAD" });
    const created = await post("/api/tasks", { mode: "inspect", prompt: "你好，什么是缓存？" });
    assert.equal(created.statusCode, 200, created.body);
    const task = created.json() as Task;
    const url = "/api/tasks/" + task.id + "/runs";
    async function run(payload: Record<string, unknown>, taskID = task.id) {
      const response = await post("/api/tasks/" + taskID + "/runs", payload);
      assert.equal(response.statusCode, 202, response.body);
      for (let i = 0; i < 300; i++) {
        const current = store.task(taskID);
        if (["completed", "awaiting_user", "failed"].includes(current.status)) return current;
        await delay(10);
      }
      throw new Error("Private chat run timed out");
    }
    const greeting = await run({});
    assert.equal(greeting.status, "completed");
    assert.equal(greeting.repositoryID, null);
    assert.deepEqual(greeting.receipt?.citations, []);
    const followup = await run({ answer: "刚才说的缓存能举个例子吗？" });
    assert.equal(followup.status, "completed");
    assert.match(followup.receipt?.conclusion ?? "", /商品详情/);
    const catalog = await run({ answer: "工作台里的代码库都叫什么？" });
    assert.equal(catalog.status, "completed");
    assert.match(catalog.receipt?.conclusion ?? "", /当前已登记 1 个项目。\n\n• Demo/);
    assert.equal(store.get<import("../src/types.js").Run>("run", catalog.runID!)?.usage?.requests, 1);
    const missing = await run({ answer: "请查证未登记项目的导出常量。" });
    assert.equal(missing.status, "awaiting_user");
    assert.match(missing.receipt?.gaps.join("\n") ?? "", /选择要查证的仓库/);
    const selection = { repositoryID: "repo", ref: sha, readScope: "answer.mjs" };
    const verified = await run({ answer: "请查证 Demo 的导出常量。", repositorySelection: selection });
    assert.equal(verified.status, "completed");
    assert.equal(verified.baseCommitSha, sha);
    assert.equal(verified.readScope, "answer.mjs");
    assert.equal(verified.receipt?.citations[0]?.commitSha, sha);
    assert.equal(verified.receipt?.citations[0]?.path, "answer.mjs");
    assert.equal((await post(url, { answer: "再查一次", repositorySelection: selection })).statusCode, 400);
    assert.equal((await post(url, { answer: "试读范围之外", sourceOnly: "answer.test.mjs" })).statusCode, 400);
    const otherPath = demoRepo(root);
    await writeFile(join(otherPath, "answer.mjs"), "export const answer = 'second-project-only';\n");
    execFileSync("git", ["-C", otherPath, "add", "--", "answer.mjs"]);
    execFileSync("git", ["-C", otherPath, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
      "-c", "commit.gpgSign=false", "commit", "-qm", "Separate project"]);
    const otherSha = await git.resolveCommit({ path: otherPath }, "HEAD");
    store.put("repository", { id: "other", name: "Personal-Lab", path: otherPath, defaultRef: "HEAD" });
    const blocked = await run({ answer: "请查证 Personal-Lab 的导出常量。" });
    assert.equal(blocked.status, "awaiting_user");
    assert.match(blocked.receipt?.conclusion ?? "", /读取范围限定/);
    const ordinary = await post("/api/tasks", { mode: "inspect", repositoryID: "repo", prompt: "你好" });
    assert.equal(ordinary.statusCode, 200, ordinary.body);
    const ordinaryID = ordinary.json().id as string;
    const ambiguousTest = await run({ answer: "测试" }, ordinaryID);
    assert.match(ambiguousTest.receipt?.conclusion ?? "", /查看项目里的测试用例.*不能运行测试/);
    assert.equal(store.require<Run>("run", ambiguousTest.runID!).usage?.requests, 0);
    const toolbox = await run({ answer: "你能否看得到你能调用哪些工具" }, ordinaryID);
    const toolList = toolbox.receipt?.conclusion ?? "";
    const listed = [...toolList.matchAll(/^- `(\w+)`$/gm)].map((match) => match[1]);
    assert.deepEqual(listed, ["search_memory", "ask_user", "find_repo_evidence", "list_repo_files", "search_repo", "read_repo_lines", "record_evidence"]);
    assert.match(toolList, new RegExp("可调用 " + listed.length + " 个工具"));
    assert.equal(store.require<Run>("run", toolbox.runID!).usage?.requests, 0);
    const pin = await run({ answer: "你是只能够查到" + sha.slice(0, 8) + "这个提交吗" }, ordinaryID);
    assert.match(pin.receipt?.conclusion ?? "", new RegExp(sha));
    assert.equal(pin.receipt?.repositorySource?.repositoryID, "repo");
    const realCatalog = await run({ answer: "你能查到哪些项目了现在" }, ordinaryID);
    assert.match(realCatalog.receipt?.conclusion ?? "", /当前已登记 2 个项目/);
    assert.equal(store.require<Run>("run", realCatalog.runID!).usage?.requests, 0);
    const cross = await run({ answer: "请查证 personal 的导出常量。" }, ordinaryID);
    assert.equal(cross.status, "completed");
    assert.equal(cross.receipt?.repositorySource?.repositoryID, "other");
    assert.equal(cross.receipt?.citations[0]?.commitSha, otherSha);
    assert.equal(cross.activeRepositorySource?.repositoryID, "other");
    const evidenceURL = "/api/tasks/" + ordinaryID + "/runs/" + cross.runID + "/evidence/" +
      cross.receipt?.citations[0]?.evidenceID;
    const evidence = await app.inject({ method: "GET", url: evidenceURL, headers: { host: "localhost" } });
    assert.equal(evidence.statusCode, 200, evidence.body);
    assert.match(evidence.json().text, /second-project-only/);
    await app.close();
    store.close();
    store = new Store(dbPath);
    app = openApp();
    const continued = await run({ answer: "请查证导出常量。" }, ordinaryID);
    assert.equal(continued.receipt?.repositorySource?.repositoryID, "other");
    assert.equal(continued.receipt?.citations[0]?.commitSha, otherSha);
    const back = await run({ answer: "请查证 Demo 的导出常量。" }, ordinaryID);
    assert.equal(back.receipt?.citations[0]?.commitSha, sha);
    assert.equal(back.activeRepositorySource?.repositoryID, "repo");
    const oldCitation = await app.inject({ method: "GET", url: evidenceURL, headers: { host: "localhost" } });
    assert.equal(oldCitation.statusCode, 200);
    assert.match(oldCitation.json().text, /second-project-only/);
    store.put("repository", { id: "duplicate", name: "Demo", path: otherPath, defaultRef: "HEAD" });
    const ambiguousRepo = await run({ answer: "请查证 Demo 的导出常量。" }, ordinaryID);
    assert.equal(ambiguousRepo.status, "awaiting_user");
    assert.match(ambiguousRepo.receipt?.conclusion ?? "", /匹配到多个仓库/);
    assert.equal(ambiguousRepo.activeRepositorySource?.repositoryID, "repo");
  } finally {
    await app.close();
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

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
    assert.equal(incomplete.status, "awaiting_user");
    assert.match(incomplete.receipt?.conclusion ?? "", /用于演示/);
    assert.equal(incomplete.receipt?.citations[0]?.path, "answer.mjs");
    assert.equal(incomplete.receipt?.claims, undefined);
    assert.match(incomplete.receipt?.gaps.join("\n") ?? "", /尚未形成可逐条核对的主张/);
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
