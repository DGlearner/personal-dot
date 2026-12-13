import type { FastifyInstance } from "fastify";
import { Type } from "typebox";
import type { Store } from "../infra/db.js";
import { availableModels, type PiModel } from "../infra/model.js";
import { routeGroupMessage } from "../agents/group-routing.js";
import { dots } from "../agents/index.js";
import type { RunTracing } from "../infra/langfuse.js";
import type { GroupTurn } from "../infra/group-turn.js";
import type { ChatGroup, CustomDot, DotSettings, Operation, Task } from "../types.js";
import { id, now } from "../utils.js";
import { completeOperation, type OperationHandler } from "./operation.js";
import { input, object, param, string } from "./request.js";

export function registerAssistantRoutes(
  app: FastifyInstance,
  store: Store,
  operation: OperationHandler,
  model?: PiModel,
  dotModels: ReadonlyMap<string, PiModel> = new Map(),
  tracing?: RunTracing,
) {
  const models = availableModels(model, dotModels);
  app.post("/api/groups/:id/route", async (request, reply) => {
    const { message, taskID } = input(request, object({ message: string(16000), taskID: Type.Optional(string(64)) }));
    const group = store.require<ChatGroup>("chat_group", param(request));
    const task = taskID ? store.require<Task>("task", taskID) : undefined;
    const ownerId = task?.customDotID ?? task?.dotID;
    if (task && (task.groupID !== group.id || task.collaboration || !ownerId || !group.memberIDs.includes(ownerId)))
      throw new Error("INVALID_INPUT");
    const names = { zhuma: "筑码", resume: "简历", review: "面试复盘" };
    const members = group.memberIDs.map((id) => {
      const builtin = id === "zhuma" || id === "resume" || id === "review" ? id : undefined;
      const custom = builtin ? undefined : store.get<CustomDot>("custom_dot", id);
      return {
        id, name: store.get<DotSettings>("dot_settings", id)?.name ?? (builtin ? names[builtin] : custom?.name ?? id),
        role: (builtin ? dots[builtin].capabilities?.description ?? "" : custom?.role ?? "").slice(0, 350),
      };
    });
    const current = task && ownerId ? {
      ownerId, status: task.status, topic: (task.title || task.prompt).slice(0, 350),
      recent: store.recentUserInputs(task.id).map((input) => input.slice(0, 250)),
      reply: task.receipt?.conclusion.slice(0, 500),
      hasPendingReviewDraft: ownerId === "review" ? store.currentReviewDrafts(task.id).length > 0 : undefined,
    } : undefined;
    const route = async (item: Operation) => {
      const controller = new AbortController();
      const abort = () => {
        if (!reply.raw.writableEnded) controller.abort(new Error("CLIENT_CLOSED"));
      };
      if (reply.raw.destroyed && !reply.raw.writableEnded) abort();
      else reply.raw.on("close", abort);
      try {
        const turnID = id();
        const decide = (provider?: PiModel) => routeGroupMessage(message, members, current, provider, controller.signal);
        const result = tracing ? await tracing.route(turnID, group.id, model, decide) : { route: await decide(model) };
        const response = { ...result.route, turnID };
        return completeOperation(store, item, () => {
          store.put<GroupTurn>("group_turn", { id: turnID, groupID: group.id, createdAt: now(), ...result });
          return response;
        });
      } finally {
        reply.raw.off("close", abort);
      }
    };
    return operation(request, undefined, "retryable", route);
  });
  app.post("/api/dots/:id/settings", async (request) => {
    const dotID = param(request);
    if (dotID !== "zhuma" && dotID !== "review" && dotID !== "resume") store.require<CustomDot>("custom_dot", dotID);
    const { name, modelID } = input(request, object({
      name: string(48),
      modelID: Type.Union([Type.String(), Type.Null()]),
    }));
    if (modelID !== null && !models.has(modelID)) throw new Error("MODEL_NOT_AVAILABLE");
    return operation(request, "dot_settings/" + dotID, false, () =>
      store.put<DotSettings>("dot_settings", { id: dotID, name: name.trim(), modelID }),
    );
  });

  app.post("/api/dots", async (request) => {
    const { name, role } = input(request, object({
      name: string(48),
      role: Type.Optional(Type.String({ maxLength: 2000 })),
    }));
    return operation(request, undefined, false, () =>
      store.put<CustomDot>("custom_dot", { id: id(), name: name.trim(), role: role?.trim() ?? "" }),
    );
  });

  app.post("/api/groups", async (request) => {
    const { name, goal, memberIDs } = input(request, object({
      name: string(48),
      goal: Type.Optional(Type.String({ maxLength: 2000 })),
      memberIDs: Type.Array(string(64), { minItems: 1, maxItems: 30, uniqueItems: true }),
    }));
    return operation(request, undefined, false, () => {
      for (const member of memberIDs) {
        if (member !== "zhuma" && member !== "review" && member !== "resume") store.require<CustomDot>("custom_dot", member);
      }
      return store.put<ChatGroup>("chat_group", {
        id: id(),
        name: name.trim(),
        goal: goal?.trim() ?? "",
        memberIDs,
      });
    });
  });
}
