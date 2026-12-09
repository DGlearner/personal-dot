import type { FastifyInstance } from "fastify";
import { basename } from "node:path";
import { Type } from "typebox";
import { dots } from "../agents/index.js";
import type { Store } from "../infra/db.js";
import { githubRepository, type GitWorkspace } from "../infra/git.js";
import { availableModels, type PiModel } from "../infra/model.js";
import type { ChatGroup, CustomDot, DotSettings, Operation, Repository } from "../types.js";
import { id, now } from "../utils.js";
import { completeOperation, type OperationHandler } from "./operation.js";
import { input, object, param, string } from "./request.js";

export function registerWorkbenchRoutes(
  app: FastifyInstance,
  store: Store,
  git: GitWorkspace,
  operation: OperationHandler,
  model?: PiModel,
  dotModels: ReadonlyMap<string, PiModel> = new Map(),
) {
  app.get("/api/bootstrap", async () => ({
    model: model?.model.id ?? null,
    thinkingLevel: model?.thinkingLevel ?? null,
    mode: model ? "live" : "fixture",
    dotModels: Object.fromEntries(Array.from(dotModels, ([dotID, setting]) => [dotID, setting.model.id])),
    modelChoices: [...availableModels(model, dotModels).keys()],
    dotSettings: store.list<DotSettings>("dot_settings"),
    dotCapabilities: Object.fromEntries(Object.entries(dots).map(([id, dot]) => [id, dot.capabilities])),
    repositories: store.list<Repository>("repository"),
    tasks: store.listConversations(),
    customDots: store.list<CustomDot>("custom_dot"),
    groups: store.list<ChatGroup>("chat_group"),
  }));
  app.get("/api/tasks/search", async (request) => {
    const { q } = request.query as { q?: unknown };
    if (typeof q !== "string" || !q.trim() || q.length > 200)
      throw new Error("INVALID_INPUT");
    return store.listConversations(q);
  });
  app.get("/api/operations/:id", async (request) =>
    store.require<Operation>("operation", param(request)),
  );
  app.get("/api/operations", async (request) => {
    const { resource } = request.query as { resource?: unknown };
    if (resource !== undefined && (typeof resource !== "string" || resource.length > 200)) throw new Error("INVALID_INPUT");
    return store.list<Operation>("operation").filter((item) => item.state === "unknown" &&
      (resource === undefined || item.resource === resource));
  });
  app.post("/api/operations/:id/resolve", async (request) => {
    const key = param(request);
    const { note } = input(request, object({ note: string(1000) }));
    if (!note.trim()) throw new Error("INVALID_INPUT");
    const unknown = store.require<Operation>("operation", key);
    return operation(request, unknown.resource, false, () => {
      const item = store.require<Operation>("operation", key);
      if (item.state !== "unknown") throw new Error("OPERATION_NOT_READY");
      return store.put<Operation>("operation", { ...item, state: "resolved", resolution: { note: note.trim(), at: now() } });
    });
  });
  app.post("/api/repositories", async (request) => {
    const args = input(
      request,
      object({ path: string(1500), ref: Type.Optional(string(200)) }),
    );
    return operation(request, undefined, "retryable", async (item) => {
      const remote = githubRepository(args.path);
      if (remote) {
        const previous = remote.commit && store.list<Repository>("repository").find(
          (entry) => entry.sourceURL === remote.sourceURL && entry.defaultRef === remote.commit,
        );
        if (previous) return completeOperation(store, item, () => ({ repository: previous,
          commitSha: previous.defaultRef, status: { branch: "snapshot", dirty: false } }));
        const { path, sha } = await git.fetchGitHub(remote);
        return completeOperation(store, item, () => ({
          repository: store.put<Repository>("repository", { id: id(), name: remote.name, path, defaultRef: sha, sourceURL: remote.sourceURL }),
          commitSha: sha, status: { branch: "snapshot", dirty: false },
        }));
      }
      const path = await git.root(args.path);
      const ref = args.ref ?? "HEAD";
      const commitSha = await git.resolveCommit({ path }, ref);
      const next = { id: id(), name: basename(path), path, defaultRef: ref };
      const status = await git.status(next);
      return completeOperation(store, item, () => {
        const previous = store.list<Repository>("repository").find((repo) => repo.path === path);
        const repository = store.put("repository", { ...next, id: previous?.id ?? next.id });
        return { repository, commitSha, status };
      });
    });
  });
}
