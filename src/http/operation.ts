import type { FastifyRequest } from "fastify";
import type { Store } from "../infra/db.js";
import type { Operation } from "../types.js";
import { digest } from "../utils.js";

const slug = (request: FastifyRequest) => {
  const key = request.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(key))
    throw new Error("IDEMPOTENCY_KEY_REQUIRED");
  return key;
};

export function createOperation(store: Store) {
  const mutating = new Set<string>();
  return async <T>(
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
}

export type OperationHandler = ReturnType<typeof createOperation>;
