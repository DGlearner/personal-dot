import type { FastifyInstance } from "fastify";
import { Type } from "typebox";
import type { Store } from "../infra/db.js";
import type { Memory } from "../types.js";
import { digest, id, now } from "../utils.js";
import type { OperationHandler } from "./operation.js";
import { input, none, object, param, string } from "./request.js";

export function registerMemoryRoutes(
  app: FastifyInstance,
  store: Store,
  operation: OperationHandler,
) {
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
      if (args.scope !== "user" && !args.subject) throw new Error("INVALID_INPUT");
      if (args.scope === "user" && args.subject !== undefined) throw new Error("INVALID_INPUT");
      const subject = args.scope === "user" ? "local" : args.subject!;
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
    const action = param(request, "action");
    if (action !== "approve" && action !== "revoke") throw new Error("NOT_FOUND");
    const memoryID = param(request);
    return operation(request, undefined, false, () => {
      const memory = store.require<Memory>("memory", memoryID);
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
    });
  });
}
