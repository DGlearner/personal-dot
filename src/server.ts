import Fastify from "fastify";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DotRuntime } from "./agents/runtime.js";
import { configuredRunBudgets, type RunBudgets } from "./agents/budget.js";
import { registerAssistantRoutes } from "./http/assistants.js";
import { registerMemoryRoutes } from "./http/memories.js";
import { registerObservabilityRoutes } from "./http/observability.js";
import { createOperation } from "./http/operation.js";
import { registerProfileRoutes } from "./http/profile.js";
import { registerResumePdfRoutes } from "./http/resume-pdf.js";
import { registerTaskChangeRoutes } from "./http/task-changes.js";
import { registerTaskEventRoutes } from "./http/task-events.js";
import { registerTaskRoutes } from "./http/tasks.js";
import { registerWebRoutes } from "./http/web.js";
import { registerWorkbenchRoutes } from "./http/workbench.js";
import { registerWorkspaceMemoryRoutes } from "./http/workspace-memory.js";
import { Store } from "./infra/db.js";
import { GitWorkspace } from "./infra/git.js";
import { configuredTracing, langfuseConfiguration, type RunTracing } from "./infra/langfuse.js";
import { LangfuseRateLimit, LangfuseReader } from "./infra/langfuse-reader.js";
import { configuredDotModels, configuredModel, type PiModel } from "./infra/model.js";
import { SandboxManager, type TestRunner } from "./infra/sandbox.js";

const disk = dirname(fileURLToPath(import.meta.url));
const web = resolve(
  disk,
  basename(disk) === "src" && basename(dirname(disk)) !== "dist"
    ? "../web"
    : "../../web",
);

export function createApp(options: {
  store: Store;
  git: GitWorkspace;
  sandbox?: TestRunner;
  model?: PiModel;
  dotModels?: ReadonlyMap<string, PiModel>;
  tracing?: RunTracing;
  langfuseReader?: LangfuseReader;
  budgets?: RunBudgets;
}) {
  const { store, git, model } = options;
  const app = Fastify({ bodyLimit: 160_000, logger: false });
  const runtime = new DotRuntime(
    store,
    git,
    options.sandbox ?? new SandboxManager(git),
    model,
    options.dotModels,
    options.tracing,
    options.budgets,
  );
  const operation = createOperation(store);
  let releaseRuntime: (() => void) | undefined;
  let operationCleanup: ReturnType<typeof setInterval> | undefined;

  app.addHook("onRequest", async (request) => {
    const host = request.headers.host ?? "";
    if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host))
      throw new Error("FORBIDDEN");
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== "http://" + host)
      throw new Error("FORBIDDEN");
    if (request.method !== "GET" && request.method !== "HEAD") {
      const mediaType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
      if (
        mediaType !== "application/json" &&
        !(request.method === "POST" && request.routeOptions.url === "/api/resume/pdf" && mediaType === "application/pdf")
      )
        throw new Error("INVALID_INPUT");
    }
  });
  app.addHook("onSend", async (request, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    if (request.url.startsWith("/api/") && !reply.hasHeader("Cache-Control"))
      reply.header("Cache-Control", "no-store");
    return payload;
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof LangfuseRateLimit)
      reply.header("Retry-After", error.retryAfter);
    const message = error instanceof Error ? error.message : "";
    const code = /^[A-Z_]{3,80}$/.test(message) ? message : "REQUEST_FAILED";
    const statusCode = (error as { statusCode?: number } | null)?.statusCode;
    if (code === "REQUEST_FAILED" && statusCode === undefined) {
      console.error("UNHANDLED_REQUEST_ERROR", error);
    }
    const status =
      code === "FORBIDDEN"
        ? 403
        : code === "NOT_FOUND" || code === "FILE_NOT_FOUND"
          ? 404
          : code === "PDF_CLEANUP_TIMEOUT" || code === "OCR_TIMEOUT"
            ? 504
            : code === "STREAM_LIMIT_REACHED" || code === "PDF_BUSY" || code === "OCR_BUSY"
              ? 503
              : /CONFLICT|UNKNOWN|RESOLVED|STALE|NOT_STARTABLE|NOT_READY|BUSY/.test(code)
                ? 409
                : statusCode ?? (code === "REQUEST_FAILED" ? 500 : 400);
    reply.code(status).send({ error: code });
  });

  registerWorkbenchRoutes(app, store, git, operation, model, options.dotModels);
  registerAssistantRoutes(app, store, operation, model, options.dotModels, options.tracing);
  registerTaskRoutes(app, store, git, runtime, operation);
  registerTaskEventRoutes(app, store);
  registerTaskChangeRoutes(app, store, git, runtime, operation);
  registerMemoryRoutes(app, store, operation);
  registerProfileRoutes(app, store, operation);
  app.register(registerResumePdfRoutes, {
    store, operation, model, dotModels: options.dotModels ?? new Map(), tracing: options.tracing,
  });
  registerWorkspaceMemoryRoutes(app, store, operation);
  registerWebRoutes(app, web);
  registerObservabilityRoutes(app, store, options.langfuseReader);

  app.addHook("onReady", async () => {
    const release = store.acquireRuntime();
    try {
      store.recover();
      store.pruneOperations();
      store.pruneGroupTurns();
      store.pruneCompletedDeltas();
      operationCleanup = setInterval(() => {
        try {
          store.pruneOperations();
          store.pruneGroupTurns();
          store.pruneCompletedDeltas();
        } catch (error) {
          console.warn("OPERATION_CLEANUP_FAILED", error);
        }
      }, 60_000).unref();
      releaseRuntime = release;
    } catch (error) {
      release();
      throw error;
    }
  });

  app.addHook("preClose", async () => {
    clearInterval(operationCleanup);
    await runtime.close();
  });
  app.addHook("onClose", async () => {
    try {
      await options.tracing?.close().catch(() => console.warn("LANGFUSE_FLUSH_FAILED"));
    } finally {
      releaseRuntime?.();
    }
  });
  return app;
}

function configuredPort(raw = process.env.PERSONAL_DOT_PORT) {
  if (!raw?.trim()) return 4316;
  const port = Number(raw.trim());
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new Error("PORT_INVALID");
  return port;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const store = new Store();
  const langfuse = langfuseConfiguration();
  const app = createApp({
    store,
    git: new GitWorkspace(),
    model: configuredModel(),
    budgets: configuredRunBudgets(),
    dotModels: configuredDotModels(),
    tracing: configuredTracing(),
    langfuseReader: langfuse && new LangfuseReader(langfuse),
  });
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= (async () => {
      try {
        await app.close();
      } finally {
        store.close();
      }
    })();
    return closing;
  };
  const shutdown = () => {
    void close().catch((error) => {
      console.error("SHUTDOWN_FAILED", error);
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  try {
    console.log(await app.listen({
      host: "127.0.0.1",
      port: configuredPort(),
    }));
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
