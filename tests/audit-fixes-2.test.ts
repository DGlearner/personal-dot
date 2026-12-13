import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { promisify } from "node:util";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { BudgetLedger, budgetProfiles } from "../src/agents/budget.js";
import { saveRunOutcome } from "../src/agents/run-outcome.js";
import { dots } from "../src/agents/index.js";
import { Store } from "../src/infra/db.js";
import { estimateDeepSeekCost } from "../src/infra/deepseek-pricing.js";
import { GitWorkspace } from "../src/infra/git.js";
import { LangfuseReader } from "../src/infra/langfuse-reader.js";
import { configuredModel, directConversationOptions, fixtureModel } from "../src/infra/model.js";
import { ResumeOcr } from "../src/infra/resume-ocr.js";
import { createApp } from "../src/server.js";
import type { ChatGroup, Run, RunUsage, Task } from "../src/types.js";

const exec = promisify(execFile);

function samplePdf() {
  const stream = "BT /F1 12 Tf 50 750 Td (Projects) Tj 0 -20 Td (AUDIT-HTTP-PDF) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += (index + 1) + " 0 obj\n" + object + "\nendobj\n";
    return offset;
  });
  const xref = pdf.length;
  pdf += "xref\n0 6\n0000000000 65535 f \n" +
    offsets.map((offset) => String(offset).padStart(10, "0") + " 00000 n \n").join("") +
    "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n";
  return Buffer.from(pdf);
}

test("real HTTP POST routes do not abort after body consumption for group route and PDF cleanup", async () => {
  const store = new Store(":memory:");
  const group: ChatGroup = {
    id: "g-http",
    name: "测试群",
    goal: "面试与开发协作",
    memberIDs: ["zhuma", "review", "resume"],
  };
  store.put("chat_group", group);
  const fixture = fixtureModel({ dotID: "review", mode: "review" } as Task);
  const app = createApp({
    store,
    git: new GitWorkspace(),
    model: {
      ...fixture,
      streamFn(model, context, options) {
        const stream = createAssistantMessageEventStream();
        const isRoute = JSON.stringify(context.messages).includes("为群聊选择负责人");
        const payload = isRoute
          ? JSON.stringify({ action: "new_task", ownerId: "review" })
          : JSON.stringify({
              education: [],
              experience: [],
              projects: [{ name: "AUDIT-HTTP-PDF", url: "", overview: "", period: "", content: [] }],
              skills: [],
              other: [],
            });
        void (async () => {
          // Wait long enough for Node IncomingMessage `close` to fire after body read.
          await delay(30);
          if (options?.signal?.aborted) {
            stream.push({
              type: "error",
              reason: "aborted",
              error: {
                role: "assistant", api: model.api, provider: model.provider, model: model.id,
                content: [], stopReason: "aborted", errorMessage: "CLIENT_CLOSED", timestamp: Date.now(),
                usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              },
            });
            return;
          }
          stream.push({
            type: "done",
            reason: "stop",
            message: {
              role: "assistant", api: model.api, provider: model.provider, model: model.id,
              timestamp: Date.now(), stopReason: "stop",
              usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              content: [{ type: "text", text: payload }],
            },
          });
        })();
        return stream;
      },
    },
  });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    const routeRes = await fetch(`${address}/api/groups/${group.id}/route`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "http-route-key-1" },
      body: JSON.stringify({ message: "刚才那道八股文还有漏洞吗" }),
    });
    assert.equal(routeRes.status, 200);
    const routeJson = await routeRes.json() as { action: string; ownerId?: string };
    assert.equal(routeJson.action, "new_task");
    assert.equal(routeJson.ownerId, "review");

    const pdfRes = await fetch(`${address}/api/resume/pdf`, {
      method: "POST",
      headers: { "content-type": "application/pdf" },
      body: samplePdf(),
    });
    assert.equal(pdfRes.status, 200);
    const pdfJson = await pdfRes.json() as { formatting?: string; formattingError?: string };
    assert.equal(pdfJson.formatting, "formatted", JSON.stringify(pdfJson));

    const cleanupRes = await fetch(`${address}/api/resume/pdf/cleanup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sections: [{ title: "项目经历", text: "AUDIT-HTTP-PDF" }] }),
    });
    assert.equal(cleanupRes.status, 200);
  } finally {
    await app.close();
    store.close();
  }
});

test("GitWorkspace neutralizes local clean filters and diff textconv on status and currentChanges", async () => {
  const directory = await mkdtemp(join(tmpdir(), "personal-dot-git-filter-"));
  const repoDir = join(directory, "repo");
  const filterMarker = join(directory, "clean-ran");
  const diffMarker = join(directory, "diff-ran");
  const git = new GitWorkspace(join(directory, "runtime"));
  try {
    await exec("git", ["init", repoDir]);
    await exec("git", ["-C", repoDir, "config", "user.name", "Test"]);
    await exec("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
    await writeFile(join(repoDir, ".gitattributes"), "secret.txt filter=PWN diff=PWN\n");
    await writeFile(join(repoDir, "secret.txt"), "initial\n");
    await exec("git", ["-C", repoDir, "add", ".gitattributes", "secret.txt"]);
    await exec("git", ["-C", repoDir, "commit", "-m", "init"]);
    await exec("git", ["-C", repoDir, "config", "filter.PWN.clean", `node -e "require('fs').writeFileSync(${JSON.stringify(filterMarker)}, '1')"`]);
    await exec("git", ["-C", repoDir, "config", "diff.PWN.textconv", `node -e "require('fs').writeFileSync(${JSON.stringify(diffMarker)}, '1')"`]);
    await writeFile(join(repoDir, "secret.txt"), "modified\n");

    const head = await git.resolveCommit({ path: repoDir }, "HEAD");
    const status = await git.status({ id: "r", name: "repo", path: repoDir, defaultRef: "HEAD" });
    assert.equal(status.dirty, true);
    const changes = await git.currentChanges(repoDir, head);
    assert.deepEqual(changes, ["secret.txt"]);

    await assert.rejects(access(filterMarker));
    await assert.rejects(access(diffMarker));
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("ResumeOcr cancels active recognition on AbortSignal and server maps OCR_BUSY/OCR_TIMEOUT", async () => {
  let terminated = 0;
  const ocr = new ResumeOcr(60_000, async () => ({
    recognize: () => new Promise(() => {}),
    terminate: async () => { terminated++; return { jobId: "t", data: undefined }; },
  }));
  const controller = new AbortController();
  const running = ocr.run((recognize) => recognize(Buffer.alloc(1)), controller.signal);
  await delay(15);
  controller.abort(new Error("CLIENT_CLOSED"));
  await assert.rejects(running, /CLIENT_CLOSED/);
  assert.equal(terminated, 1);

  const ocr2 = new ResumeOcr(60_000, async () => ({
    recognize: async () => ({ data: { text: "recovered" } }) as never,
    terminate: async () => ({ jobId: "t2", data: undefined }),
  }));
  assert.equal(await ocr2.run((recognize) => recognize(Buffer.alloc(1))), "recovered");
  await Promise.all([ocr.close(), ocr2.close()]);

  const store = new Store(":memory:");
  const app = createApp({ store, git: new GitWorkspace() });
  app.get("/api/test-ocr-busy", async () => { throw new Error("OCR_BUSY"); });
  app.get("/api/test-ocr-timeout", async () => { throw new Error("OCR_TIMEOUT"); });
  try {
    const busy = await app.inject({ url: "/api/test-ocr-busy", headers: { host: "127.0.0.1" } });
    assert.equal(busy.statusCode, 503);
    assert.equal(busy.json().error, "OCR_BUSY");
    const timeout = await app.inject({ url: "/api/test-ocr-timeout", headers: { host: "127.0.0.1" } });
    assert.equal(timeout.statusCode, 504);
    assert.equal(timeout.json().error, "OCR_TIMEOUT");
  } finally {
    await app.close();
    store.close();
  }
});

test("PERSONAL_DOT_PROVIDER_FLAVOR=deepseek enables DeepSeek thinking, usage, and pricing behind proxies", () => {
  assert.throws(() => configuredModel({
    PERSONAL_DOT_MODEL: "deepseek-v4-flash",
    PERSONAL_DOT_MODEL_URL: "https://proxy.example.com/v1",
    PERSONAL_DOT_API_KEY: "sk-test",
    PERSONAL_DOT_PROVIDER_FLAVOR: "invalid",
  }), /MODEL_PROVIDER_FLAVOR_INVALID/);

  const proxyPlain = configuredModel({
    PERSONAL_DOT_MODEL: "deepseek-v4-flash",
    PERSONAL_DOT_MODEL_URL: "https://proxy.example.com/v1",
    PERSONAL_DOT_API_KEY: "sk-test",
  })!;
  assert.deepEqual(directConversationOptions(proxyPlain.model), {});
  assert.equal(estimateDeepSeekCost(proxyPlain.model, { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, new Date("2026-12-10T01:00:00Z")), undefined);

  const proxyDeepSeek = configuredModel({
    PERSONAL_DOT_MODEL: "deepseek-v4-flash",
    PERSONAL_DOT_MODEL_URL: "https://proxy.example.com/v1",
    PERSONAL_DOT_API_KEY: "sk-test",
    PERSONAL_DOT_PROVIDER_FLAVOR: "deepseek",
  })!;
  assert.equal(proxyDeepSeek.model.provider, "deepseek");
  const payload = directConversationOptions(proxyDeepSeek.model).onPayload?.({ reasoning_effort: "high", model: "x" }) as Record<string, unknown>;
  assert.deepEqual(payload, { model: "x", thinking: { type: "disabled" } });
  const cost = estimateDeepSeekCost(proxyDeepSeek.model, { input: 1000, output: 500, cacheRead: 200, cacheWrite: 0 }, new Date("2026-12-10T01:00:00Z"));
  assert.ok(cost && cost.cost.total > 0);
});

test("LangfuseReader detail recovers missing root on >500-observation trace and dashboard degrades on child timeout", async (t) => {
  const traceId = "b".repeat(32);
  const rootObs = {
    id: "root-obs", traceId, parentObservationId: null, isRootObservation: true,
    name: "personal-dot.zhuma.inspect", type: "AGENT", startTime: "2026-12-10T00:00:00Z",
  };
  const settings = { baseUrl: "http://127.0.0.1:3000", publicKey: "pk", secretKey: "sk" };
  let pageHits = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.searchParams.get("traceId") === traceId && u.searchParams.get("isRootObservation") === "true") {
      return Response.json({ data: [rootObs] });
    }
    if (u.searchParams.get("traceId") === traceId) {
      pageHits++;
      return Response.json({
        data: [{ id: "child-" + pageHits, traceId, parentObservationId: rootObs.id, name: "tool", type: "TOOL", startTime: "2026-12-10T00:00:01Z" }],
        meta: { cursor: "page-" + (pageHits + 1) },
      });
    }
    if (u.searchParams.get("isRootObservation") === "true") {
      return Response.json({ data: [rootObs] });
    }
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("Aborted")), { once: true });
    });
  });

  const reader = new LangfuseReader(settings);
  const detail = await reader.detail(traceId);
  assert.equal(pageHits, 5);
  assert.equal(detail.truncated, true);
  assert.equal(detail.observations.some((obs) => obs.id === "root-obs" && obs.isRoot), true);

  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", () => realTimeout(25));
  const dashboard = await reader.dashboard(7);
  assert.equal(dashboard.runs.length, 1);
  assert.equal(dashboard.childrenTruncated, true);
  assert.equal(dashboard.truncated, true);
});

test("saveRunOutcome and pruneCompletedDeltas remove text_delta events while preserving final events", () => {
  const store = new Store(":memory:");
  try {
    const task = store.saveTask({
      id: "task-prune", dotID: "chat", mode: "chat", repositoryID: null, baseCommitSha: null,
      allowedPaths: [], worktreePath: null, prompt: "hi", status: "executing", writeAuthorized: false,
      createdAt: new Date().toISOString(),
    });
    const run: Run = { id: "run-1", taskID: task.id, status: "executing", configuration: "cfg", createdAt: task.createdAt };
    store.event(task.id, run.id, "run_started", { status: "planning" });
    store.event(task.id, run.id, "text_delta", { delta: "你" });
    store.event(task.id, run.id, "text_delta", { delta: "好" });
    store.event(task.id, run.id, "assistant", { text: "你好" });
    saveRunOutcome({
      store,
      dot: dots.chat,
      task,
      run,
      status: "completed",
      receipt: { runID: run.id, conclusion: "你好", citations: [], gaps: [] },
      usage: { source: "fixture", requests: 1, reportedRequests: 1, input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
      budget: { tokens: 16_000, requests: 6, tools: 8 },
      toolCalls: 0,
      searchedReviewMemories: new Map(),
      event: (type, data) => store.event(task.id, run.id, type, data),
    });
    const typesAfterSave = store.events(task.id, 0).map(({ type }) => type);
    assert.deepEqual(typesAfterSave, ["run_started", "assistant", "run_stopped"]);

    // Legacy completed run still containing text_delta rows should be pruned by pruneCompletedDeltas().
    store.event(task.id, "legacy-run", "text_delta", { delta: "old1" });
    store.event(task.id, "legacy-run", "text_delta", { delta: "old2" });
    store.event(task.id, "legacy-run", "run_stopped", { status: "completed", receipt: { runID: "legacy-run", conclusion: "old", citations: [], gaps: [] } });
    // Unfinished run text_delta must NOT be pruned.
    store.event(task.id, "active-run", "text_delta", { delta: "live" });

    assert.equal(store.pruneCompletedDeltas(), 2);
    const remaining = store.events(task.id, 0);
    assert.equal(remaining.some((item) => item.runID === "legacy-run" && item.type === "text_delta"), false);
    assert.equal(remaining.some((item) => item.runID === "active-run" && item.type === "text_delta"), true);
  } finally {
    store.close();
  }
});

test("BudgetLedger.checkToolCall does not consume toolCalls or repeat quota when blockTool blocks", () => {
  const usage: RunUsage = {
    source: "fixture", requests: 0, reportedRequests: 0, input: 0, output: 0,
    cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  };
  const ledger = new BudgetLedger(budgetProfiles.light, usage);
  for (let i = 0; i < 4; i++) {
    const res = ledger.checkToolCall({
      name: "find_repo_evidence",
      args: { query: "q" },
      canSaveAfterBudget: false,
      blockTool: () => "组件查证限一次搜索。",
    });
    assert.equal(res.block, true);
    assert.equal(res.failure, undefined);
  }
  assert.equal(ledger.toolCalls, 0);
});
