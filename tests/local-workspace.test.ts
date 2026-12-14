import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Store } from "../src/infra/db.js";
import { resumePdfStorage } from "../src/infra/resume-pdf-storage.js";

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
