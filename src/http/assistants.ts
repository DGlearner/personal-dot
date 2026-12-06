import type { FastifyInstance } from "fastify";
import { Type } from "typebox";
import type { Store } from "../infra/db.js";
import { availableModels, type PiModel } from "../infra/model.js";
import type { ChatGroup, CustomDot, DotSettings } from "../types.js";
import { id } from "../utils.js";
import type { OperationHandler } from "./operation.js";
import { input, object, param, string } from "./request.js";

export function registerAssistantRoutes(
  app: FastifyInstance,
  store: Store,
  operation: OperationHandler,
  model?: PiModel,
  dotModels: ReadonlyMap<string, PiModel> = new Map(),
) {
  const models = availableModels(model, dotModels);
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
