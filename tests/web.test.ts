import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import { createApp } from "../src/server.js";

test("native frontend modules are served with their content types", async () => {
  const store = new Store(":memory:");
  const app = createApp({ store, git: new GitWorkspace() });
  try {
    const get = (url: string) => app.inject({ url, headers: { host: "localhost" } });
    for (const file of ["app.js", "core/state.js", "core/theme.js", "view/stream.js", "view/task-plan.js", "markdown.js", "styles.css", "observability.css"]) {
      const response = await get("/assets/" + file);
      assert.equal(response.statusCode, 200, file);
      assert.equal(response.headers["content-type"],
        file.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8");
      assert.equal(response.headers["x-content-type-options"], "nosniff");
    }
    for (const file of ["view/missing.js", "index.html", "core/%2e%2e%2fapp.js", "core%5cstate.js"]) {
      assert.equal((await get("/assets/" + file)).statusCode, 404, file);
    }
  } finally {
    await app.close();
    store.close();
  }
});

test("replayed plan snapshots replace the existing progress list and preserve its open state", async t => {
  class Node {
    children: Node[] = [];
    textContent = "";
    open = false;
    append(child: Node) { this.children.push(child); }
    replaceChildren(...children: Node[]) { this.children = children; }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: () => new Node() } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "document", original);
    else Reflect.deleteProperty(globalThis, "document");
  });
  const { showPlan } = await import(pathToFileURL(resolve("web/view/task-plan.js")).href);
  const inserted: Node[] = [];
  const run = { status: { after: (node: Node) => inserted.push(node) } };
  showPlan(run, { steps: [{ objective: "读取入口", status: "pending" }] });
  inserted[0]!.open = true;
  const latest = { steps: [{ objective: "读取入口", status: "completed" },
    { objective: "核对测试", status: "blocked", reason: "无测试文件" }] };
  showPlan(run, latest);
  showPlan(run, latest);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0]!.open, true);
  assert.match(inserted[0]!.children[0]!.textContent, /已完成 1\/2.*1 项受阻/);
  assert.deepEqual(inserted[0]!.children[1]!.children.map(node => node.textContent),
    ["已完成 · 读取入口", "受阻 · 核对测试（无测试文件）"]);
});

test("task stream deduplicates replayed events and isolates replies across runs and sessions", async (t) => {
  const moduleURL = pathToFileURL(resolve("web/view/stream.js")).href;
  const { closeTaskStream, openTaskStream, replayTaskEvents } = await import(moduleURL);
  const historical: string[] = [];
  replayTaskEvents([
    { runID: "older", type: "text_delta", data: { delta: "部分" } },
    { runID: "older", type: "text_delta", data: { delta: "回复" } },
    { runID: "older", type: "run_stopped", data: {} },
  ], (_event: unknown, reply?: string) => {
    if (reply !== undefined) historical.push(reply);
  });
  assert.deepEqual(historical, ["部分", "部分回复"]);
  class TestSource {
    static instances: TestSource[] = [];
    closed = false;
    onmessage?: (message: { lastEventId: string; data: string }) => void;
    constructor(readonly url: string) {
      TestSource.instances.push(this);
    }
    close() {
      this.closed = true;
    }
    emit(cursor: number, type: string, runID: string, data = {}) {
      this.onmessage?.({ lastEventId: String(cursor), data: JSON.stringify({ type, runID, data }) });
    }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
  Object.defineProperty(globalThis, "EventSource", { configurable: true, value: TestSource });
  t.after(() => {
    closeTaskStream();
    if (original) Object.defineProperty(globalThis, "EventSource", original);
    else Reflect.deleteProperty(globalThis, "EventSource");
  });
  const seen: string[] = [];
  const onEvent = ({ runID }: { runID: string }, reply?: string) => {
    if (reply !== undefined) seen.push(runID + ": " + reply);
  };
  openTaskStream("first", closeTaskStream(), onEvent);
  const [first] = TestSource.instances;
  assert.equal(first.url, "/api/tasks/first/stream");
  first.emit(1, "text_delta", "a", { delta: "Hello" });
  first.emit(2, "text_delta", "b", { delta: "Other" });
  first.emit(1, "text_delta", "a", { delta: "duplicate" });
  first.emit(3, "text_delta", "a", { delta: " there" });
  first.emit(4, "assistant", "a", { text: "Hello there!" });
  first.emit(5, "text_delta", "a", { delta: "Next" });
  first.emit(6, "run_stopped", "b");
  first.emit(7, "text_delta", "b", { delta: "Fresh" });
  const next = closeTaskStream();
  assert.equal(first.closed, true);
  first.emit(8, "text_delta", "a", { delta: "stale" });
  openTaskStream("second", next, onEvent, [
    { sequence: 10, type: "text_delta", runID: "a", data: { delta: "New " } },
  ]);
  const second = TestSource.instances[1];
  assert.equal(second.url, "/api/tasks/second/stream?after=10");
  second.emit(10, "text_delta", "a", { delta: "duplicate" });
  second.emit(11, "text_delta", "a", { delta: "session" });
  assert.deepEqual(seen, [
    "a: Hello", "b: Other", "a: Hello there", "a: Hello there!",
    "a: Next", "b: Fresh", "a: New ", "a: New session",
  ]);
});
