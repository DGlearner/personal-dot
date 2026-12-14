import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Store } from "../src/infra/db.js";
import { resumePdfStorage } from "../src/infra/resume-pdf-storage.js";
import { GitWorkspace } from "../src/infra/git.js";
import { createApp } from "../src/server.js";

test("toolbar save and dismiss close the matching prompt without clearing unrelated pending work", async () => {
  const store = new Store(":memory:");
  const app = createApp({ store, git: new GitWorkspace() });
  try {
    store.put("task", { id: "t", dotID: "review", prompt: "demo", status: "completed" });
    for (const id of ["save", "dismiss"]) {
      store.event("t", id, "run_stopped", { status: "completed", receipt: {
        review: { draftID: id, quote: id, practice: "", feedback: "demo" },
      } });
      store.put("review_pending", { id: "t", reviewStartNew: true, reviewSaveTitleFor: id });
      const response = await app.inject({ method: "POST",
        url: "/api/workspace-memory/review/" + id + (id === "dismiss" ? "/dismiss" : ""),
        headers: { host: "127.0.0.1", "idempotency-key": "toolbar-" + id },
        payload: id === "save" ? { taskID: "t", title: "demo" } : { taskID: "t" },
      });
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(store.get("review_pending", "t"), { id: "t", reviewStartNew: true });
    }
  } finally { await app.close(); store.close(); }
});

test("live WAL backup restores committed events, PDF bytes and pending actions only into an empty workspace", async t => {
  const root = await mkdtemp(join(tmpdir(), "dot-local-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const fresh = join(root, "new");
  await mkdir(fresh);
  const cli = resolve("scripts/workspace-snapshot.mjs");
  const run = (cwd: string, action: string, path: string) =>
    execFileSync(process.execPath, [cli, action, path], { cwd, stdio: "pipe" });
  const db = join(".runtime", "personal-dot.sqlite");
  const store = new Store(join(root, db));
  const file = join(root, "snapshot.sqlite");
  const bytes = Buffer.from("%PDF-test");
  try {
    resumePdfStorage(store).save("pdf", bytes);
    store.event("t", "r", "run_started", { answer: "hello" });
    store.put("review_pending", { id: "t", reviewSaveTitleFor: "r" });
    run(root, "backup", file);
    store.event("t", "r", "run_stopped", {});
    assert.throws(() => run(root, "backup", file), /拒绝覆盖/);
    assert.throws(() => run(root, "restore", file), /拒绝覆盖/);
    assert.equal(store.events("t", 0).length, 2);
  } finally { store.close(); }
  const invalid = join(root, "invalid.sqlite");
  await writeFile(invalid, "not SQLite");
  assert.throws(() => run(fresh, "restore", invalid));
  assert.equal(existsSync(join(fresh, db)), false);
  run(fresh, "restore", file);
  const restored = new Store(join(fresh, db));
  try {
    assert.equal(restored.events("t", 0).length, 1);
    assert.deepEqual(restored.get("review_pending", "t"), { id: "t", reviewSaveTitleFor: "r" });
    assert.deepEqual(resumePdfStorage(restored).download("pdf"), bytes);
    assert.equal(restored.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  } finally { restored.close(); }
});

test("draft lookup does not load unrelated memory and cannot revive superseded versions", () => {
  const store = new Store(":memory:");
  try {
    store.put("task", { id: "t", dotID: "review", prompt: "demo" });
    for (const [id, draftID] of [["old", "a"], ["latest", "a"], ["second", "b"], ["keep", "c"]]) {
      store.event("t", id, "run_stopped", { status: "completed", receipt: { review: { draftID, quote: id } } });
    }
    store.put("workspace_review_dismissed", { id: "latest" });
    store.put("workspace_review", { id: "other", taskID: "other-task", reviewedAt: "9999", review: { draftID: "b" } });
    store.list = () => { throw new Error("unexpected full scan"); };
    assert.deepEqual(store.currentReviewDrafts("empty"), []);
    assert.deepEqual(store.currentReviewDrafts("t").map(d => d.id), ["keep"]);
    assert.deepEqual(store.currentReviewDrafts().map(d => d.id), ["keep"]);
  } finally { store.close(); }
});
