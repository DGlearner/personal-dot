import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAssistantMessageEventStream, getCurrentTools, type ToolCall } from "@earendil-works/pi-ai";
import { routeGroupMessage } from "../src/agents/group-routing.js";
import { askDot } from "../src/agents/collaboration.js";
import { fixtureModel, type PiModel } from "../src/infra/model.js";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import { createApp } from "../src/server.js";
import { demoRepo } from "../scripts/demo-repo.js";
import type { Task } from "../src/types.js";

async function groupFixtureRepo(t: TestContext) {
  const directory = await mkdtemp(resolve(tmpdir(), "personal-dot-group-routing-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  return demoRepo(directory);
}

const members = [
  { id: "resume", name: "简历", role: "撰写简历" },
  { id: "review", name: "面试复盘", role: "面试追问与复盘" },
  { id: "zhuma", name: "筑码", role: "源码查证" },
];
const current = { ownerId: "resume", status: "completed", topic: "Ops-Agent 简历经历", recent: [] };

test("group rules distinguish a continuation from a new deliverable, even for the same Dot", async () => {
  const provider = { ...fixtureModel({} as Task), streamFn: () => assert.fail("clear requests should not call the model") };
  for (const [message, action, ownerId] of [
    ["把第二条再压短一点", "continue", "resume"],
    ["把第二条改成简历项目经历", "continue", "resume"],
    ["把另一个项目写成一条简历经历", "new_task", "resume"],
    ["查一下 Ops-Agent 的重试从哪一步恢复", "new_task", "zhuma"],
    ["面试官看到这条重试经历会怎么追问", "new_task", "review"],
  ]) assert.deepEqual(await routeGroupMessage(message!, members, current, provider), { action, ownerId });
  assert.deepEqual(await routeGroupMessage("你们都做一下自我介绍吧", members, current, provider), {
    action: "new_task", ownerId: "resume", respondentIds: ["resume", "review", "zhuma"],
  });
});

test("the model handles overlapping requests and cannot route outside the group or change the owner on continuation", async () => {
  const fixture = fixtureModel({} as Task);
  let result = { action: "new_task", ownerId: "resume" };
  let calls = 0;
  const model: PiModel = { ...fixture, streamFn(model, context) {
    calls++;
    assert.match(JSON.stringify(context.messages), /Ops-Agent 简历经历/);
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "stop", message: {
      role: "assistant", content: [{ type: "text", text: JSON.stringify(result) }],
      api: model.api, model: model.id, provider: model.provider, stopReason: "stop", timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    } });
    return stream;
  } };
  const mixed = "写进简历，再看看面试官会怎么追问";
  assert.deepEqual(await routeGroupMessage(mixed, members, current, model), result);
  assert.equal(calls, 1);
  result = { action: "new_task", ownerId: "outsider" };
  assert.deepEqual(await routeGroupMessage(mixed, members, current, model), { action: "clarify" });
  result = { action: "continue", ownerId: "review" };
  assert.deepEqual(await routeGroupMessage(mixed, members, current, model), { action: "clarify" });
  assert.deepEqual(await routeGroupMessage("这个帮我看看", members, current), { action: "clarify" });
});

test("the automatic group route runs independent Dot replies concurrently in one turn", async () => {
  const fixture = fixtureModel({} as Task);
  const requested = new Set<string>();
  let release: () => void;
  const bothStarted = new Promise<void>((resolve) => { release = resolve; });
  const model: PiModel = { ...fixture, async streamFn(model, context) {
    assert.ok(!getCurrentTools(context.messages).some(({ name }) => name === "ask_dot"));
    const participant = context.messages.some((message) => message.role === "user" &&
      JSON.stringify(message.content).includes("peerQuestionFrom")) ? "review" : "resume";
    requested.add(participant);
    if (requested.size === 2) release();
    await Promise.race([bothStarted, delay(2000)]);
    assert.equal(requested.size, 2, "both model calls must start before either can return");
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "stop", message: {
      role: "assistant", content: [{ type: "text", text: participant + " 回复" }],
      api: model.api, model: model.id, provider: model.provider, stopReason: "stop", timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    } });
    return stream;
  } };
  const store = new Store(":memory:");
  const app = createApp({ store, git: new GitWorkspace(), model });
  let request = 0;
  const post = (url: string, payload: object) => app.inject({
    method: "POST", url, payload, headers: { host: "127.0.0.1", "idempotency-key": "group-test-" + ++request },
  });
  try {
    const group = (await post("/api/groups", { name: "多视角", memberIDs: ["resume", "review"] })).json();
    const message = "分别写一条简历经历、预测面试追问";
    const routing = await post(`/api/groups/${group.id}/route`, { message });
    assert.deepEqual(routing.json(), { action: "new_task", ownerId: "resume", respondentIds: ["resume", "review"],
      turnID: routing.json().turnID });
    const task = (await post("/api/tasks", { groupID: group.id, mode: "resume", prompt: message })).json();
    const run = await post(`/api/tasks/${task.id}/runs`, {
      mentions: routing.json().respondentIds, autoClaim: true, turnID: routing.json().turnID,
    });
    assert.equal(run.statusCode, 202, run.body);
    const runID = run.json().id;
    for (let attempt = 0; attempt < 250; attempt++) {
      if (store.events(task.id, 0).some(({ type }) => type === "run_stopped")) break;
      await delay(10);
    }
    const events = store.events(task.id, 0);
    assert.equal(store.task(task.id).status, "completed");
    assert.ok(events.some((event) => event.type === "assistant" && event.runID === runID && event.data.text === "resume 回复"));
    assert.ok(events.some((event) => event.type === "dot_answer" && event.runID === runID && event.data.answer === "review 回复"));
    assert.equal(events.filter(({ type }) => type === "dot_question").length, 0);
    assert.equal(events.at(-1)?.type, "run_stopped");
  } finally {
    await app.close();
    store.close();
  }
});

test("the group can answer without a model and retains delegated sources when drafting cannot finish", async (t) => {
  const store = new Store(":memory:");
  const app = createApp({ store, git: new GitWorkspace() });
  let request = 0;
  const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload,
    headers: { host: "127.0.0.1", "idempotency-key": "evidence-group-" + ++request } });
  const wait = async (taskID: string) => {
    for (let attempt = 0; attempt < 250; attempt++) {
      if (store.events(taskID, 0).some(({ type }) => type === "run_stopped")) return store.task(taskID);
      await delay(10);
    }
    throw new Error("group run did not finish");
  };
  try {
    const group = (await post("/api/groups", { name: "验证来源", memberIDs: ["resume", "review", "zhuma"] })).json();
    const route = async (message: string) => {
      const { turnID, ...route } = (await post(`/api/groups/${group.id}/route`, { message })).json();
      assert.ok(turnID);
      return route;
    };
    const run = async (prompt: string) => {
      const task = (await post("/api/tasks", { groupID: group.id, mode: "resume", prompt })).json();
      const started = await post(`/api/tasks/${task.id}/runs`, { autoClaim: true });
      assert.equal(started.statusCode, 202, started.body);
      return wait(task.id);
    };
    assert.deepEqual(await route("大家好"), { action: "new_task", ownerId: "resume" });
    assert.equal((await run("大家好")).receipt?.conclusion, "你好，我在。有什么想聊的？");
    assert.deepEqual(await route("这个帮我看看"), { action: "clarify" });

    const path = await groupFixtureRepo(t);
    store.put("repository", { id: "resume-verified", name: "ExampleService", path, defaultRef: "HEAD" });
    store.put("repository", { id: "resume-missing", name: "UnavailableService", path: path + "-missing", defaultRef: "HEAD" });
    const verified = "核实 ExampleService 项目实现，再写成一条简历经历";
    assert.deepEqual(await route(verified), { action: "new_task", ownerId: "resume" });
    const result = await run(verified);
    assert.equal(result.status, "awaiting_user");
    assert.ok(result.receipt?.evidenceSource);
    assert.ok(result.receipt.citations.length);
    const [answer] = store.events(result.id, 0).filter(({ type }) => type === "dot_answer");
    assert.equal(answer.data.from, "zhuma");
    assert.equal(answer.data.readScope, ".");
    assert.equal(answer.data.commit, result.receipt.citations[0]!.commitSha);
    const source = result.receipt.evidenceSource;
    const cite = result.receipt.citations[0]!;
    const evidence = await app.inject({ method: "GET", url: `/api/tasks/${source.taskID}/runs/${source.runID}/evidence/${cite.evidenceID}`,
      headers: { host: "127.0.0.1" } });
    assert.equal(evidence.statusCode, 200, evidence.body);

    const failure = await run("核实 UnavailableService 项目实现，再写成一条简历经历");
    assert.equal(failure.status, "awaiting_user");
    assert.match(failure.receipt?.conclusion ?? "", /补充文件位置/);
    assert.equal(store.events(failure.id, 0).filter(({ type }) => type === "dot_question").length, 1);
  } finally {
    await app.close();
    store.close();
  }
});

test("delegation respects the current repository and directory, disallows nesting and has a root budget", async () => {
  const store = new Store(":memory:");
  const git = new GitWorkspace();
  const group = store.put("chat_group", { id: "scope-check", name: "作用域", goal: "", memberIDs: ["resume", "zhuma"] });
  const task: Task = { id: "scope-root", groupID: group.id, mode: "resume", dotID: "resume", status: "created",
    repositoryID: "fixed-repo", baseCommitSha: "fixed-commit", readScope: "src/core",
    prompt: "核实实现", allowedPaths: [], worktreePath: null, writeAuthorized: false, createdAt: new Date().toISOString() };
  store.put("repository", { id: "fixed-repo", name: "固定仓库", path: "unused", defaultRef: "HEAD" });
  const scope = { rootTaskID: task.id, rootRunID: "scope-run", remaining: 1 };
  const signal = new AbortController().signal;
  let launched = 0;
  const runPeer = async (peer: Task) => {
    launched++;
    assert.equal(peer.repositoryID, task.repositoryID);
    assert.equal(peer.baseCommitSha, task.baseCommitSha);
    assert.equal(peer.readScope, "src/core/feature");
    assert.equal(peer.writeAuthorized, false);
    return { ...peer, status: "completed" as const };
  };
  const invoke = (caller: Task, args: { to: string; question: string; project?: string; readScope?: string }) =>
    askDot(caller, group, scope, store, git, runPeer, signal).execute("call", args, signal);
  const status = (result: Awaited<ReturnType<typeof invoke>>) =>
    JSON.parse(result.content.find((part) => part.type === "text")!.text).status;
  try {
    assert.equal(status(await invoke(task, { to: "zhuma", question: "读源码", readScope: "src" })), "unavailable");
    assert.equal(status(await invoke({ ...task, collaboration: { rootTaskID: "other", requestID: "nested", from: "zhuma" } },
      { to: "zhuma", question: "继续转发" })), "unavailable");
    assert.equal(status(await invoke(task, { to: "zhuma", question: "读源码", readScope: "src/core/feature" })), "completed");
    assert.equal(status(await invoke(task, { to: "zhuma", question: "再查别的", readScope: "src/core" })), "unavailable");
    assert.equal(launched, 1);
  } finally {
    store.close();
  }
});

test("verified group resume keeps its source through the questionnaire, save, and both shortening requests", async (t) => {
  const store = new Store(":memory:");
  const fixture = fixtureModel({} as Task);
  const contribution = "我实现了配置读取和对应的回归测试";
  const app = createApp({ store, git: new GitWorkspace(), model: {
    ...fixture,
    streamFn(model, context) {
      const tools = getCurrentTools(context.messages).map(({ name }) => name);
      const turn = context.messages.findLast(({ role }) => role === "user")!;
      const text = typeof turn.content === "string" ? turn.content : turn.content
        .flatMap((part) => part.type === "text" ? [part.text] : []).join("");
      let toolName: string | undefined;
      let args: ToolCall["arguments"] = {};
      let response = "指数退避会按倍数增加重试间隔。";
      if (tools.includes("read_repo_lines")) {
        const prior = context.messages.findLast(({ role }) => role === "toolResult");
        if (prior?.role === "toolResult") {
          const cite = JSON.parse(prior.content.find((part) => part.type === "text")!.text);
          toolName = "record_evidence";
          args = { claims: [{ conclusion: "仓库从模块导出配置值", evidenceIDs: [cite.evidenceID] }], gaps: ["没有性能数据"] };
        } else {
          toolName = "read_repo_lines";
          args = { path: "answer.mjs", startLine: 1, endLine: 1 };
        }
      } else if (tools.includes("record_resume")) {
        const input = JSON.parse(text);
        const source = input.resumeMaterial.source;
        assert.equal(source.repository.name, "ExampleService");
        assert.equal(source.repository.readScope, ".");
        assert.equal(source.repository.commitSha, source.citations[0].commitSha);
        assert.deepEqual(source.gaps, ["没有性能数据"]);
        assert.equal(input.resumeMaterial.contribution, contribution);
        const citation = source.citations[0].evidenceID;
        const highlight = (title: string, text: string) => ({ title, text, contributionQuote: contribution, evidenceIDs: [citation] });
        const previous = input.previousResumeDraft;
        toolName = "record_resume";
        args = { overview: previous ? "模型尝试重写简介" : "后端配置服务", highlights: [
          highlight("读取配置", previous ? "模型尝试重写第一条" : "在配置模块导出统一配置，供其他模块直接复用"),
          previous ? { ...highlight("模型尝试改标题", previous.highlights[1].text.slice(0, -2)), evidenceIDs: [] }
            : highlight("回归测试", "编写覆盖配置读取行为的回归测试，确保模块输出符合预期"),
        ] };
      } else if (text === "解释一下指数退避") {
        response = "conversation";
      } else {
        assert.match(text, /指数退避/, "group routing must succeed without a model call");
      }
      const stream = createAssistantMessageEventStream();
      const reason = toolName ? "toolUse" : "stop";
      stream.push({ type: "done", reason, message: {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: reason, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: toolName ? [{ type: "toolCall", id: toolName, name: toolName, arguments: args }]
          : [{ type: "text", text: response }],
      } });
      return stream;
    },
  } });
  let serial = 0;
  const headers = { host: "127.0.0.1" };
  const post = async (url: string, payload: object, code = 200) => {
    const result = await app.inject({ method: "POST", url, headers: { ...headers, "idempotency-key": `resume-lifecycle-${++serial}` }, payload });
    assert.equal(result.statusCode, code, result.body);
    return result.json();
  };
  const run = async (taskID: string, payload: object) => {
    const started = await post(`/api/tasks/${taskID}/runs`, payload, 202);
    for (let attempt = 0; attempt < 250; attempt++) {
      const latest = store.task(taskID);
      if (latest.receipt?.runID === started.id && !["planning", "executing"].includes(latest.status)) return latest;
      await delay(20);
    }
    throw new Error("run did not finish");
  };
  try {
    const group = await post("/api/groups", { name: "简历查证", memberIDs: ["resume", "zhuma"] });
    const question = await post("/api/tasks", { groupID: group.id, mode: "inspect", prompt: "解释一下指数退避" });
    const response = await run(question.id, { mentions: ["zhuma"] });
    assert.equal(response.status, "completed");
    assert.match(response.receipt?.conclusion ?? "", /倍数增加/);
    const sourceRequest = await run(question.id, { mentions: ["zhuma"], answer: "查证当前仓库的退避源码" });
    assert.equal(sourceRequest.status, "awaiting_user");
    assert.match(sourceRequest.receipt?.conclusion ?? "", /选择要查证的仓库/);

    const path = await groupFixtureRepo(t);
    store.put("repository", { id: "resume-verified", name: "ExampleService", path, defaultRef: "HEAD" });
    const prompt = "核实 ExampleService 项目实现，再写成一条简历经历";
    const route = async (message: string, taskID?: string) => {
      const { turnID, ...route } = await post(`/api/groups/${group.id}/route`, { message, taskID });
      assert.ok(turnID);
      return route;
    };
    assert.deepEqual(await route(prompt), { action: "new_task", ownerId: "resume" });
    const task = await post("/api/tasks", { groupID: group.id, mode: "resume", prompt });
    const waiting = await run(task.id, { autoClaim: true });
    assert.equal(waiting.status, "awaiting_user");
    assert.deepEqual(waiting.receipt?.resumeQuestionnaire, { projectName: "ExampleService" });
    assert.equal(waiting.evidenceHandoff?.repository?.id, "resume-verified");
    assert.ok(waiting.receipt?.evidenceSource);
    const drafted = await run(task.id, { resumeQuestionnaire: { runID: waiting.receipt.runID,
      fields: { projectName: "ExampleService", target: "后端开发", contribution } } });
    assert.equal(drafted.status, "completed", drafted.receipt?.conclusion);
    assert.ok(drafted.receipt?.resume);
    assert.deepEqual(drafted.receipt.evidenceSource, waiting.receipt.evidenceSource);
    const save = (receipt: NonNullable<Task["receipt"]>) => post(`/api/workspace-memory/resume/${receipt.runID}`, { taskID: task.id, title: "后端版" });
    assert.deepEqual((await save(drafted.receipt)).draft, drafted.receipt.resume);

    let previous = drafted.receipt;
    for (const answer of ["第二条短一点", "第二条再短一点"]) {
      assert.deepEqual(await route(answer, task.id), { action: "continue", ownerId: "resume", taskID: task.id });
      const updated = await run(task.id, { autoClaim: true, answer });
      assert.equal(updated.id, task.id);
      assert.equal(updated.status, "completed", updated.receipt?.conclusion);
      assert.ok(updated.receipt?.resume && previous.resume);
      const expected = structuredClone(previous.resume);
      expected.highlights[1]!.text = expected.highlights[1]!.text.slice(0, -2);
      assert.deepEqual(updated.receipt.resume, expected);
      assert.deepEqual(updated.receipt.citations, previous.citations);
      assert.deepEqual(updated.receipt.evidenceSource, previous.evidenceSource);
      assert.deepEqual((await save(updated.receipt)).evidenceSource, previous.evidenceSource);
      previous = updated.receipt;
    }
    const source = previous.evidenceSource!;
    const evidence = await app.inject({ headers, url: `/api/tasks/${source.taskID}/runs/${source.runID}/evidence/${previous.citations[0]!.evidenceID}` });
    assert.equal(evidence.statusCode, 200, evidence.body);
    assert.match(evidence.json().text, /export const answer/);
    assert.equal(store.events(task.id, 0).filter(({ type }) => type === "dot_question").length, 1);
  } finally {
    await app.close();
    store.close();
  }
});
