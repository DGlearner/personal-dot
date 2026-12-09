import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { createOperation } from "../src/http/operation.js";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import { createApp } from "../src/server.js";
import { digest } from "../src/utils.js";

test("a second server cannot recover a live database, and an abrupt exit permits recovery and safe replay", { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "personal-dot-recovery-"));
  const path = join(directory, "history.sqlite");
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { createApp } from './src/server.ts';
    import { Store } from './src/infra/db.ts';
    import { GitWorkspace } from './src/infra/git.ts';
    import { digest } from './src/utils.ts';
    const store = new Store(process.argv[1]);
    const app = createApp({ store, git: new GitWorkspace() });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const task = { id: 'active', dotID: 'resume', mode: 'resume', prompt: '旧任务', status: 'executing', runID: 'run-1', createdAt: new Date().toISOString() };
    store.saveTask(task);
    store.put('run', { id: task.runID, taskID: task.id, status: task.status });
    store.put('operation', { id: 'safe-retry-key', fingerprint: digest(['/api/dots', { name: '续接' }]), state: 'running', recovery: 'retryable' });
    store.put('operation', { id: 'legacy-unknown', fingerprint: digest(['/api/tasks/active/runs', {}]), state: 'running', resource: task.id });
    store.put('operation', { id: 'cancel-pending', fingerprint: digest(['/api/tasks/active/cancel', {}]), state: 'running', recovery: 'retryable', cancelRunID: task.runID, resource: task.id });
    console.log(address);
  `, "--", path], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const exited = once(child, "exit");
  let output = "";
  child.stderr.setEncoding("utf8").on("data", (data) => { output += data; });
  const lines = createInterface({ input: child.stdout });
  let store: Store | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  const headers = { host: "127.0.0.1" };
  try {
    const address = await Promise.race([once(lines, "line").then(([line]) => String(line)), exited.then(() => { throw new Error(output); })]);
    const committed = await fetch(address + "/api/dots", { method: "POST", headers: {
      "Content-Type": "application/json", "Idempotency-Key": "lost-response-key",
    }, body: JSON.stringify({ name: "已提交" }) });
    assert.equal(committed.status, 200);
    await committed.body?.cancel();

    store = new Store(path);
    app = createApp({ store, git: new GitWorkspace() });
    await assert.rejects(app.listen({ host: "127.0.0.1", port: 0 }), /DATABASE_BUSY/);
    assert.equal(store.task("active").status, "executing");
    assert.equal(store.get<{ state: string }>("operation", "legacy-unknown")?.state, "running");
    await app.close();

    child.kill("SIGKILL");
    await exited;
    app = createApp({ store, git: new GitWorkspace() });
    const ready = app;
    const post = (url: string, key: string, payload: object) => ready.inject({ method: "POST", url,
      headers: { ...headers, "idempotency-key": key }, payload });
    await app.ready();
    assert.equal(store.task("active").status, "awaiting_user");
    assert.equal(store.get<{ reason: string }>("run", "run-1")?.reason, "RUN_INTERRUPTED");
    assert.equal(store.events("active", 0).length, 1);
    assert.equal((await post("/api/tasks/active/cancel", "cancel-pending", {})).json().status, "awaiting_user");
    assert.equal((await post("/api/dots", "safe-retry-key", { name: "不同" })).statusCode, 409);
    const retried = await post("/api/dots", "safe-retry-key", { name: "续接" });
    assert.equal(retried.statusCode, 200, retried.body);
    assert.deepEqual((await post("/api/dots", "safe-retry-key", { name: "续接" })).json(), retried.json());
    const lostResponse = await post("/api/dots", "lost-response-key", { name: "已提交" });
    assert.equal(lostResponse.statusCode, 200);
    assert.equal(store.list("custom_dot").length, 2);
    assert.equal((await ready.inject({ url: "/api/operations?resource=active", headers })).json()[0].id, "legacy-unknown");
    assert.equal((await post("/api/tasks/active/runs", "new-run-key", {})).json().error, "OPERATION_UNKNOWN");
    const resolved = await post("/api/operations/legacy-unknown/resolve", "resolve-unknown-key", { note: "已检查任务状态" });
    assert.equal(resolved.statusCode, 200, resolved.body);
    assert.equal((await post("/api/tasks/active/runs", "legacy-unknown", {})).json().error, "OPERATION_RESOLVED");
    assert.equal((await post("/api/tasks/active/runs", "another-run-key", {})).statusCode, 202);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited.catch(() => {});
    lines.close();
    await app?.close();
    store?.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("a synchronous operation rolls back its domain changes when its receipt cannot be serialized", async () => {
  const store = new Store(":memory:");
  try {
    const operation = createOperation(store);
    const request = { headers: { "idempotency-key": "atomic-request" }, url: "/test", body: {} };
    await assert.rejects(operation(request, "entity", false, () => {
      store.transaction(() => store.put("example", { id: "entity" }));
      return { invalid: 1n };
    }), /BigInt/);
    assert.equal(store.get("example", "entity"), undefined);
    assert.equal(store.get("operation", "atomic-request"), undefined);
  } finally { store.close(); }
});
