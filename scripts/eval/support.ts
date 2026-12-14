import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { Store } from "../../src/infra/db.js";
import { fixtureModel, type PiModel } from "../../src/infra/model.js";
import type { Task } from "../../src/types.js";

export type RunCase = (area: string, id: string, scope: "生产模块" | "模拟模型", check: () => unknown) => Promise<void>;

export function syntheticTask(mode: "review" | "resume" | "inspect", id: string): Task {
  return {
    id, mode, dotID: mode === "inspect" ? "zhuma" : mode, repositoryID: null, worktreePath: null,
    baseCommitSha: null, allowedPaths: [], writeAuthorized: false, status: "created",
    prompt: "合成评测", createdAt: "2026-12-14T00:00:00.000Z",
  };
}

export async function withStore<T>(work: (store: Store) => Promise<T>) {
  const store = new Store(":memory:");
  try { return await work(store); }
  finally { store.close(); }
}

export function scriptedModel(
  reply: (context: Parameters<PiModel["streamFn"]>[1]) => AssistantMessage["content"],
): PiModel {
  return {
    ...fixtureModel(syntheticTask("review", "eval-fixture")),
    streamFn(model, context) {
      const content = reply(context);
      const stopReason = content.some(({ type }) => type === "toolCall") ? "toolUse" : "stop";
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: stopReason, message: {
        role: "assistant", content, stopReason, timestamp: 0, api: model.api,
        provider: model.provider, model: model.id,
        usage: { input: 10, output: 5, totalTokens: 15, cacheRead: 0, cacheWrite: 0,
          cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
      } });
      return stream;
    },
  };
}
