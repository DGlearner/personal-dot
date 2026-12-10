import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type ToolCall } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createApp } from "../src/server.js";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import { fixtureModel } from "../src/infra/model.js";
import type { Task } from "../src/types.js";

test("resume drafts accept only matching evidence and require an explicit save", async () => {
  const store = new Store(":memory:");
  const app = createApp({ store, git: new GitWorkspace() });
  const headers = { host: "localhost", "content-type": "application/json" };
  const post = (url: string, payload: object) => app.inject({
    method: "POST", url, payload, headers: { ...headers, "idempotency-key": randomUUID() },
  });
  const get = (url: string) => app.inject({ url, headers });
  try {
    for (const id of ["sample", "other"]) {
      store.put("repository", { id, name: id, path: "/synthetic", defaultRef: "HEAD" });
    }
    store.put("chat_group", { id: "joint", name: "简历协作", memberIDs: ["zhuma", "resume"] });
    store.put("chat_group", { id: "other-group", name: "其他协作", memberIDs: ["zhuma", "resume"] });
    const source: Task = {
      id: "source", dotID: "zhuma", mode: "inspect", repositoryID: "sample", groupID: "joint",
      baseCommitSha: "a".repeat(40), status: "completed", prompt: "查证",
      writeAuthorized: false, allowedPaths: [], worktreePath: null,
      createdAt: new Date().toISOString(),
    };
    store.saveTask(source);
    store.event(source.id, "source-run", "run_stopped", { status: "completed", receipt: {
      claims: [
        { id: "supported", conclusion: "包含工单检索", support: "supported", evidenceIDs: ["cite-a"] },
        { id: "insufficient", conclusion: "性能量化未验证", support: "insufficient", evidenceIDs: ["cite-b"] },
      ],
      citations: [{ evidenceID: "cite-a" }, { evidenceID: "cite-b" }],
    } });
    const resumeInput = { projectName: "独立项目", projectSummary: "一个工单应用", target: "后端开发", contribution: "我实现了工单搜索和分页", period: "2026.02 – 2026.03", techStack: ["Spring Boot", "Redis"] };
    const reference = { sourceTaskID: source.id, sourceRunID: "source-run" };
    const create = (fields: typeof resumeInput & Partial<typeof reference>, scope = {}) =>
      post("/api/tasks", { mode: "resume", prompt: "生成项目经历", resumeInput: fields, ...scope });
    assert.equal((await create({ ...resumeInput, ...reference })).statusCode, 400);
    assert.equal((await create({ ...resumeInput, ...reference }, { groupID: "other-group" })).statusCode, 400);
    assert.equal((await create({ ...resumeInput, ...reference }, { groupID: "joint", repositoryID: "other" })).statusCode, 400);
    for (const evidence of [undefined, reference]) {
      const created = await create({ ...resumeInput, ...evidence }, evidence ? { groupID: "joint" } : {});
      assert.equal(created.statusCode, 200, created.body);
      const task = created.json() as Task;
      assert.equal(task.dotID, "resume");
      assert.equal(task.repositoryID, null);
      assert.deepEqual(task.evidenceHandoff?.citations.map(({ evidenceID }) => evidenceID),
        evidence ? ["cite-a"] : undefined);
      const started = await post("/api/tasks/" + task.id + "/runs", {});
      assert.equal(started.statusCode, 202, started.body);
      const runID = started.json().id;
      for (let attempt = 0; attempt < 100 && ["planning", "executing"].includes(store.task(task.id).status); attempt++)
        await delay(20);
      const done = store.task(task.id);
      assert.equal(done.status, "completed");
      assert.equal(done.receipt?.resume?.highlights[0]?.contributionQuote, resumeInput.contribution);
      const draft = done.receipt?.resume;
      assert.ok(draft && "period" in draft);
      assert.equal(draft.project, resumeInput.projectName);
      assert.equal(draft.period, resumeInput.period);
      assert.deepEqual(draft.techStack, resumeInput.techStack);
      assert.ok(draft.highlights.every(({ title }) => title.trim()));
      assert.match(done.receipt?.conclusion ?? "", /技术栈：Spring Boot \/ Redis/);
      assert.equal(done.receipt?.evidenceSource?.runID, evidence?.sourceRunID);
      assert.equal((await get("/api/workspace-memory/resume")).json().saved.some(({ id }: { id: string }) => id === runID), false);
      const url = "/api/workspace-memory/resume/" + runID;
      assert.equal((await post(url, { taskID: "source", title: "错误来源" })).statusCode, 404);
      const saved = await post(url, { taskID: task.id, title: "后端版" });
      assert.equal(saved.statusCode, 200, saved.body);
      assert.equal((await post(url, { taskID: task.id, title: "重复保存" })).json().title, "后端版");

      for (const message of ["skill中一般含有多少层信息", "谢谢，先聊一下其他内容。", "写简历之前需要准备哪些资料？"]) {
        const followUp = await post("/api/tasks/" + task.id + "/runs", { answer: message });
        assert.equal(followUp.statusCode, 202, followUp.body);
        for (let attempt = 0; attempt < 100 && ["planning", "executing"].includes(store.task(task.id).status); attempt++)
          await delay(20);
        const answered = store.task(task.id);
        assert.equal(answered.status, "completed", message);
        assert.equal(answered.receipt?.resume, undefined, message);
        assert.ok(answered.receipt?.conclusion.trim(), message);
        assert.ok(!store.events(task.id, 0).some(({ runID, type, data }) =>
          runID === followUp.json().id && type === "tool_started" && (data as { name?: string }).name === "record_resume",
        ), message);
      }

      const revision = await post("/api/tasks/" + task.id + "/runs", { answer: "可以再生成一版简历吗？" });
      assert.equal(revision.statusCode, 202, revision.body);
      for (let attempt = 0; attempt < 100 && ["planning", "executing"].includes(store.task(task.id).status); attempt++)
        await delay(20);
      assert.equal(store.task(task.id).receipt?.resume?.project, resumeInput.projectName);
    }
    assert.equal((await get("/api/workspace-memory/resume")).json().saved.length, 2);
  } finally {
    await app.close();
    store.close();
  }
});

test("resume questionnaire accepts only the run that requested it", async () => {
  const store = new Store(":memory:");
  const app = createApp({ store, git: new GitWorkspace() });
  const post = (url: string, payload: object) => app.inject({
    method: "POST", url, payload,
    headers: { host: "localhost", "content-type": "application/json", "idempotency-key": randomUUID() },
  });
  try {
    const created = await post("/api/tasks", { mode: "resume", prompt: "帮我写一段实习项目经历" });
    assert.equal(created.statusCode, 200, created.body);
    const task = created.json() as Task;
    const path = "/api/tasks/" + task.id + "/runs";
    const requested = await post(path, {});
    assert.equal(requested.statusCode, 202, requested.body);
    for (let attempt = 0; attempt < 100 && ["planning", "executing"].includes(store.task(task.id).status); attempt++)
      await delay(20);
    const waiting = store.task(task.id);
    assert.equal(waiting.status, "awaiting_user");
    assert.ok(waiting.receipt?.resumeQuestionnaire);
    const runID = requested.json().id;
    assert.equal(waiting.receipt.runID, runID);
    const fields = { projectName: "工单应用", target: "后端开发", contribution: "实现了工单分页" };
    assert.equal((await post(path, { resumeQuestionnaire: { runID: "stale-run", fields } })).statusCode, 409);
    store.saveTask({ ...waiting, receipt: { ...waiting.receipt, runID: "stale-run" } });
    assert.equal((await post(path, { resumeQuestionnaire: { runID, fields } })).statusCode, 409);
    assert.equal(store.task(task.id).resumeInput, undefined);
    store.saveTask(waiting);
    assert.equal((await post(path, { resumeQuestionnaire: { runID, fields } })).statusCode, 202);
    for (let attempt = 0; attempt < 100 && ["planning", "executing"].includes(store.task(task.id).status); attempt++)
      await delay(20);
    assert.equal(store.task(task.id).receipt?.resume?.project, fields.projectName);
    assert.equal((await post(path, { resumeQuestionnaire: { runID, fields } })).statusCode, 409);
  } finally {
    await app.close();
    store.close();
  }
});

test("shortening a numbered highlight produces a separately savable draft", async () => {
  const store = new Store(":memory:");
  const fixture = fixtureModel({ dotID: "resume", mode: "resume" } as Task);
  const quote = "实现工单查询和分页";
  const baseline = ["解决工单查询困难，实现按状态搜索", "实现了工单列表分页功能", "为运维阶段补充了回归测试"];
  const app = createApp({ store, git: new GitWorkspace(), model: {
    ...fixture,
    streamFn(model, context) {
      const user = context.messages.at(-1);
      assert.equal(user?.role, "user");
      const text = typeof user.content === "string" ? user.content :
        user.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
      const input = JSON.parse(text);
      const writing = getCurrentTools(context.messages).some(({ name }) => name === "record_resume");
      const question = input.question as string;
      const consulting = question.endsWith("有什么好处？") || question.endsWith("怎么写？");
      assert.equal(writing, !consulting, question);
      const previous = input.previousResumeDraft?.highlights?.map(({ text }: { text: string }) => text);
      const revision = question.includes("第二条") ? 1 : question.includes("第三条") ? 2 : -1;
      if (writing && revision >= 0) assert.ok(previous, question);
      const highlights = (previous ?? baseline).map((text: string, index: number) => ({
        title: "亮点 " + (index + 1),
        text: index === revision ? text.slice(0, -2) : text,
        contributionQuote: quote,
        evidenceIDs: [],
      }));
      const stream = createAssistantMessageEventStream();
      const reason = writing ? "toolUse" : "stop";
      stream.push({ type: "done", reason, message: {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: reason,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: writing
          ? [{ type: "toolCall", id: "resume", name: "record_resume", arguments: { overview: "工单应用", highlights } }]
          : [{ type: "text", text: "缩短后更容易定位重点。" }],
      } });
      return stream;
    },
  } });
  const headers = { host: "localhost", "content-type": "application/json" };
  const post = (url: string, payload: object) => app.inject({
    method: "POST", url, payload, headers: { ...headers, "idempotency-key": randomUUID() },
  });
  try {
    const created = await post("/api/tasks", { mode: "resume", prompt: "生成项目经历",
      resumeInput: { projectName: "工单项目", target: "后端开发", contribution: quote },
    });
    assert.equal(created.statusCode, 200, created.body);
    const task = created.json() as Task;
    const path = "/api/tasks/" + task.id;
    async function run(answer?: string) {
      const started = await post(path + "/runs", { answer });
      assert.equal(started.statusCode, 202, started.body);
      for (let attempt = 0; attempt < 100 && ["planning", "executing"].includes(store.task(task.id).status); attempt++)
        await delay(20);
      const current = (await app.inject({ url: path, headers })).json().task as Task;
      assert.equal(current.status, "completed", current.receipt?.conclusion);
      assert.equal(current.receipt?.runID, started.json().id);
      return current.receipt!;
    }
    const original = await run();
    const revisions = [
      ["把第二条改短一点", 1],
      ["把第二条写得更简短一些", 1],
      ["第三条再短一点", 2],
    ] as const;
    let previous = original;
    for (const [answer, index] of revisions) {
      const consult = await run("把第二条改短一点有什么好处？");
      assert.equal(consult.resume, undefined);
      const revised = await run(answer);
      assert.ok(revised.resume && previous.resume);
      assert.notEqual(revised.runID, previous.runID);
      assert.deepEqual(revised.resume.highlights.map(({ text }) => text),
        previous.resume.highlights.map(({ text }, position) => position === index ? text.slice(0, -2) : text));
      const saved = await post("/api/workspace-memory/resume/" + revised.runID, { taskID: task.id, title: answer });
      assert.equal(saved.statusCode, 200, saved.body);
      assert.deepEqual(saved.json().draft, revised.resume);
      previous = revised;
    }
  } finally {
    await app.close();
    store.close();
  }
});

test("project conversation and writing advice leave resume tools off until a draft is requested", async () => {
  const store = new Store(":memory:");
  const fixture = fixtureModel({ dotID: "resume", mode: "resume" } as Task);
  const userQuote = "我实现了工单分页";
  const projectFact = "筑码确认项目提供工单分页接口";
  const seen: string[][] = [];
  const app = createApp({ store, git: new GitWorkspace(), model: {
    ...fixture,
    streamFn(model, context) {
      const names = getCurrentTools(context.messages).map(({ name }) => name)
        .filter((name) => name === "request_resume_questionnaire" || name === "record_resume");
      seen.push(names);
      const last = context.messages.at(-1);
      assert.equal(last?.role, "user");
      const raw = typeof last.content === "string" ? last.content :
        last.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
      const input = JSON.parse(raw);
      const preflight = input.question.includes("面试预答");
      assert.equal(getCurrentSystemPrompt(context.messages).includes("# 简历面试预答"), preflight);
      if (preflight) {
        assert.equal(input.interviewPrepMaterial.resume.highlights[2].text, "补齐分页用例");
        assert.equal(input.interviewPrepMaterial.confirmed.contribution, userQuote);
        assert.equal(input.resumeMaterial, undefined);
      }
      const name = names[0];
      const stream = createAssistantMessageEventStream();
      const reason = name ? "toolUse" : "stop";
      const argumentsByTool: ToolCall["arguments"] = name === "request_resume_questionnaire"
        ? { projectName: "工单系统", projectSummary: projectFact, contribution: projectFact }
        : name === "record_resume" ? (() => {
            assert.equal(input.resumeMaterial.contribution, userQuote);
            assert.equal(input.resumeMaterial.projectSummary, projectFact);
            const texts = ["实现工单查询", "补充检索回归", "补充了工单分页用例"];
            if (input.question.includes("第三条")) {
              assert.equal(input.previousResumeDraft.highlights[2].text, texts[2]);
              texts[2] = "补齐分页用例";
            }
            return { overview: "工单协作应用", highlights: texts.map((text, i) => ({
              title: "亮点 " + (i + 1), text, contributionQuote: userQuote, evidenceIDs: [],
            })) };
          })() : {};
      stream.push({ type: "done", reason, message: {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: reason,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: name
          ? [{ type: "toolCall", id: "write", name, arguments: argumentsByTool }]
          : [{ type: "text", text: preflight ? "预答：分页效果的验证口径是什么？" : "可以围绕具体问题和已验证的结果组织材料。" }],
      } });
      return stream;
    },
  } });
  const post = (url: string, payload: object) => app.inject({
    method: "POST", url, payload,
    headers: { host: "localhost", "content-type": "application/json", "idempotency-key": randomUUID() },
  });
  try {
    store.put("chat_group", { id: "group", name: "协作", memberIDs: ["resume", "zhuma"] });
    const created = await post("/api/tasks", { mode: "resume", groupID: "group", prompt: "聊聊这个工单项目，" + userQuote });
    assert.equal(created.statusCode, 200, created.body);
    const task = created.json() as Task;
    const path = "/api/tasks/" + task.id + "/runs";
    async function run(payload: object) {
      const started = await post(path, payload);
      assert.equal(started.statusCode, 202, started.body);
      for (let attempt = 0; attempt < 100 && ["planning", "executing"].includes(store.task(task.id).status); attempt++)
        await delay(20);
      return store.task(task.id).receipt!;
    }
    assert.equal((await run({})).resumeQuestionnaire, undefined);
    store.event(task.id, "checked", "dot_answer", { from: "zhuma", to: "resume", answer: projectFact });
    assert.equal((await run({ answer: "项目经历怎样写得好？" })).resume, undefined);
    const asked = await run({ answer: "请写成条目" });
    assert.deepEqual(asked.resumeQuestionnaire, { projectName: "工单系统", projectSummary: projectFact });
    const draft = await run({ resumeQuestionnaire: { runID: asked.runID, fields: {
      ...asked.resumeQuestionnaire as object, target: "后端开发", contribution: userQuote,
    } } });
    assert.equal(draft.resume?.highlights[2].text, "补充了工单分页用例");
    const revised = await run({ answer: "第三条再短一点" });
    assert.equal(revised.resume?.highlights[2].text, "补齐分页用例");
    const prep = await run({ answer: "基于当前简历条目，帮我做面试预答。" });
    assert.match(prep.conclusion, /分页效果的验证口径/);
    assert.equal(prep.resume, undefined);
    assert.deepEqual(seen, [[], [], ["request_resume_questionnaire"], ["record_resume"], ["record_resume"], []]);
  } finally {
    await app.close();
    store.close();
  }
});

test("saved resume revisions keep original evidence attached to the original text", async () => {
  const store = new Store(":memory:");
  const citation = (evidenceID: string) => ({ evidenceID, path: "app.ts", startLine: 1, endLine: 2,
    commitSha: "a".repeat(40), contentDigest: evidenceID });
  const fixture = fixtureModel({ mode: "resume", dotID: "resume" } as Task);
  const originalContribution = "参与工单检索与分页实现";
  const originalHighlights = [
    { title: "查询", text: "参与工单检索实现", contributionQuote: originalContribution, evidenceIDs: ["search"] },
    { title: "分页", text: "参与分页实现", contributionQuote: originalContribution, evidenceIDs: ["pagination"] },
  ];
  const app = createApp({ store, git: new GitWorkspace(), model: {
    ...fixture,
    streamFn(model) {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "toolUse", message: {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        stopReason: "toolUse", usage: {
          input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        content: [{ type: "toolCall", id: "save", name: "record_resume",
          arguments: { overview: "工单协作", highlights: originalHighlights } }],
      } });
      return stream;
    },
  } });
  const headers = { host: "localhost", "content-type": "application/json" };
  const post = (url: string, payload: object) => app.inject({
    method: "POST", url, payload, headers: { ...headers, "idempotency-key": randomUUID() },
  });
  const get = (url: string) => app.inject({ url, headers }).then((response) => response.json());
  const date = "2026-12-09";
  try {
    const initial = await post("/api/tasks", { mode: "resume", prompt: "生成项目经历", resumeInput: {
      projectName: "工单", target: "后端", contribution: originalContribution,
    } });
    assert.equal(initial.statusCode, 200, initial.body);
    const task = initial.json() as Task;
    const refs = [citation("search"), citation("pagination")];
    store.saveTask({ ...task, evidenceHandoff: {
      sourceTaskID: "code-source", sourceRunID: "code-run", claims: [], citations: refs,
    } });
    const started = await post("/api/tasks/" + task.id + "/runs", {});
    assert.equal(started.statusCode, 202, started.body);
    const runID = started.json().id;
    for (let i = 0; i < 100 && ["planning", "executing"].includes(store.task(task.id).status); i++) await delay(20);
    assert.equal(store.task(task.id).receipt?.resume?.highlights.length, 2);
    const path = "/api/workspace-memory/resume/" + runID;
    const archived = await post(path, { taskID: task.id, title: "初稿", resumeDate: date });
    assert.equal(archived.statusCode, 200, archived.body);
    const first = archived.json();
    assert.equal(first.verification.status, "original");
    assert.deepEqual(first.citations, refs);
    const original = first.original;
    const titleOnly = await post(path + "/edit", { title: "新标题", resumeDate: date, content: original.content });
    assert.equal(titleOnly.statusCode, 200, titleOnly.body);
    assert.equal(titleOnly.json().verification.status, "original");
    assert.deepEqual(titleOnly.json().citations, refs);

    const perItem = await post(path + "/edit", { title: "逐条编辑", resumeDate: date,
      highlightEdits: [{ index: 0, text: "主导工单检索且提升40%" }],
    });
    assert.equal(perItem.statusCode, 200, perItem.body);
    const partial = perItem.json();
    assert.equal(partial.verification.status, "partially_edited");
    assert.deepEqual(partial.verification.highlights.map(({ status }: { status: string }) => status), ["needs_review", "original"]);
    assert.deepEqual(partial.citations, [refs[1]]);
    assert.deepEqual(partial.original, original);
    const restored = await post(path + "/edit", { title: "恢复原亮点", resumeDate: date,
      highlightEdits: [{ index: 0, text: "参与工单检索实现" }],
    });
    assert.equal(restored.json().verification.status, "original");

    const altered = original.content.replace("参与工单检索实现", "主导工单检索且提升40%");
    const edited = await post(path + "/edit", { title: "全文编辑", resumeDate: date, content: altered });
    assert.equal(edited.statusCode, 200, edited.body);
    const reopened = (await get(path)).saved;
    assert.equal(reopened.content, altered);
    assert.equal(reopened.verification.status, "needs_review");
    assert.deepEqual(reopened.citations, []);
    assert.equal(reopened.evidenceSource, undefined);
    assert.ok(reopened.draft.highlights.every(({ evidenceIDs }: { evidenceIDs: string[] }) => !evidenceIDs.length));
    assert.deepEqual(reopened.original, original);
    assert.deepEqual((await get("/api/workspace-memory/resume")).saved, [reopened]);

    const { verification: _verification, original: _original, ...legacy } = first;
    store.put("workspace_resume", { ...legacy, content: altered });
    const legacyReopened = (await get(path)).saved;
    assert.equal(legacyReopened.verification.status, "needs_review");
    assert.deepEqual(legacyReopened.citations, []);
    assert.deepEqual(legacyReopened.original.citations, refs);
  } finally {
    await app.close();
    store.close();
  }
});
