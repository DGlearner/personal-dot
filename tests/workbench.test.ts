import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { demoRepo } from "../scripts/demo-repo.js";
import { Store } from "../src/db.js";
import { GitWorkspace } from "../src/git.js";
import { createApp } from "../src/server.js";
import type { Task } from "../src/types.js";
import { digest } from "../src/utils.js";

test(
  "Pi tasks, handoff, idempotency, scoped memory and reviewed Git commit",
  { timeout: 100_000 },
  async () => {
    await mkdir(resolve(".runtime"), { recursive: true });
    const root = await mkdtemp(resolve(".runtime", "e2e-"));
    const path = demoRepo(root);
    const store = new Store(join(root, "state.sqlite"));
    const git = new GitWorkspace(join(root, "private"));
    const app = createApp({
      store,
      git,
      sandbox: process.env.PERSONAL_DOT_TEST_IMAGE
        ? undefined
        : {
            async run(task, command) {
              return {
                runID: "test-double",
                command,
                status: "passed",
                exitCode: 0,
                output: "test double",
                diffDigest: digest(await git.diff(task)),
                startedAt: new Date().toISOString(),
                finishedAt: new Date().toISOString(),
              };
            },
          },
    });
    const headers = { host: "127.0.0.1", "content-type": "application/json" };
    let serial = 0;
    const post = (url: string, payload: object, key = "request-" + ++serial) =>
      app.inject({
        method: "POST",
        url,
        headers: { ...headers, "idempotency-key": key },
        payload,
      });
    const get = (url: string) => app.inject({ method: "GET", url, headers });
    const wait = async (task: Task) => {
      for (let i = 0; i < 300; i++) {
        const current = (await get("/api/tasks/" + task.id)).json()
          .task as Task;
        if (
          ["completed", "failed", "awaiting_user", "ready_for_review"].includes(
            current.status,
          )
        )
          return current;
        await delay(180);
      }
      throw new Error("test timed out");
    };
    try {
      assert.equal((await get("/")).statusCode, 200);
      assert.equal(
        (
          await app.inject({
            method: "GET",
            url: "/api/bootstrap",
            headers: { host: "example.invalid" },
          })
        ).statusCode,
        403,
      );
      const registered = await post("/api/repositories", { path });
      assert.equal(registered.statusCode, 200, registered.body);
      const repo = registered.json();
      const [match] = await git.search(
        repo.repository,
        repo.commitSha,
        "TODO",
        ".",
        5,
      );
      assert.equal(match?.path, "answer.mjs");
      const greeting = (
        await post("/api/tasks", { mode: "review", prompt: "你是谁？" })
      ).json() as Task;
      const greetingUrl = "/api/tasks/" + greeting.id;
      assert.equal((await post(greetingUrl + "/runs", {})).statusCode, 202);
      const greetingDone = await wait(greeting);
      assert.equal(greetingDone.status, "completed");
      assert.deepEqual(greetingDone.receipt?.gaps, []);
      assert.match(greetingDone.receipt?.conclusion ?? "", /我是复盘 Dot/);
      const greetingEvents = (await get(greetingUrl + "/events")).json();
      assert.deepEqual(
        greetingEvents.slice(-2).map((event: { type: string }) => event.type),
        ["assistant", "run_stopped"],
      );
      const review = (
        await post("/api/tasks", {
          mode: "review",
          prompt: "面试官：代码如何验证？",
        })
      ).json() as Task;
      assert.equal(
        (await post("/api/tasks/" + review.id + "/runs", {})).statusCode,
        202,
      );
      const reviewDone = await wait(review);
      assert.equal(
        reviewDone.receipt?.review?.quote,
        review.prompt,
        JSON.stringify(reviewDone),
      );
      const payload = {
        mode: "inspect",
        repositoryID: repo.repository.id,
        prompt: "查证答案常量",
        handoffFrom: review.id,
      };
      const inspect = (
        await post("/api/tasks", payload, "inspect-key")
      ).json() as Task;
      assert.equal(
        (await post("/api/tasks", payload, "inspect-key")).json().id,
        inspect.id,
      );
      assert.equal(
        (
          await post(
            "/api/tasks",
            { ...payload, prompt: "另一问题" },
            "inspect-key",
          )
        ).statusCode,
        409,
      );
      assert.equal(inspect.worktreePath, null);
      const started = await post(
        "/api/tasks/" + inspect.id + "/runs",
        {},
        "inspect-run",
      );
      assert.equal(started.statusCode, 202, started.body);
      assert.equal(
        (
          await post("/api/tasks/" + inspect.id + "/runs", {}, "inspect-run")
        ).json().id,
        started.json().id,
      );
      const checked = await wait(inspect);
      assert.equal(checked.status, "completed", JSON.stringify(checked));
      assert.equal(checked.receipt?.citations[0]?.commitSha, repo.commitSha);
      const history = (
        await get("/api/tasks/" + inspect.id + "/events")
      ).json();
      const after = history.at(-2).sequence;
      assert.equal(
        (
          await get("/api/tasks/" + inspect.id + "/events?after=" + after)
        ).json().length,
        1,
      );
      const memory = (
        await post("/api/memories", {
          scope: "repository",
          subject: repo.repository.id,
          content: "保存版本依据",
        })
      ).json();
      assert.equal(memory.status, "candidate");
      assert.equal(
        (await post("/api/memories/" + memory.id + "/approve", {})).json()
          .status,
        "active",
      );
      assert.equal(
        (await post("/api/memories/" + memory.id + "/revoke", {})).json()
          .status,
        "revoked",
      );
      assert.equal(
        (
          await post("/api/tasks", {
            mode: "edit",
            repositoryID: repo.repository.id,
            prompt: "修改",
            allowedPaths: ["src/../../secret"],
          })
        ).statusCode,
        400,
      );
      const created = await post("/api/tasks", {
        mode: "edit",
        repositoryID: repo.repository.id,
        prompt: "更新演示常量",
        allowedPaths: ["answer.mjs"],
      });
      assert.equal(created.statusCode, 200, created.body);
      const edit = created.json() as Task;
      assert.equal(
        (await post("/api/tasks/" + edit.id + "/runs", {})).statusCode,
        400,
      );
      await post("/api/tasks/" + edit.id + "/authorize", {});
      assert.equal(
        (await post("/api/tasks/" + edit.id + "/runs", {})).statusCode,
        202,
      );
      const ready = await wait(edit);
      assert.equal(ready.status, "ready_for_review", JSON.stringify(ready));
      if (process.env.PERSONAL_DOT_TEST_IMAGE) {
        assert.match(ready.receipt!.test!.output, /test.*2/s);
        assert.equal(ready.receipt!.test!.exitCode, 0);
      }
      const editURL = "/api/tasks/" + edit.id;
      const preview = (await get(editURL + "/diff")).json();
      const expected = {
        message: "fix: update demo constant",
        diffDigest: preview.diffDigest,
        testRunID: ready.receipt!.test!.runID,
      };
      const changedFile = join(edit.worktreePath!, "answer.mjs");
      const reviewedText = await readFile(changedFile, "utf8");
      await writeFile(changedFile, reviewedText + "\n// edited after review\n");
      assert.equal(
        (await post(editURL + "/commit", expected)).json().error,
        "REVIEW_STALE",
      );
      await writeFile(changedFile, reviewedText);
      const completed = await post(
        editURL + "/commit",
        expected,
        "commit-once",
      );
      assert.equal(completed.statusCode, 200, completed.body);
      assert.equal(
        (await post(editURL + "/commit", expected, "commit-once")).json()
          .commitSha,
        completed.json().commitSha,
      );
      assert.equal(
        execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: path,
          encoding: "utf8",
        }).trim(),
        repo.commitSha,
      );
      assert.equal(
        (await get(editURL + "/diff")).json().diffDigest,
        preview.diffDigest,
      );
    } finally {
      await app.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
