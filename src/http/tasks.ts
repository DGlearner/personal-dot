import type { FastifyInstance } from "fastify";
import type { GroupTurn } from "../infra/group-turn.js";
import { Type } from "typebox";
import type { DotRuntime } from "../agents/runtime.js";
import { interviewRevisionNumber } from "../agents/interview-review/breakdown.js";
import type { Store } from "../infra/db.js";
import { repoPath, repoReadPath, type GitWorkspace } from "../infra/git.js";
import type { ChatGroup, CustomDot, Repository, Run, Task } from "../types.js";
import { id, now } from "../utils.js";
import { completeOperation, type OperationHandler } from "./operation.js";
import { input, none, object, param, string } from "./request.js";

const verificationProfile = object({
  image: Type.String({ pattern: "^[a-zA-Z0-9./:_-]+@sha256:[a-f0-9]{64}$", maxLength: 250 }),
  executable: Type.String({ pattern: "^(?:/[a-zA-Z0-9_.-]+)*/?[a-zA-Z][a-zA-Z0-9_.-]*$", maxLength: 150 }),
  args: Type.Array(Type.String({ maxLength: 500, pattern: "^[^\\u0000\\r\\n]*$" }), { maxItems: 30 }),
  inputs: Type.Optional(Type.Array(string(), { minItems: 1, maxItems: 30 })),
  timeoutSeconds: Type.Integer({ minimum: 1, maximum: 120 }),
});

const resumeFields = {
  experienceType: Type.Optional(Type.Union([Type.Literal("personal"), Type.Literal("internship")])),
  target: string(4000),
  contribution: string(8000),
  projectName: Type.Optional(string(160)),
  projectSummary: Type.Optional(string(3000)),
  period: Type.Optional(string(80)),
  techStack: Type.Optional(Type.Array(string(100), { maxItems: 24 })),
};

export function registerTaskRoutes(
  app: FastifyInstance,
  store: Store,
  git: GitWorkspace,
  runtime: DotRuntime,
  operation: OperationHandler,
) {
  app.post("/api/tasks", async (request) => {
    const args = input(
      request,
      object({
        mode: Type.Union([
          Type.Literal("inspect"),
          Type.Literal("edit"),
          Type.Literal("review"),
          Type.Literal("chat"),
          Type.Literal("resume"),
        ]),
        resumeInput: Type.Optional(object({ ...resumeFields,
          sourceTaskID: Type.Optional(string(64)), sourceRunID: Type.Optional(string(64)) })),
        customDotID: Type.Optional(string(64)),
        groupID: Type.Optional(string(64)),
        repositoryID: Type.Optional(string(64)),
        ref: Type.Optional(string(200)),
        prompt: string(16_000),
        allowedPaths: Type.Optional(Type.Array(string(), { maxItems: 15 })),
        handoffFrom: Type.Optional(string(64)),
        evidenceFrom: Type.Optional(object({
          taskID: string(64),
          runID: string(64),
          claimID: string(64),
        })),
        readScope: Type.Optional(string(500)),
        workspaceMode: Type.Optional(Type.Union([Type.Literal("current"), Type.Literal("worktree")])),
        acceptance: Type.Optional(string(2000)),
        verification: Type.Optional(verificationProfile),
      }),
    );
    return operation(
      request,
      undefined,
      "retryable",
      async (pending) => {
        const dotID = args.mode === "inspect" || args.mode === "edit" ? "zhuma" : args.mode;
        if (String(args.mode) === "edit") throw new Error("FORBIDDEN");
        if (dotID !== "resume" && args.resumeInput) throw new Error("INVALID_INPUT");
        if ((dotID === "chat") !== !!args.customDotID) throw new Error("INVALID_INPUT");
        if (args.customDotID) store.require<CustomDot>("custom_dot", args.customDotID);
        const group = args.groupID ? store.require<ChatGroup>("chat_group", args.groupID) : undefined;
        if (group && !group.memberIDs.includes(args.customDotID ?? dotID)) throw new Error("FORBIDDEN");
        const repository = args.mode === "review" || args.mode === "chat" ||
          (args.mode === "resume" && !args.repositoryID) ||
          (args.mode === "inspect" && !args.repositoryID)
          ? null
          : store.require<Repository>("repository", args.repositoryID ?? "");
        const sha = repository && args.mode !== "resume"
          ? await git.resolveCommit(repository, args.ref ?? repository.defaultRef)
          : null;
        const permission = [
          ...new Set((args.allowedPaths ?? []).map((path) => repoPath(path))),
        ];
        if (args.workspaceMode || args.acceptance || args.verification)
          throw new Error("INVALID_INPUT");
        if (repository && (args.mode === "review" || args.mode === "chat"))
          throw new Error("INVALID_INPUT");
        if (args.ref && (args.mode === "review" || args.mode === "chat" || args.mode === "resume"))
          throw new Error("INVALID_INPUT");
        if (args.handoffFrom) {
          const source = store.task(args.handoffFrom);
          if (source.status !== "completed" || args.mode !== "inspect" || source.mode !== "review")
            throw new Error("INVALID_HANDOFF");
        }
        let evidenceHandoff: Task["evidenceHandoff"];
        if (args.evidenceFrom) {
          const reference = args.evidenceFrom;
          const source = store.task(reference.taskID);
          if (args.handoffFrom || args.mode !== "review" || !args.groupID ||
              args.groupID !== source.groupID || source.mode !== "inspect" ||
              !store.require<ChatGroup>("chat_group", args.groupID).memberIDs.includes("zhuma"))
            throw new Error("INVALID_HANDOFF");
          const receipt = store.completedReceipt(source.id, reference.runID);
          const claim = receipt?.claims?.find(({ id }) => id === reference.claimID);
          if (!receipt || !claim) throw new Error("INVALID_HANDOFF");
          evidenceHandoff = {
            sourceTaskID: source.id,
            sourceRunID: reference.runID,
            claims: [claim],
            citations: receipt.citations.filter(({ evidenceID }) => claim.evidenceIDs.includes(evidenceID)),
          };
        }
        const resumeInput = args.resumeInput;
        if (resumeInput) {
          const { sourceTaskID, sourceRunID } = resumeInput;
          if (!!sourceTaskID !== !!sourceRunID || args.evidenceFrom)
            throw new Error("INVALID_HANDOFF");
          if (sourceTaskID && sourceRunID) {
            const source = store.task(sourceTaskID);
            if (!group || !group.memberIDs.includes("zhuma") || source.groupID !== group.id ||
                source.dotID !== "zhuma" || source.mode !== "inspect" || !source.repositoryID ||
                (repository && source.repositoryID !== repository.id))
              throw new Error("INVALID_HANDOFF");
            const receipt = store.completedReceipt(sourceTaskID, sourceRunID);
            if (!receipt) throw new Error("INVALID_HANDOFF");
            const claims = (receipt.claims ?? []).filter((claim) => claim.support === "supported");
            if (!claims.length) throw new Error("INVALID_HANDOFF");
            const ids = new Set(claims.flatMap(({ evidenceIDs }) => evidenceIDs));
            evidenceHandoff = { sourceTaskID, sourceRunID, claims,
              citations: receipt.citations.filter(({ evidenceID }) => ids.has(evidenceID)) };
          }
          if (!resumeInput.projectName && !repository) throw new Error("INVALID_INPUT");
        }
        if (args.readScope && args.mode !== "inspect") throw new Error("INVALID_INPUT");
        if (args.mode === "inspect" && !repository && (args.ref || args.readScope))
          throw new Error("REPOSITORY_REQUIRED");
        const task: Task = {
          id: id(),
          mode: args.mode,
          dotID,
          resumeInput: resumeInput && {
            experienceType: resumeInput.experienceType,
            projectName: resumeInput.projectName?.trim(),
            projectSummary: resumeInput.projectSummary?.trim(),
            target: resumeInput.target.trim(),
            contribution: resumeInput.contribution.trim(),
            period: resumeInput.period?.trim(),
            techStack: resumeInput.techStack?.map((item) => item.trim()),
          },
          customDotID: args.customDotID,
          groupID: args.groupID,
          repositoryID: repository?.id ?? null,
          baseCommitSha: sha,
          allowedPaths: permission,
          readScope: args.readScope ? repoReadPath(args.readScope, true) : undefined,
          prompt: args.prompt,
          worktreePath: null,
          status: "created",
          writeAuthorized: false,
          createdAt: now(),
          handoffFrom: args.handoffFrom,
          evidenceHandoff,
        };
        const tracked = { ...pending, resource: task.id };
        return completeOperation(store, tracked, () => {
          store.saveTask(task);
          store.event(task.id, null, "task_created", { status: task.status });
          return task;
        });
      },
    );
  });

  app.get("/api/tasks/:id", async (request) => {
    const task = store.task(param(request));
    return { task, run: task.runID ? store.require("run", task.runID) : null };
  });

  app.get("/api/tasks/:id/runs/:runID/evidence/:evidenceID", async (request) => {
    const task = store.task(param(request));
    if (task.mode !== "inspect") throw new Error("NOT_FOUND");
    const receipt = store.completedReceipt(task.id, param(request, "runID"), true);
    const cite = receipt?.citations.find(({ evidenceID }) => evidenceID === param(request, "evidenceID"));
    const run = store.get<Run>("run", param(request, "runID"));
    const source = receipt?.repositorySource ?? receipt?.overviewSource
      ?? (run?.taskID === task.id ? run.repositorySource : undefined);
    const repositoryID = source?.repositoryID ?? task.repositoryID;
    const commit = source?.commitSha ?? task.baseCommitSha;
    if (!repositoryID || !cite || cite.commitSha !== commit) throw new Error("NOT_FOUND");
    const scope = receipt?.repositorySource?.readScope ?? run?.repositorySource?.readScope ?? task.readScope ?? ".";
    if (scope !== "." && cite.path !== scope && !cite.path.startsWith(scope + "/")) throw new Error("NOT_FOUND");
    const repository = store.require<Repository>("repository", repositoryID);
    const read = await git.readLines(repository, cite.commitSha, cite.path, cite.startLine, cite.endLine);
    if (read.contentDigest !== cite.contentDigest) throw new Error("NOT_FOUND");
    return { ...cite, text: read.text };
  });

  app.post("/api/tasks/:id/title", async (request) => {
    const { title } = input(request, object({ title: string(80) }));
    const taskID = param(request);
    return operation(request, taskID, false, () => {
      const task = store.task(taskID);
      const name = title.replace(/\s+/g, " ").trim();
      return store.saveTask({ ...task, title: name });
    });
  });

  app.get("/api/tasks/:id/context", async (request) => {
    const task = store.task(param(request));
    return runtime.sessionContext(task.id);
  });

  app.get("/api/tasks/:id/context/draft", async (request) => {
    const task = store.task(param(request));
    const test = task.receipt?.test?.status;
    const status = test ? {
      passed: "通过", failed: "失败", unavailable: "环境不可用", cancelled: "已取消",
    }[test] : undefined;
    const draft = [
      "原始目标：" + task.prompt.trim().slice(0, 650),
      task.acceptance && "验收条件：" + task.acceptance.slice(0, 450),
      ...store.recentUserInputs(task.id).map((message) => "最近补充：" + message.trim().slice(0, 400)),
      status && "上次验证：" + status,
      ...((task.receipt?.gaps ?? []).slice(0, 2).map((gap) => "待确认：" + gap.slice(0, 250))),
    ].filter(Boolean).join("\n");
    return { draft };
  });

  app.post("/api/tasks/:id/context", async (request) => {
    const data = input(request, object({
      notes: Type.String({ maxLength: 4000 }),
      destination: string(64),
    }));
    const taskID = param(request);
    return operation(request, taskID, false, () =>
      runtime.saveSessionContext(taskID, data.notes, data.destination),
    );
  });

  app.post("/api/tasks/:id/authorize", async () => { throw new Error("FORBIDDEN"); });
  app.post("/api/tasks/:id/runs", async (request, reply) => {
    const args = input(
      request,
      object({
        answer: Type.Optional(string(16000)),
        mentions: Type.Optional(Type.Array(string(64), { minItems: 1, maxItems: 30, uniqueItems: true })),
        autoClaim: Type.Optional(Type.Boolean()),
        turnID: Type.Optional(Type.String({ pattern: "^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$" })),
        mentionRepositoryID: Type.Optional(string(64)),
        reviewDraftRunID: Type.Optional(string(64)),
        sourceOnly: Type.Optional(string(500)),
        repositorySelection: Type.Optional(object({
          repositoryID: string(64),
          ref: Type.Optional(string(200)),
          readScope: Type.Optional(string(500)),
        })),
        resumeQuestionnaire: Type.Optional(object({
          runID: string(64),
          fields: object({ ...resumeFields, projectName: string(160) }),
        })),
      }),
    );
    const taskID = param(request);
    const run = await operation(request, taskID, "retryable", async (item) => {
      const task = store.task(taskID);
      if (args.turnID && !args.autoClaim) throw new Error("INVALID_INPUT");
      if (args.repositorySelection) {
        if (task.mode !== "inspect" || task.groupID || task.repositoryID || task.baseCommitSha || task.activeRepositorySource ||
            !args.answer || args.sourceOnly || args.reviewDraftRunID || args.resumeQuestionnaire ||
            args.autoClaim || args.mentions || args.mentionRepositoryID)
          throw new Error("INVALID_INPUT");
        const startable = ["created", "awaiting_user", "failed", "cancelled"].includes(task.status) ||
          (!!args.answer && task.status === "completed");
        if (runtime.running(taskID) || !startable) throw new Error("TASK_NOT_STARTABLE");
        const selection = args.repositorySelection;
        const repository = store.require<Repository>("repository", selection.repositoryID);
        const readScope = selection.readScope ? repoReadPath(selection.readScope, true) : undefined;
        const baseCommitSha = await git.resolveCommit(repository, selection.ref ?? repository.defaultRef);
        const latest = store.task(taskID);
        if (latest.repositoryID || latest.baseCommitSha || latest.activeRepositorySource)
          throw new Error("INVALID_INPUT");
        return runtime.start({ ...latest, repositoryID: repository.id, baseCommitSha, readScope }, { answer: args.answer, operation: item });
      }
      if (args.autoClaim || args.mentions || args.mentionRepositoryID) {
        const group = task.groupID ? store.require<ChatGroup>("chat_group", task.groupID) : undefined;
        const owner = task.customDotID ?? task.dotID;
        if (!group || task.collaboration || !group.memberIDs.includes(owner) || (!args.mentions && !args.autoClaim) ||
            (args.mentions && (!args.mentions.includes(owner) || args.mentions.some((id) => !group.memberIDs.includes(id)))) ||
            args.sourceOnly || args.reviewDraftRunID || args.resumeQuestionnaire ||
            (args.mentionRepositoryID && (owner === "zhuma" || !args.mentions?.includes("zhuma"))))
          throw new Error("INVALID_INPUT");
        const repository = args.mentionRepositoryID ? store.require<Repository>("repository", args.mentionRepositoryID) : undefined;
        const turn = args.turnID ? store.require<GroupTurn>("group_turn", args.turnID) : undefined;
        if (turn) {
          if (turn.groupID !== group.id || turn.route.action === "clarify" || turn.route.ownerId !== owner ||
              (turn.taskID && turn.taskID !== task.id)) throw new Error("INVALID_INPUT");
          const boundRunID = turn.runID;
          if (boundRunID) {
            if (turn.startFingerprint && turn.startFingerprint !== item.fingerprint) throw new Error("IDEMPOTENCY_CONFLICT");
            return completeOperation(store, item, () => store.require<Run>("run", boundRunID));
          }
        }
        return runtime.start(task, {
          answer: args.answer,
          operation: item,
          mentions: { members: args.mentions ?? [], repository, autoClaim: args.autoClaim, turn },
        });
      }
      if (args.reviewDraftRunID) {
        if (task.mode !== "review" || !args.answer || args.sourceOnly || args.resumeQuestionnaire ||
            (args.answer !== "补充面经" && interviewRevisionNumber(args.answer) === undefined))
          throw new Error("INVALID_INPUT");
        if (!store.currentReviewDrafts(taskID).some(({ id }) => id === args.reviewDraftRunID))
          throw new Error(store.reviewCandidates(taskID).some(({ id }) => id === args.reviewDraftRunID)
            ? "REVIEW_DRAFT_STALE" : "NOT_FOUND");
        return runtime.start(task, { answer: args.answer, operation: item, reviewDraftRunID: args.reviewDraftRunID });
      }
      if (args.sourceOnly) {
        const scope = repoReadPath(args.sourceOnly, true);
        const active = !task.groupID && !task.collaboration ? task.activeRepositorySource : undefined;
        const parent = (active ? active.readScope : task.readScope) ?? ".";
        if (task.mode !== "inspect" || !(active?.repositoryID ?? task.repositoryID) || !args.answer || args.resumeQuestionnaire ||
            scope === "." || (parent !== "." && scope !== parent && !scope.startsWith(parent + "/")))
          throw new Error("INVALID_INPUT");
        return runtime.start(task, { answer: args.answer, operation: item, sourceOnly: scope });
      }
      const questionnaire = args.resumeQuestionnaire;
      if (!questionnaire) return runtime.start(task, { answer: args.answer, operation: item });
      if (task.mode !== "resume" || task.status !== "awaiting_user" ||
          task.runID !== questionnaire.runID || task.receipt?.runID !== questionnaire.runID ||
          !task.receipt.resumeQuestionnaire)
        throw new Error("TASK_NOT_STARTABLE");
      return runtime.start({ ...task, resumeInput: questionnaire.fields }, { operation: item });
    });
    return reply.code(202).send(run);
  });
  app.post("/api/tasks/:id/cancel", async (request) => {
    input(request, none);
    const taskID = param(request);
    return operation(request, taskID, "retryable", async (item) => {
      if (!runtime.running(taskID)) throw new Error("TASK_NOT_STARTABLE");
      const tracked = { ...item, cancelRunID: store.task(taskID).runID };
      store.put("operation", tracked);
      await runtime.cancel(taskID);
      return completeOperation(store, tracked, () => store.task(taskID));
    });
  });
}
