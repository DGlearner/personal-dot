import type { FastifyRequest } from "fastify";
import type { Store } from "../infra/db.js";
import type { Operation } from "../types.js";
import { digest } from "../utils.js";

type OperationRequest = Pick<FastifyRequest, "headers" | "url" | "body">;

const slug = (request: OperationRequest) => {
  const key = request.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key))
    throw new Error("IDEMPOTENCY_KEY_REQUIRED");
  return key;
};

export function completeOperation<T>(store: Store, item: Operation, commit: () => T): T {
  return store.transaction(() => {
    const response = commit();
    store.put<Operation>("operation", { ...item, state: "done", response });
    return response;
  });
}

export function createOperation(store: Store) {
  const mutating = new Set<string>();
  return async <T>(
    request: OperationRequest,
    resource: string | undefined,
    mode: boolean | "retryable",
    work: (item: Operation) => Promise<T> | T,
  ) => {
    const id = slug(request);
    const fingerprint = digest([request.url, request.body]);
    const existing = store.get<Operation>("operation", id);
    if (existing) {
      if (existing.fingerprint !== fingerprint)
        throw new Error("IDEMPOTENCY_CONFLICT");
      if (existing.state === "done") return existing.response as T;
      if (existing.state === "unknown") throw new Error("OPERATION_UNKNOWN");
      if (existing.state === "resolved") throw new Error("OPERATION_RESOLVED");
      if (existing.state !== "retryable") throw new Error("OPERATION_BUSY");
    }
    if (resource && mutating.has(resource)) throw new Error("TASK_BUSY");
    if (mode === true && resource && store.list<Operation>("operation")
      .some((operation) => operation.resource === resource && operation.state === "unknown"))
      throw new Error("OPERATION_UNKNOWN");
    const item: Operation = { id, fingerprint, state: "running", resource, route: request.url,
      recovery: mode === true ? "external" : "retryable" };
    if (resource) mutating.add(resource);
    try {
      if (mode === false) return completeOperation(store, item, () => {
        const response = work(item);
        if (response && typeof (response as PromiseLike<T>).then === "function")
          throw new Error("OPERATION_ASYNC_MODE_REQUIRED");
        return response as T;
      });
      store.put("operation", item);
      const response = await work(item);
      const completed = store.get<Operation>("operation", id);
      if (completed?.state !== "done") throw new Error("OPERATION_RECEIPT_REQUIRED");
      return completed.response as T;
    } catch (error) {
      const latest = store.get<Operation>("operation", id);
      if (latest?.state === "done") return latest.response as T;
      const unknown =
        mode === true &&
        !(
          error instanceof Error &&
          /^(?:REVIEW_STALE|TASK_NOT_READY|DIFF_EMPTY|PATH_FORBIDDEN|WORKTREE_NOT_READY|WORKTREE_DIRTY)$/.test(
            error.message,
          )
        );
      if (unknown) store.put("operation", { ...item, state: "unknown" });
      else if (latest?.state === "running") store.removeOperation(item.id);
      throw error;
    } finally {
      if (resource) mutating.delete(resource);
    }
  };
}

export type OperationHandler = ReturnType<typeof createOperation>;
