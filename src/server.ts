import Fastify from "fastify";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DotRuntime } from "./agents/runtime.js";
import { registerAssistantRoutes } from "./http/assistants.js";
import { registerMemoryRoutes } from "./http/memories.js";
import { registerObservabilityRoutes } from "./http/observability.js";
import { createOperation } from "./http/operation.js";
import { registerProfileRoutes } from "./http/profile.js";
import { registerTaskChangeRoutes } from "./http/task-changes.js";
import { registerTaskEventRoutes } from "./http/task-events.js";
import { registerTaskRoutes } from "./http/tasks.js";
import { registerWebRoutes } from "./http/web.js";
import { registerWorkbenchRoutes } from "./http/workbench.js";
import { registerWorkspaceMemoryRoutes } from "./http/workspace-memory.js";
import { Store } from "./infra/db.js";
import { GitWorkspace } from "./infra/git.js";
import { configuredTracing, langfuseConfiguration, type RunTracing } from "./infra/langfuse.js";
import { LangfuseReader } from "./infra/langfuse-reader.js";
import { configuredDotModels, configuredModel, type PiModel } from "./infra/model.js";
import { SandboxManager, type TestRunner } from "./infra/sandbox.js";

const disk = dirname(fileURLToPath(import.meta.url));
const web = resolve(
  disk,
  disk.endsWith("src") && !dirname(disk).endsWith("dist")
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
  );
  const operation = createOperation(store);
  let releaseRuntime: (() => void) | undefined;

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
  app.setErrorHandler((error, _request, reply) => {
    const message = error instanceof Error ? error.message : "";
    const code = /^[A-Z_]{3,80}$/.test(message) ? message : "REQUEST_FAILED";
    const statusCode = (error as { statusCode?: number } | null)?.statusCode;
    const status =
      code === "FORBIDDEN"
        ? 403
        : code === "NOT_FOUND"
          ? 404
          : /CONFLICT|UNKNOWN|RESOLVED|STALE|NOT_STARTABLE|NOT_READY|BUSY/.test(code)
            ? 409
            : (statusCode ?? 400);
    reply.code(status).send({ error: code });
  });

  registerWorkbenchRoutes(app, store, git, operation, model, options.dotModels);
  registerAssistantRoutes(app, store, operation, model, options.dotModels, options.tracing);
  registerTaskRoutes(app, store, git, runtime, operation);
  registerTaskEventRoutes(app, store);
  registerTaskChangeRoutes(app, store, git, runtime, operation);
  registerMemoryRoutes(app, store, operation);
  registerProfileRoutes(app, store, operation);
  registerWorkspaceMemoryRoutes(app, store, operation);
  registerWebRoutes(app, web);
  registerObservabilityRoutes(app, store, options.langfuseReader);

  app.addHook("onReady", async () => {
    const release = store.acquireRuntime();
    try {
      store.recover();
      releaseRuntime = release;
    } catch (error) {
      release();
      throw error;
    }
  });

  app.addHook("preClose", async () => {
    await runtime.close();
    await options.tracing?.close().catch(() => console.warn("LANGFUSE_FLUSH_FAILED"));
  });
  app.addHook("onClose", async () => releaseRuntime?.());
  return app;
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
    dotModels: configuredDotModels(),
    tracing: configuredTracing(),
    langfuseReader: langfuse && new LangfuseReader(langfuse),
  });
  const close = async () => {
    await app.close();
    store.close();
  };
  process.once("SIGINT", () => void close());
  process.once("SIGTERM", () => void close());
  try {
    console.log(await app.listen({
      host: "127.0.0.1",
      port: Number(process.env.PERSONAL_DOT_PORT ?? 4316),
    }));
  } catch (error) {
    await close();
    throw error;
  }
}
