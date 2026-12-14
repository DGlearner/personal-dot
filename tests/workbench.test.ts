import assert from "node:assert/strict";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { demoRepo } from "../scripts/demo-repo.js";
import { Store } from "../src/infra/db.js";
import { compactContext, estimateContext } from "../src/agents/session-context.js";
import { GitWorkspace } from "../src/infra/git.js";
import { createApp } from "../src/server.js";
import { applyPatch } from "../src/agents/zhuma/tools/apply-patch.js";
import { listRepoFiles } from "../src/agents/zhuma/tools/list-repo-files.js";
import { readWorktreeFile } from "../src/agents/zhuma/tools/read-worktree-file.js";
import type { Task } from "../src/types.js";
import { digest, id } from "../src/utils.js";

test("large fixed-commit directories page by serialized size and never escape the requested scope", async () => {
  const names = Array.from({ length: 180 }, (_, i) => "src/components/" + "long-folder/".repeat(6) + i + ".ts");
  const git = new GitWorkspace();
  let reads = 0;
  git.listFiles = async () => { reads++; return ["private/file", ...names]; };
  const list = listRepoFiles(git, { id: "demo", path: ".", name: "demo", defaultRef: "HEAD" }, "a".repeat(40), "src");
  const seen: string[] = [];
  for (;;) {
    const result = await list.execute("list", { offset: seen.length });
    const part = result.content[0];
    assert.ok(part?.type === "text");
    assert.ok(part.text.length <= 2400);
    const page = JSON.parse(part.text);
    assert.equal(page.total, names.length);
    assert.ok(page.files.length > 0);
    seen.push(...page.files);
    if (page.nextOffset === null) break;
    assert.equal(page.nextOffset, seen.length);
    assert.ok(seen.length < names.length);
  }
  assert.deepEqual(seen, names);
  assert.equal(reads, 1);
  await assert.rejects(list.execute("outside", { prefix: "private", offset: 0 }), /PATH_FORBIDDEN/);
});

test("anchored patch preserves a long CRLF file and can retry a bad anchor", async () => {
  await mkdir(resolve(".runtime"), { recursive: true });
  const root = await mkdtemp(resolve(".runtime", "patch-"));
  const store = new Store(":memory:");
  try {
    const path = "long.ts";
    const file = join(root, path);
    const prefix = Array.from({ length: 600 }, (_, index) =>
      "// " + digest("fixture-" + index).slice(0, 36) + "\r\n",
    ).join("");
    const old = "const enabled = false;\r\n// flags";
    const replacement = "const enabled = true;\r\n// flags";
    const suffix = "\r\n" + old + "\r\n";
    const original = prefix + old + suffix;
    await writeFile(file, original);
    const task: Task & { worktreePath: string } = {
      id: "long-patch", dotID: "zhuma", mode: "edit", repositoryID: null,
      baseCommitSha: null, allowedPaths: [path], worktreePath: root,
      prompt: "Change the first flag", status: "executing",
      writeAuthorized: true, createdAt: new Date().toISOString(),
    };
    const git = new GitWorkspace();
    const observed = new Map<string, string>();
    const read = readWorktreeFile(git, task, observed);
    const pauses: string[] = [];
    const patch = applyPatch(
      store, git, task, "run", new AbortController().signal, observed,
      () => {}, (question) => pauses.push(question),
    );
    await read.execute("read", { path });
    const args = { path, expectedDigest: digest(original), anchorLine: 601, expectedOld: old, replacement };
    assert.equal(observed.get(path), args.expectedDigest);
    await assert.rejects(patch.execute("bad", { ...args, anchorLine: 600 }), /ANCHOR_MISMATCH/);
    const { doneAt, ...recordedFailure } = store.require<import("../src/types.js").Operation>("operation", "run/bad");
    assert.ok(Number.isFinite(Date.parse(doneAt ?? "")));
    assert.deepEqual(recordedFailure, {
      id: "run/bad", fingerprint: digest({ ...args, anchorLine: 600 }),
      resource: task.id, state: "done", response: { error: "ANCHOR_MISMATCH" },
    });
    assert.equal(await readFile(file, "utf8"), original);
    assert.equal(pauses.length, 0);
    const applied = await patch.execute("good", args);
    assert.deepEqual(await patch.execute("good", args), applied);
    assert.deepEqual(await readFile(file), Buffer.from(prefix + replacement + suffix));
    await assert.rejects(patch.execute("without-reread", args), /FILE_READ_REQUIRED/);
    await read.execute("read-again", { path });
    const current = prefix + replacement + suffix;
    await writeFile(file, current + "// external edit\r\n");
    await assert.rejects(patch.execute("stale", {
      ...args, expectedDigest: digest(current), expectedOld: replacement, replacement: old,
    }), /PATCH_CONFLICT/);
    assert.equal(await readFile(file, "utf8"), current + "// external edit\r\n");
    assert.equal(pauses.length, 1);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("context compaction shortens older tool results and keeps the current request", () => {
  const request: AgentMessage = { role: "user", content: "保留当前请求", timestamp: 0 };
  const output = (toolCallId: string, text: string): AgentMessage => ({
    role: "toolResult", toolCallId, toolName: "read_repo_lines",
    content: [{ type: "text", text }], isError: false, timestamp: 0,
  });
  const old = output("old", "旧输出".repeat(4000));
  const latest = output("latest", "最新输出".repeat(30));
  const messages = [request, old, latest];
  const compacted = compactContext(messages, 1000);
  assert.ok(compacted.before > 1000);
  assert.ok(compacted.after <= 1000);
  assert.strictEqual(compacted.messages[0], request);
  assert.strictEqual(compacted.messages[2], latest);
  assert.equal(compacted.messages[1]?.role, "toolResult");
  if (compacted.messages[1]?.role === "toolResult")
    assert.equal(compacted.messages[1].toolCallId, "old");
  assert.strictEqual(compactContext(messages, estimateContext(messages)).messages, messages);
  assert.strictEqual(messages[1], old);
});

test(
  "Pi tasks, handoff, idempotency, scoped memory and read-only task boundaries",
  { timeout: 100_000 },
  async () => {
    await mkdir(resolve(".runtime"), { recursive: true });
    const root = await mkdtemp(resolve(".runtime", "e2e-"));
    const path = demoRepo(root);
    const store = new Store(join(root, "state.sqlite"));
    const git = new GitWorkspace(join(root, "private"));
    const app = createApp({ store, git });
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
      const catalog = (await post("/api/tasks", {
        mode: "inspect", prompt: "现在你能看得到哪几个项目",
      })).json() as Task;
      assert.equal(catalog.repositoryID, null);
      assert.equal((await post("/api/tasks/" + catalog.id + "/runs", {})).statusCode, 202);
      const listed = await wait(catalog);
      assert.equal(listed.status, "completed");
      assert.ok(listed.receipt?.conclusion.includes(repo.repository.name));
      assert.deepEqual(listed.receipt?.citations, []);
      const catalogRun = (await get("/api/tasks/" + catalog.id)).json().run;
      assert.equal(catalogRun.usage.requests, 0);
      assert.equal(catalogRun.usage.totalTokens, 0);
      const [match] = await git.search(
        repo.repository,
        repo.commitSha,
        "TODO",
        ".",
        5,
      );
      assert.equal(match?.path, "answer.mjs");
      const list = listRepoFiles(git, repo.repository, repo.commitSha);
      for (const prefix of [".", "./", "/"]) {
        const result = await list.execute("fixture", { prefix, offset: 0 });
        assert.match(JSON.stringify(result.content), /answer\.mjs/);
        const matches = await git.search(repo.repository, repo.commitSha, "TODO", prefix, 5);
        assert.equal(matches[0]?.path, "answer.mjs");
      }
      const excerpt = await git.readLines(repo.repository, repo.commitSha, "./answer.mjs", 1, 1);
      assert.equal(excerpt.path, "answer.mjs");
      for (const scope of ["../", "/etc", "./.git/"]) {
        await assert.rejects(git.search(repo.repository, repo.commitSha, "TODO", scope, 5), /PATH_FORBIDDEN/);
      }
      const greeting = (
        await post("/api/tasks", { mode: "review", prompt: "你是谁？" })
      ).json() as Task;
      const greetingUrl = "/api/tasks/" + greeting.id;
      assert.equal((await post(greetingUrl + "/runs", {})).statusCode, 202);
      const greetingDone = await wait(greeting);
      assert.equal(greetingDone.status, "completed");
      assert.equal(greetingDone.title, "你是谁");
      assert.deepEqual(greetingDone.receipt?.gaps, []);
      assert.match(greetingDone.receipt?.conclusion ?? "", /我是复盘 Dot/);
      const greetingEvents = (await get(greetingUrl + "/events")).json();
      assert.deepEqual(
        greetingEvents.slice(-2).map((event: { type: string }) => event.type),
        ["assistant", "run_stopped"],
      );
      const followUp = "面试官：如何复测？\n我会先从失败用例开始。";
      const reviewFollowUp = await post(greetingUrl + "/runs", { answer: followUp });
      assert.equal(reviewFollowUp.statusCode, 202, reviewFollowUp.body);
      assert.equal(reviewFollowUp.json().taskID, greeting.id);
      assert.equal(
        (await post(greetingUrl + "/title", { title: "  面试验证记录  " })).json().title,
        "面试验证记录",
      );
      const continuedReview = await wait(greeting);
      assert.equal(continuedReview.status, "completed");
      assert.equal(continuedReview.title, "面试验证记录");
      assert.equal(continuedReview.receipt?.review?.quote, "面试官：如何复测？");
      assert.ok((await get(greetingUrl + "/events")).json().some(
        (event: { type: string; data: { answer?: string } }) =>
          event.type === "run_started" && event.data.answer === followUp,
      ));
      const contextURL = greetingUrl + "/context";
      const context = (await get(contextURL)).json();
      assert.equal(context.authorized, false);
      assert.match((await get(contextURL + "/draft")).json().draft, /如何复测/);
      const note = "下轮使用已确认的方案二";
      assert.equal((await post(contextURL, { notes: note, destination: "stale" })).json().error, "CONTEXT_DESTINATION_CHANGED");
      assert.equal((await post(contextURL, { notes: note, destination: context.destination.key })).json().authorized, true);
      assert.equal((await get(contextURL)).json().notes, note);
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
      assert.equal((await get("/api/tasks/" + inspect.id + "/context")).json().notes, "");
      assert.equal((await post(contextURL, { notes: "", destination: context.destination.key })).json().authorized, false);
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
      const { run: checkedRun } = (await get("/api/tasks/" + inspect.id)).json();
      assert.deepEqual(checkedRun.usage, {
        source: "fixture", requests: 3, reportedRequests: 3,
        input: 30, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 60,
      });
      const inspectFollowUp = await post("/api/tasks/" + inspect.id + "/runs", {
        answer: "请再查一下测试如何运行。",
      });
      assert.equal(inspectFollowUp.statusCode, 202, inspectFollowUp.body);
      assert.equal(inspectFollowUp.json().taskID, inspect.id);
      assert.equal((await wait(inspect)).status, "completed");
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
      const denied = await post("/api/tasks", {
        mode: "edit", repositoryID: repo.repository.id,
        prompt: "修改", allowedPaths: ["answer.mjs"],
      });
      assert.equal(denied.statusCode, 403);
      const legacy = store.saveTask({
        ...inspect, id: id(), mode: "edit", status: "ready_for_review",
        writeAuthorized: true, allowedPaths: ["answer.mjs"],
      });
      const legacyURL = "/api/tasks/" + legacy.id;
      for (const action of ["authorize", "runs", "revalidate", "commit", "confirm"])
        assert.equal((await post(legacyURL + "/" + action, {})).statusCode, 403);
      assert.equal((await get(legacyURL + "/diff")).statusCode, 200);
    } finally {
      await app.close();
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);
