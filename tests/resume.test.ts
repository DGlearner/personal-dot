import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createApp } from "../src/server.js";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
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
    }
    assert.equal((await get("/api/workspace-memory/resume")).json().saved.length, 2);
  } finally {
    await app.close();
    store.close();
  }
});
