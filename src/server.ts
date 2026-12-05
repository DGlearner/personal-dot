import Fastify, { type FastifyRequest } from "fastify";
import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { DotRuntime } from "./agent.js";
import { Store } from "./db.js";
import { GitWorkspace, repoPath } from "./git.js";
import { configuredModel, type PiModel } from "./model.js";
import { SandboxManager, type TestRunner } from "./sandbox.js";
import type { Memory, Operation, Repository, Task } from "./types.js";
import { digest, id, now } from "./utils.js";

const string = (maxLength = 500) =>
  Type.String({ minLength: 1, maxLength, pattern: "\\S" });
const object = <T extends Record<string, TSchema>>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });
const none = object({});
const disk = dirname(fileURLToPath(import.meta.url));
const web = resolve(
  disk,
  disk.endsWith("src") && !dirname(disk).endsWith("dist")
    ? "../web"
    : "../../web",
);

function input<T extends TSchema>(
  request: FastifyRequest,
  schema: T,
): Static<T> {
  if (!Value.Check(schema, request.body)) throw new Error("INVALID_INPUT");
  return request.body as Static<T>;
}

export function createApp(options: {
  store: Store;
  git: GitWorkspace;
  sandbox?: TestRunner;
  model?: PiModel;
}) {
  const { store, git, model } = options;
  const app = Fastify({ bodyLimit: 160_000, logger: false });
  const runtime = new DotRuntime(
    store,
    git,
    options.sandbox ?? new SandboxManager(git),
    model,
  );
  const mutating = new Set<string>();
  const streams = new Set<() => void>();
  store.recover();

  app.addHook("onRequest", async (request) => {
    const host = request.headers.host ?? "";
    if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host))
      throw new Error("FORBIDDEN");
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== "http://" + host)
      throw new Error("FORBIDDEN");
    if (
      request.method !== "GET" &&
      !request.headers["content-type"]?.startsWith("application/json")
    )
      throw new Error("INVALID_INPUT");
  });
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    return payload;
  });
  app.addHook("preClose", async () => {
    for (const close of streams) close();
    await runtime.close();
  });
  app.setErrorHandler((error, _request, reply) => {
    const message = error instanceof Error ? error.message : "";
    const code = /^[A-Z_]{3,80}$/.test(message) ? message : "REQUEST_FAILED";
    const statusCode = (error as { statusCode?: number } | null)?.statusCode;
    const status =
      code === "FORBIDDEN"
        ? 403
        : code === "NOT_FOUND"
          ? 404
          : /CONFLICT|UNKNOWN|STALE|NOT_STARTABLE|NOT_READY|BUSY/.test(code)
            ? 409
            : (statusCode ?? 400);
    reply.code(status).send({ error: code });
  });

  const param = (request: FastifyRequest, name = "id") =>
    (request.params as Record<string, string>)[name]!;
  const slug = (request: FastifyRequest) => {
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key))
      throw new Error("IDEMPOTENCY_KEY_REQUIRED");
    return key;
  };
  const operation = async <T>(
    request: FastifyRequest,
    resource: string | undefined,
    sideEffect: boolean,
    work: (item: Operation) => Promise<T> | T,
  ) => {
    const id = slug(request);
    const fingerprint = digest([request.url, request.body]);
    const existing = store.get<Operation>("operation", id);
    if (existing) {
      if (existing.fingerprint !== fingerprint)
        throw new Error("IDEMPOTENCY_CONFLICT");
      if (existing.state !== "done")
        throw new Error(
          existing.state === "unknown" ? "OPERATION_UNKNOWN" : "OPERATION_BUSY",
        );
      return existing.response as T;
    }
    if (resource && mutating.has(resource)) throw new Error("TASK_BUSY");
    const item: Operation = { id, fingerprint, state: "running", resource };
    store.put("operation", item);
    if (resource) mutating.add(resource);
    try {
      const response = await work(item);
      store.put("operation", { ...item, state: "done", response });
      return response;
    } catch (error) {
      const unknown =
        sideEffect &&
        !(
          error instanceof Error &&
          /^(?:REVIEW_STALE|TASK_NOT_READY|DIFF_EMPTY|PATH_FORBIDDEN)$/.test(
            error.message,
          )
        );
      if (unknown) store.put("operation", { ...item, state: "unknown" });
      else
        store.db
          .prepare("DELETE FROM records WHERE kind='operation' AND id=?")
          .run(item.id);
      throw error;
    } finally {
      if (resource) mutating.delete(resource);
    }
  };

  app.get("/api/bootstrap", async () => ({
    model: model?.model.id ?? null,
    thinkingLevel: model?.thinkingLevel ?? null,
    mode: model ? "live" : "fixture",
    repositories: store.list<Repository>("repository"),
    tasks: store.list<Task>("task"),
  }));
  app.get("/api/operations/:id", async (request) =>
    store.require<Operation>("operation", param(request)),
  );
  app.post("/api/repositories", async (request) => {
    const args = input(
      request,
      object({ path: string(1500), ref: Type.Optional(string(200)) }),
    );
    return operation(request, undefined, false, async () => {
      const path = await git.root(args.path);
      const ref = args.ref ?? "HEAD";
      const commitSha = await git.resolveCommit({ path }, ref);
      const previous = store
        .list<Repository>("repository")
        .find((repo) => repo.path === path);
      const repository = store.put("repository", {
        id: previous?.id ?? id(),
        name: basename(path),
        path,
        defaultRef: ref,
      });
      return { repository, commitSha, status: await git.status(repository) };
    });
  });

  app.post("/api/tasks", async (request) => {
    const args = input(
      request,
      object({
        mode: Type.Union([
          Type.Literal("inspect"),
          Type.Literal("edit"),
          Type.Literal("review"),
        ]),
        repositoryID: Type.Optional(string(64)),
        ref: Type.Optional(string(200)),
        prompt: string(16_000),
        allowedPaths: Type.Optional(Type.Array(string(), { maxItems: 15 })),
        handoffFrom: Type.Optional(string(64)),
      }),
    );
    return operation(
      request,
      undefined,
      args.mode === "edit",
      async (pending) => {
        const repository =
          args.mode === "review"
            ? null
            : store.require<Repository>("repository", args.repositoryID ?? "");
        const sha = repository
          ? await git.resolveCommit(
              repository,
              args.ref ?? repository.defaultRef,
            )
          : null;
        const permission = [
          ...new Set((args.allowedPaths ?? []).map((path) => repoPath(path))),
        ];
        if (args.mode === "edit" && !permission.length)
          throw new Error("PATH_FORBIDDEN");
        if (args.handoffFrom) {
          const source = store.task(args.handoffFrom);
          if (
            source.status !== "completed" ||
            source.mode === "edit" ||
            (args.mode === "review"
              ? source.mode !== "inspect"
              : args.mode !== "inspect" || source.mode !== "review")
          )
            throw new Error("INVALID_HANDOFF");
        }
        const task: Task = {
          id: id(),
          mode: args.mode,
          dotID: args.mode === "review" ? "review" : "zhuma",
          repositoryID: repository?.id ?? null,
          baseCommitSha: sha,
          allowedPaths: permission,
          prompt: args.prompt,
          worktreePath: null,
          status: "created",
          writeAuthorized: false,
          createdAt: now(),
          handoffFrom: args.handoffFrom,
        };
        const tracked = { ...pending, resource: task.id };
        if (args.mode === "edit" && repository && sha) {
          store.put("operation", tracked);
          task.worktreePath = await git.createWorktree(
            repository,
            sha,
            task.id,
          );
        }
        return store.transaction(() => {
          store.saveTask(task);
          store.event(task.id, null, "task_created", { status: task.status });
          store.put("operation", { ...tracked, state: "done", response: task });
          return task;
        });
      },
    );
  });

  app.get("/api/tasks/:id", async (request) => {
    const task = store.task(param(request));
    return { task, run: task.runID ? store.require("run", task.runID) : null };
  });
  app.get("/api/tasks/:id/events", async (request) => {
    const task = store.task(param(request));
    return store.events(task.id, cursor(request));
  });
  app.get("/api/tasks/:id/stream", async (request, reply) => {
    const task = store.task(param(request));
    let after = cursor(request);
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    reply.raw.write(": connected\n\n");
    const timer = setInterval(() => {
      if (reply.raw.writableNeedDrain) return;
      for (const event of store.events(task.id, after)) {
        const more = reply.raw.write(
          "id: " + event.sequence + "\ndata: " + JSON.stringify(event) + "\n\n",
        );
        after = event.sequence;
        if (!more) break;
      }
    }, 150);
    const heartbeat = setInterval(() => {
      if (!reply.raw.writableNeedDrain) reply.raw.write(": heartbeat\n\n");
    }, 15_000);
    const close = () => {
      clearInterval(timer);
      clearInterval(heartbeat);
      streams.delete(close);
      reply.raw.end();
    };
    streams.add(close);
    reply.raw.once("close", close);
  });

  app.post("/api/tasks/:id/authorize", async (request) => {
    input(request, none);
    const taskID = param(request);
    return operation(request, taskID, false, () => {
      const task = store.task(taskID);
      if (task.mode !== "edit" || task.status !== "created")
        throw new Error("TASK_NOT_STARTABLE");
      return store.transaction(() => {
        const next = store.saveTask({ ...task, writeAuthorized: true });
        store.event(taskID, null, "edit_authorized", {
          commit: task.baseCommitSha,
          paths: task.allowedPaths,
        });
        return next;
      });
    });
  });
  app.post("/api/tasks/:id/runs", async (request, reply) => {
    const args = input(
      request,
      object({ answer: Type.Optional(string(2000)) }),
    );
    const taskID = param(request);
    const run = await operation(request, taskID, false, (item) =>
      runtime.start(store.task(taskID), args.answer, item),
    );
    return reply.code(202).send(run);
  });
  app.post("/api/tasks/:id/cancel", async (request) => {
    input(request, none);
    const taskID = param(request);
    return operation(request, taskID, false, async () => {
      if (!runtime.running(taskID)) throw new Error("TASK_NOT_STARTABLE");
      await runtime.cancel(taskID);
      return store.task(taskID);
    });
  });
  app.get("/api/tasks/:id/diff", async (request) => {
    const task = store.task(param(request));
    if (!task.worktreePath) return { diff: "", diffDigest: null };
    if (task.commitSha)
      return (
        store.get("committed_diff", task.id) ?? { diff: "", diffDigest: null }
      );
    const diff = await git.diff(task);
    return { diff, diffDigest: digest(diff) };
  });
  app.post("/api/tasks/:id/commit", async (request) => {
    const args = input(
      request,
      object({
        message: string(200),
        diffDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
        testRunID: string(64),
      }),
    );
    const taskID = param(request);
    return operation(request, taskID, true, async () => {
      const task = store.task(taskID);
      if (
        task.status !== "ready_for_review" ||
        runtime.running(taskID) ||
        !task.worktreePath ||
        store
          .list<Operation>("operation")
          .some((item) => item.resource === taskID && item.state === "unknown")
      )
        throw new Error("TASK_NOT_READY");
      const { receipt } = task;
      if (
        receipt?.diffDigest !== args.diffDigest ||
        receipt.test?.runID !== args.testRunID ||
        receipt.test.status !== "passed"
      )
        throw new Error("REVIEW_STALE");
      const diff = await git.diff(task);
      if (digest(diff) !== args.diffDigest) throw new Error("REVIEW_STALE");
      const commitSha = await git.commit(task, args.message, args.diffDigest);
      return store.transaction(() => {
        store.put("committed_diff", {
          id: task.id,
          diff,
          diffDigest: args.diffDigest,
        });
        const next = store.saveTask({
          ...task,
          commitSha,
          status: "completed",
        });
        store.event(taskID, null, "commit_created", { commitSha });
        return next;
      });
    });
  });

  app.get("/api/memories", async () => store.list<Memory>("memory"));
  app.post("/api/memories", async (request) => {
    const args = input(
      request,
      object({
        content: string(1600),
        scope: Type.Union([
          Type.Literal("user"),
          Type.Literal("task"),
          Type.Literal("repository"),
        ]),
        subject: Type.Optional(string(64)),
        replaces: Type.Optional(string(64)),
      }),
    );
    return operation(request, undefined, false, () => {
      const subject = args.scope === "user" ? "local" : (args.subject ?? "");
      if (args.scope !== "user") store.require(args.scope, subject);
      const parent = args.replaces
        ? store.require<Memory>("memory", args.replaces)
        : undefined;
      if (
        parent &&
        (parent.status !== "active" ||
          parent.scope !== args.scope ||
          parent.subject !== subject)
      )
        throw new Error("MEMORY_CONFLICT");
      const idValue = id();
      return store.put<Memory>("memory", {
        ...args,
        id: idValue,
        subject,
        status: "candidate",
        version: (parent?.version ?? 0) + 1,
        source: "local-user:" + idValue,
        contentDigest: digest(args.content),
      });
    });
  });
  app.post("/api/memories/:id/:action", async (request) => {
    input(request, none);
    return operation(request, undefined, false, () =>
      store.transaction(() => {
        const memory = store.require<Memory>("memory", param(request));
        const action = param(request, "action");
        if (action === "approve" && memory.status === "candidate") {
          if (memory.replaces) {
            const previous = store.require<Memory>("memory", memory.replaces);
            if (previous.status !== "active")
              throw new Error("MEMORY_CONFLICT");
            store.put("memory", { ...previous, status: "superseded" });
          }
          return store.put("memory", {
            ...memory,
            status: "active",
            approvedAt: now(),
          });
        }
        if (
          action === "revoke" &&
          ["active", "candidate"].includes(memory.status)
        )
          return store.put("memory", {
            ...memory,
            status: "revoked",
            revokedAt: now(),
          });
        throw new Error("MEMORY_CONFLICT");
      }),
    );
  });

  app.get("/", async (_request, reply) =>
    reply
      .type("text/html; charset=utf-8")
      .send(await readFile(resolve(web, "index.html"))),
  );
  app.get("/assets/:file", async (request, reply) => {
    const file = param(request, "file");
    if (!["styles.css", "app.js"].includes(file)) throw new Error("NOT_FOUND");
    return reply
      .type(
        file.endsWith(".css")
          ? "text/css; charset=utf-8"
          : "text/javascript; charset=utf-8",
      )
      .send(await readFile(resolve(web, file)));
  });
  return app;
}

function cursor(request: FastifyRequest) {
  const value = Number(
    request.headers["last-event-id"] ??
      (request.query as { after?: string }).after ??
      0,
  );
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error("INVALID_CURSOR");
  return value;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const store = new Store();
  const app = createApp({
    store,
    git: new GitWorkspace(),
    model: configuredModel(),
  });
  const close = async () => {
    await app.close();
    store.close();
  };
  process.once("SIGINT", () => void close());
  process.once("SIGTERM", () => void close());
  console.log(
    await app.listen({
      host: "127.0.0.1",
      port: Number(process.env.PERSONAL_DOT_PORT ?? 4316),
    }),
  );
}
