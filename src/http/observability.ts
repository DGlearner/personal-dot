import type { FastifyInstance } from "fastify";
import { dashboardWindows, type LangfuseReader } from "../infra/langfuse-reader.js";
import type { Store } from "../infra/db.js";
import type { GroupTurn } from "../infra/group-turn.js";
import type { ChatGroup, CustomDot, DotSettings, Task } from "../types.js";
import { param } from "./request.js";

function groupTimeline(store: Store, taskID: string, runID: string) {
  return store.db.prepare(`
    SELECT seq AS sequence, json_extract(data, '$.type') AS type,
      json_extract(data, '$.createdAt') AS createdAt,
      json_extract(data, '$.data.autoClaim') AS autoClaim,
      json_extract(data, '$.data.requestID') AS delegationID,
      json_extract(data, '$.data.replyTo') AS replyTo,
      json_extract(data, '$.data.from') AS fromDot,
      json_extract(data, '$.data.to') AS toDot,
      json_extract(data, '$.data.status') AS status,
      json_extract(data, '$.data.turnID') AS turnID,
      CASE WHEN json_extract(data, '$.type') = 'run_stopped'
        THEN length(trim(coalesce(json_extract(data, '$.data.receipt.conclusion'), ''))) > 0
      END AS replyRecorded
    FROM timeline
    WHERE task = ? AND json_extract(data, '$.runID') = ?
      AND json_extract(data, '$.type') IN ('run_started','dot_question','dot_answer','run_stopped')
    ORDER BY seq
  `).all(taskID, runID);
}

function scopeOf(value: unknown) {
  if (value === undefined || value === "daily") return "daily" as const;
  if (value === "evaluation") return "evaluation" as const;
  throw new Error("INVALID_INPUT");
}

export function registerObservabilityRoutes(app: FastifyInstance, store: Store, reader?: LangfuseReader) {
  app.get<{ Querystring: { days?: string; scope?: string } }>("/api/observability/dashboard", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const days = dashboardWindows.find((value) => String(value) === (request.query.days ?? "7"));
    if (!days) throw new Error("INVALID_INPUT");
    const end = Date.now();
    const scope = scopeOf(request.query.scope);
    const dashboard = reader ? await reader.dashboard(days, scope) : {
      window: { days, from: new Date(end - days * 86_400_000).toISOString(), to: new Date(end).toISOString() },
      runs: [], observations: [], truncated: false, rootsTruncated: false, childrenTruncated: false,
    };
    const names = <T extends { id: string; name: string }>(kind: string) =>
      store.list<T>(kind).map(({ id, name }) => [id, name]);
    const taskCache = new Map<string, Task | undefined>();
    const getTask = (taskID: string) => {
      if (!taskCache.has(taskID)) taskCache.set(taskID, store.get<Task>("task", taskID));
      return taskCache.get(taskID);
    };
    const resolveOwner = (item: (typeof dashboard.runs)[number]) => {
      const task = scope === "daily" && item.taskID ? getTask(item.taskID) : undefined;
      return task ? { ...item, dotID: task.customDotID ?? task.dotID, groupID: item.groupID ?? task.groupID } : item;
    };
    return {
      configured: !!reader, scope,
      ...dashboard,
      runs: dashboard.runs.map(resolveOwner),
      observations: dashboard.observations.map(resolveOwner),
      dotNames: Object.fromEntries([...names<CustomDot>("custom_dot"), ...names<DotSettings>("dot_settings")]),
      groupNames: Object.fromEntries(names<ChatGroup>("chat_group")),
    };
  });
  app.get<{ Querystring: { scope?: string } }>("/api/observability/runs", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const scope = scopeOf(request.query.scope);
    return { configured: !!reader, runs: reader ? await reader.recent(scope) : [] };
  });
  app.get("/api/observability/turns/:turnID", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const turn = store.require<GroupTurn>("group_turn", param(request, "turnID"));
    return {
      turnID: turn.id, groupID: turn.groupID, route: turn.route,
      traceID: turn.parent?.traceId, taskID: turn.taskID, runID: turn.runID,
      groupEvents: turn.taskID && turn.runID ? groupTimeline(store, turn.taskID, turn.runID) : [],
    };
  });
  app.get("/api/observability/runs/:traceID", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const traceID = param(request, "traceID");
    if (!reader || !/^[a-f0-9]{32}$/.test(traceID)) throw new Error("NOT_FOUND");
    const detail = await reader.detail(traceID);
    const root = detail.observations.find((item) => item.isRoot);
    const turn = root?.turnID && store.get<GroupTurn>("group_turn", root.turnID);
    const taskID = (turn && turn.taskID) || root?.taskID;
    const runID = (turn && turn.runID) || root?.runID;
    const groupEvents = root?.groupID && taskID && runID
      ? groupTimeline(store, taskID, runID)
      : [];
    return { ...detail, groupEvents };
  });
}
