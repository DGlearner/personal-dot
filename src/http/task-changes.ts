import type { FastifyInstance } from "fastify";
import type { DotRuntime } from "../agents/runtime.js";
import type { Store } from "../infra/db.js";
import type { GitWorkspace } from "../infra/git.js";
import type { Repository } from "../types.js";
import { digest } from "../utils.js";
import { completeOperation, type OperationHandler } from "./operation.js";
import { input, none, param } from "./request.js";

export function registerTaskChangeRoutes(
  app: FastifyInstance,
  store: Store,
  git: GitWorkspace,
  runtime: DotRuntime,
  operation: OperationHandler,
) {
  app.get("/api/tasks/:id/diff", async (request) => {
    const task = store.task(param(request));
    if (task.status === "completed")
      return (
        store.get("committed_diff", task.id) ?? { diff: "", diffDigest: null }
      );
    if (!task.worktreePath) return { diff: "", diffDigest: null };
    const diff = await git.diff(task);
    const paths = task.workspaceMode === "current" ? task.editedPaths ?? [] :
      await git.currentChanges(task.worktreePath, task.baseCommitSha!);
    const changedTestPaths = paths.filter((path) =>
      /(?:^|\/)(?:__tests__|tests?|specs?)\/|(?:^|\/)test_|[._-](?:test|spec)\.[^/]+$/i.test(path));
    return { diff, diffDigest: digest(diff), changedTestPaths };
  });
  app.post("/api/tasks/:id/revalidate", async (request, reply) => {
    input(request, none);
    const taskID = param(request);
    const run = await operation(request, taskID, false, (item) =>
      runtime.start(store.task(taskID), undefined, item, true),
    );
    return reply.code(202).send(run);
  });
  for (const action of ["commit", "confirm"])
    app.post("/api/tasks/:id/" + action, async () => { throw new Error("FORBIDDEN"); });

  app.post("/api/tasks/:id/release", async (request) => {
    input(request, none);
    const taskID = param(request);
    return operation(request, taskID, true, async (item) => {
      const task = store.task(taskID);
      if (task.workspaceMode === "current" || task.status !== "completed" ||
          !task.commitSha || runtime.running(taskID))
        throw new Error("WORKTREE_NOT_READY");
      if (!task.worktreePath) return completeOperation(store, item, () => task);
      const repository = store.require<Repository>("repository", task.repositoryID!);
      await git.releaseWorktree(repository, task);
      return completeOperation(store, item, () => {
        const released = store.saveTask({ ...task, worktreePath: null });
        store.event(taskID, null, "worktree_released", { commitSha: task.commitSha });
        return released;
      });
    });
  });
}
