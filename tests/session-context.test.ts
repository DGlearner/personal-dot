import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import { fixtureModel } from "../src/infra/model.js";
import { createApp } from "../src/server.js";
import type { Task } from "../src/types.js";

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
