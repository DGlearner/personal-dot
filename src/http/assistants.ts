import type { FastifyInstance } from "fastify";
import { Type } from "typebox";
import type { Store } from "../infra/db.js";
import { availableModels, type PiModel } from "../infra/model.js";
import { bareConfirmation, matchingDrafts, parseReviewSave, reviewMemoryRequest } from "../agents/interview-review/save-intent.js";
import { explicitGroupRoute, isReviewLookupFollowUp, routeGroupMessage, type GroupRoute } from "../agents/group-routing.js";
import { dots } from "../agents/index.js";
import { matchPendingAction } from "../agents/pending-action.js";
import type { RunTracing } from "../infra/langfuse.js";
import type { GroupTurn } from "../infra/group-turn.js";
import type { ChatGroup, CustomDot, DotSettings, Operation, Task } from "../types.js";
import { id, now } from "../utils.js";
import { completeOperation, type OperationHandler } from "./operation.js";
import { input, object, param, string } from "./request.js";

const groupReviewTasks = `
  SELECT id, data FROM records INDEXED BY task_group_dot WHERE kind = 'task'
    AND json_extract(data, '$.groupID') IS NOT NULL
    AND json_extract(data, '$.groupID') = ? AND json_extract(data, '$.dotID') = 'review'
    AND json_extract(data, '$.customDotID') IS NULL AND json_extract(data, '$.collaboration') IS NULL
    AND json_extract(data, '$.mode') <> 'edit'
`;

function groupDraftTitles(store: Store, groupID: string) {
  // Use the same draft identity and newest-first visibility as currentReviewDrafts(taskID).
  const rows = store.db.prepare(`
    WITH tasks AS (${groupReviewTasks}), drafts AS (
      SELECT timeline.seq, task.id AS taskID, json_extract(timeline.data, '$.runID') AS id,
        json_extract(timeline.data, '$.createdAt') AS reviewedAt,
        COALESCE(json_extract(timeline.data, '$.data.receipt.review.draftID'), 'task:' || task.id) AS draftKey
      FROM tasks AS task JOIN timeline ON timeline.task = task.id
      WHERE json_extract(timeline.data, '$.type') = 'run_stopped'
        AND json_extract(timeline.data, '$.data.status') = 'completed'
        AND json_type(timeline.data, '$.data.receipt.review') = 'object'
    ), newest AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY taskID, draftKey ORDER BY seq DESC) AS position FROM drafts
    ), visible AS (
      SELECT draft.*, json_extract(title.data, '$.title') AS customTitle
      FROM newest AS draft
      LEFT JOIN records AS title ON title.kind = 'workspace_review_title' AND title.id = draft.id
      LEFT JOIN records AS saved ON saved.kind = 'workspace_review' AND saved.id = draft.id
      LEFT JOIN records AS dismissed ON dismissed.kind = 'workspace_review_dismissed' AND dismissed.id = draft.id
      WHERE draft.position = 1 AND saved.id IS NULL AND dismissed.id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM records WHERE kind = 'workspace_review'
            AND COALESCE(json_extract(data, '$.review.draftID'), 'task:' || json_extract(data, '$.taskID')) = draft.draftKey
            AND json_extract(data, '$.reviewedAt') > draft.reviewedAt
        )
    )
    SELECT draft.id, draft.taskID, draft.customTitle,
      substr(COALESCE(NULLIF(json_extract(task.data, '$.title'), ''), json_extract(task.data, '$.prompt')), 1, 100) AS taskTitle,
      json_extract(timeline.data, '$.data.receipt.review.summaryTitle') AS summaryTitle,
      CASE WHEN COALESCE(draft.customTitle, '') = ''
        AND COALESCE(json_extract(timeline.data, '$.data.receipt.review.summaryTitle'), '') = '' THEN COALESCE(
          (SELECT COALESCE(
              CASE WHEN json_type(timeline.data, '$.data.receipt.review.breakdown') = 'object'
                THEN NULLIF(json_extract(value, '$.analysis'), '') END,
              NULLIF(json_extract(value, '$.quote'), ''))
            FROM json_each(timeline.data, '$.data.receipt.review.segments')
            WHERE json_extract(value, '$.kind') = 'question' LIMIT 1),
          NULLIF(json_extract(timeline.data, '$.data.receipt.review.quote'), ''),
          json_extract(task.data, '$.prompt')
        ) END AS fallbackTitle
    FROM visible AS draft JOIN timeline ON timeline.seq = draft.seq
    JOIN records AS task ON task.kind = 'task' AND task.id = draft.taskID
    ORDER BY draft.seq DESC
  `).all(groupID) as { id: string; taskID: string; customTitle: string | null; summaryTitle: string | null;
    taskTitle: string; fallbackTitle: string | null }[];
  return rows.map(row => {
    const title = row.customTitle || row.summaryTitle ||
      (row.fallbackTitle ?? "").trim().split(/\r?\n/, 1)[0]!.slice(0, 100);
    return { id: row.id, taskID: row.taskID, taskTitle: row.taskTitle, title };
  });
}

function groupContinuation(store: Store, group: ChatGroup, current: Task | undefined, message: string):
  { route: GroupRoute; taskID?: string } | undefined {
  if (!group.memberIDs.includes("review")) return;
  const continueWith = (taskID: string) => ({ route: { action: "continue", ownerId: "review" } as const, taskID });
  const candidates = store.db.prepare(`
    WITH tasks AS (${groupReviewTasks}), state AS (
      SELECT task.id, substr(COALESCE(NULLIF(json_extract(task.data, '$.title'), ''),
          json_extract(task.data, '$.prompt')), 1, 100) AS title,
        COALESCE(pending.data, task.data) AS actionData,
        CASE WHEN pending.id IS NULL THEN '$.receipt.' ELSE '$.' END AS actionPath,
        (? = 1 AND json_extract(task.data, '$.status') = 'completed' AND (
          json_array_length(task.data, '$.receipt.reviewMemoryReferences') > 0
          OR json_extract(task.data, '$.receipt.conclusion') GLOB '工作区记忆里还没有已收录的面经。*'
          OR json_extract(task.data, '$.receipt.conclusion') GLOB '已收录的面经中没有找到「*'
        )) AS lookup
      FROM tasks AS task LEFT JOIN records AS pending ON pending.kind = 'review_pending' AND pending.id = task.id
      WHERE json_extract(task.data, '$.status') IN ('completed', 'awaiting_user')
    )
    SELECT id, title, lookup,
      json_extract(actionData, actionPath || 'reviewSaveTitleFor') AS awaitingTitle,
      json_extract(actionData, actionPath || 'reviewSaveChoice.candidateIDs') AS saveIDs,
      json_extract(actionData, actionPath || 'reviewRevisionChoice.candidateIDs') AS revisionIDs
    FROM state WHERE lookup OR awaitingTitle IS NOT NULL
      OR json_array_length(saveIDs) > 0 OR json_array_length(revisionIDs) > 0
    ORDER BY id
  `).all(group.id, Number(isReviewLookupFollowUp(message))) as {
    id: string; title: string; lookup: number; awaitingTitle: string | null; saveIDs: string | null; revisionIDs: string | null;
  }[];
  let drafts: ReturnType<typeof groupDraftTitles> | undefined;
  const text = message.trim();
  const position = text.match(/^(?:第)?([1-9]\d*)(?:份|个)?$/);
  const titleReply = bareConfirmation(text) || /^(?:标题|名字|名称)(?:叫|为|用|是|[：:])/.test(text);
  const cancelsSave = /^取消(?:保存|落盘|收录)[。！!]*$/.test(text);
  const cancelsRevision = /^取消(?:修改|修订)[。！!]*$/.test(text);
  let matchingDraftIDs: Map<string, Set<string>> | undefined;
  const matches = candidates.filter(({ id, lookup, awaitingTitle, saveIDs, revisionIDs }) => {
    if (lookup) return true;
    const saves: string[] = saveIDs ? JSON.parse(saveIDs) : [];
    const revisions: string[] = revisionIDs ? JSON.parse(revisionIDs) : [];
    if ((awaitingTitle && titleReply) || ((awaitingTitle || saves.length) && cancelsSave) ||
        (revisions.length && cancelsRevision)) return matchPendingAction(store, store.task(id), text);

    // Keep the recorded position even when an earlier option has since been removed.
    const selected = position ? saves[Number(position[1]) - 1] : undefined;
    const offered = position ? (selected ? [selected] : []) : [...saves, ...revisions];
    if (!offered.length) return false;
    if (!matchingDraftIDs) {
      matchingDraftIDs = new Map();
      drafts ??= groupDraftTitles(store, group.id);
      for (const draft of drafts) {
        if (!position && draft.id !== text && draft.title !== text) continue;
        const ids = matchingDraftIDs.get(draft.taskID) ?? new Set<string>();
        ids.add(draft.id);
        matchingDraftIDs.set(draft.taskID, ids);
      }
    }
    return offered.some(draftID => matchingDraftIDs?.get(id)?.has(draftID));
  });
  if (matches.length === 1) return continueWith(matches[0]!.id);
  if (matches.length > 1) return { route: { action: "clarify", taskChoices: matches.map(({ id, title }) => ({ taskID: id, title })) } };

  // A named save or lookup may refer to a draft from another task in this group.
  const save = parseReviewSave(message);
  if ((!save && !reviewMemoryRequest(message)) || (!save?.target && current?.dotID !== "review" && !/面经|复盘/.test(message)) ||
      /分别|各自|并行|新建任务/.test(message)) return;
  drafts ??= groupDraftTitles(store, group.id);
  const named = matchingDrafts(drafts, message);
  const relevant = save?.target || named.length ? named : drafts;
  const taskIDs = new Set(relevant.map(draft => draft.taskID));
  if (named.length && taskIDs.size > 1) {
    const taskChoices = [...new Map(named.map(({ taskID, taskTitle }) => [taskID, { taskID, title: taskTitle }])).values()];
    return { route: { action: "clarify", taskChoices } };
  }
  if (current && taskIDs.has(current.id)) return continueWith(current.id);
  if (taskIDs.size === 1) return continueWith([...taskIDs][0]!);
  if (taskIDs.size > 1 && save)
    return { route: { action: "clarify", draftTitles: drafts.map(draft => draft.title) } };
}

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
    const route = async (item: Operation) => {
      const controller = new AbortController();
      const abort = () => {
        if (!reply.raw.writableEnded) controller.abort(new Error("CLIENT_CLOSED"));
      };
      if (reply.raw.destroyed && !reply.raw.writableEnded) abort();
      else reply.raw.on("close", abort);
      try {
        const turnID = id();
        const explicit = explicitGroupRoute(message, members, ownerId);
        const continuation = explicit ? undefined : groupContinuation(store, group, task, message);
        const decide = async (provider?: PiModel) => {
          if (explicit) return explicit;
          if (continuation) return continuation.route;
          const current = task && ownerId ? {
            ownerId, status: task.status, topic: (task.title || task.prompt).slice(0, 350),
            recent: store.recentUserInputs(task.id).map((input) => input.slice(0, 250)),
            reply: task.receipt?.conclusion.slice(0, 500),
            hasPendingReviewDraft: ownerId === "review" && !!task.receipt?.review && bareConfirmation(message) &&
              store.currentReviewDrafts(task.id).some(draft => draft.id === task.receipt?.runID),
          } : undefined;
          const selected = await routeGroupMessage(message, members, current, provider, controller.signal);
          // The composer registers public GitHub links and starts a task pinned to that source.
          if (selected.action === "continue" && selected.ownerId === "zhuma" && message
            .match(/https:\/\/github\.com\/[^\s<>，。！？、）》」】]+/gi)
            ?.some(link => /^https:\/\/github\.com\/[\w-]+\/[\w.-]+(?:\/commit\/[a-f\d]{40})?\/?$/i.test(link.replace(/[),.;]+$/, ""))))
            return { ...selected, action: "new_task" as const };
          return selected;
        };
        const result = tracing ? await tracing.route(turnID, group.id, model, decide) : { route: await decide(model) };
        const targetID = continuation?.taskID ?? taskID;
        const binding = result.route.action === "continue" && targetID ? { taskID: targetID } : {};
        const response = { ...result.route, turnID, ...binding };
        return completeOperation(store, item, () => {
          store.put<GroupTurn>("group_turn", { id: turnID, groupID: group.id, createdAt: now(), ...binding, ...result });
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
