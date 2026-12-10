import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createApp } from "../src/server.js";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import type { Task } from "../src/types.js";

test("task event notifications follow outer commit and discard rolled back savepoints", async () => {
  const store = new Store(":memory:");
  const seen: unknown[][] = [];
  const unsubscribe = store.subscribeTask("task", () => seen.push(store.events("task", 0).map(({ data }) => data)));
  try {
    assert.throws(() => store.transaction(() => {
      store.transaction(() => store.event("task", null, "message", "outer rollback"));
      throw new Error("roll back");
    }), /roll back/);
    await Promise.resolve();
    assert.deepEqual(seen, []);
    store.transaction(() => {
      assert.throws(() => store.transaction(() => {
        store.event("task", null, "message", "inner rollback");
        throw new Error("roll back");
      }), /roll back/);
      store.transaction(() => store.event("task", null, "message", "inner commit"));
      store.event("task", null, "message", "outer commit");
    });
    await Promise.resolve();
    assert.deepEqual(seen, [["inner commit", "outer commit"]]);
  } finally { unsubscribe(); store.close(); }
});

test("SSE replays across pages and reconnects with Last-Event-ID before streaming new commits", async () => {
  const store = new Store(":memory:");
  store.saveTask({ id: "topic", mode: "chat", status: "completed" } as Task);
  const app = createApp({ store, git: new GitWorkspace() });
  let drains = 0;
  app.addHook("onRequest", async (_request, reply) => {
    reply.raw.on("drain", () => { drains++; });
  });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const abort = new AbortController();
  async function connect(lastID?: number) {
    const response = await fetch(`${address}/api/tasks/topic/stream?after=0`, {
      headers: lastID === undefined ? {} : { "Last-Event-ID": String(lastID) },
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(8_000)]),
    });
    assert.equal(response.status, 200);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    return { reader, async next() {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end !== -1) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (frame.startsWith("id: ")) return JSON.parse(frame.split("\ndata: ")[1]!);
        } else {
          const chunk = await reader.read();
          assert.equal(chunk.done, false);
          buffer += chunk.value;
        }
      }
    } };
  }
  try {
    store.transaction(() => { for (let i = 0; i < 205; i++) store.event("topic", null, "message", "a".repeat(1024)); });
    const first = await connect();
    for (let i = 1; i <= 205; i++) assert.equal((await first.next()).sequence, i);
    assert.ok(drains > 0, "the replay must continue after response backpressure");
    await first.reader.cancel();
    store.event("topic", null, "message", "offline");
    const second = await connect(205);
    assert.equal((await second.next()).data, "offline");
    store.transaction(() => store.event("topic", null, "message", "live"));
    assert.equal((await second.next()).data, "live");
    await second.reader.cancel();
  } finally { abort.abort(); await app.close(); store.close(); }
});

test("legacy operation receipts receive a retry window and pruning is bounded", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dot-retention-"));
  const path = join(directory, "legacy.sqlite");
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE records (kind TEXT, id TEXT, data TEXT, PRIMARY KEY(kind,id))");
  old.prepare("INSERT INTO records VALUES ('operation', 'legacy', ?)").run(JSON.stringify({ id: "legacy", state: "done" }));
  old.close();
  const store = new Store(path);
  const day = 86_400_000;
  const now = Date.now();
  try {
    for (const state of ["unknown", "retryable", "running", "resolved"])
      store.put("operation", { id: state, state, resource: "topic", doneAt: new Date(now - 10 * day).toISOString() });
    for (let i = 0; i < 220; i++)
      store.put("operation", { id: `done-${i}`, state: "done", doneAt: new Date(now - 10 * day).toISOString() });
    store.put("operation", { id: "fresh", state: "done" });
    assert.equal(store.pruneOperations(now), 200);
    assert.equal(store.pruneOperations(now), 20);
    assert.ok(store.get("operation", "legacy"));
    assert.ok(store.get("operation", "fresh"));
    assert.equal(store.hasUnknownOperation("topic"), true);
    assert.equal(store.hasUnknownOperation("other"), false);
    assert.deepEqual(store.unknownOperations("topic").map(({ id }) => id), ["unknown"]);
    assert.equal(store.pruneOperations(now + 8 * day), 2);
    assert.equal(store.list("operation").length, 4);
  } finally { store.close(); await rm(directory, { recursive: true, force: true, maxRetries: 5 }); }
});
