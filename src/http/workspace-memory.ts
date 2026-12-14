import type { FastifyInstance } from "fastify";
import { Type } from "typebox";
import type { Store } from "../infra/db.js";
import { finishDraftAction } from "../agents/pending-action.js";
import type { ProjectMemory, Repository, ResumeMemory, ResumePdfMemory, ReviewMemory } from "../types.js";
import { lastReviewGroupNumber, saveReviewMemory } from "../agents/interview-review/memory.js";
import { withInterviewReviewFormat } from "../agents/interview-review/format-review.js";
import { editResumeMemory, resumeMemoryWithVerification } from "../agents/resume/memory.js";
import { now } from "../utils.js";
import type { OperationHandler } from "./operation.js";
import { input, object, param, string } from "./request.js";

const isoDatePattern = "^\\d{4}-\\d{2}-\\d{2}$";
const resumeEditor = {
  title: string(160),
  resumeDate: Type.String({ pattern: isoDatePattern }),
  content: string(16000),
};

function validateIsoDate(value: string) {
  const date = new Date(value + "T00:00:00Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value)
    throw new Error("INVALID_INPUT");
}

export function registerWorkspaceMemoryRoutes(
  app: FastifyInstance,
  store: Store,
  operation: OperationHandler,
) {
  app.get("/api/workspace-memory/resume", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return {
      saved: store.list<ResumeMemory>("workspace_resume").map(resumeMemoryWithVerification),
      pdfs: store.list<ResumePdfMemory>("workspace_resume_pdf"),
    };
  });

  app.get("/api/workspace-memory/resume/:id", async (request) => {
    const saved = store.get<ResumeMemory>("workspace_resume", param(request));
    return { saved: saved ? resumeMemoryWithVerification(saved) : null };
  });

  app.post("/api/workspace-memory/resume/:id", async (request) => {
    const { taskID, title, resumeDate, content } = input(request, object({
      taskID: string(64), title: resumeEditor.title,
      resumeDate: Type.Optional(resumeEditor.resumeDate),
      content: Type.Optional(resumeEditor.content),
    }));
    if (resumeDate) validateIsoDate(resumeDate);
    const runID = param(request);
    return operation(request, "workspace_resume/" + runID, false, () => {
      const task = store.task(taskID);
      if (task.mode !== "resume" || task.dotID !== "resume") throw new Error("NOT_FOUND");
      const saved = store.get<ResumeMemory>("workspace_resume", runID);
      if (saved) {
        if (saved.taskID !== taskID) throw new Error("NOT_FOUND");
        return resumeMemoryWithVerification(saved);
      }
      const receipt = store.completedReceipt(taskID, runID);
      if (receipt?.runID !== runID || !receipt.resume) throw new Error("NOT_FOUND");
      return store.put<ResumeMemory>("workspace_resume", resumeMemoryWithVerification({
          id: runID, taskID, title: title.trim(), savedAt: now(), draft: receipt.resume,
          resumeDate, content: content?.trim(),
          citations: receipt.citations, evidenceSource: receipt.evidenceSource,
        }));
    });
  });

  app.post("/api/workspace-memory/resume/:id/edit", async (request) => {
    const { title, resumeDate, content, highlightEdits, expectedVersion } = input(request, object({
      title: resumeEditor.title,
      resumeDate: resumeEditor.resumeDate,
      expectedVersion: Type.Optional(string(40)),
      content: Type.Optional(resumeEditor.content),
      highlightEdits: Type.Optional(Type.Array(object({
        index: Type.Integer({ minimum: 0, maximum: 3 }),
        text: string(500),
      }), { minItems: 1, maxItems: 4 })),
    }));
    validateIsoDate(resumeDate);
    if (content !== undefined && highlightEdits !== undefined) throw new Error("INVALID_INPUT");
    const runID = param(request);
    return operation(request, "workspace_resume/" + runID, false, () => {
      const saved = store.require<ResumeMemory>("workspace_resume", runID);
      const version = saved.updatedAt ?? saved.savedAt;
      if (expectedVersion !== undefined && expectedVersion !== version) throw new Error("RESUME_EDIT_STALE");
      const previousTime = Date.parse(version);
      const updatedAt = new Date(Math.max(Date.now(), Number.isFinite(previousTime) ? previousTime + 1 : 0)).toISOString();
      return store.put<ResumeMemory>("workspace_resume", {
        ...editResumeMemory(saved, { content, highlightEdits }),
        title: title.trim(), resumeDate, updatedAt,
      });
    });
  });

  app.get("/api/workspace-memory/zhuma", async () => ({
    projects: store.list<Repository>("repository").map((repository) => ({
      repository,
      memory: store.get<ProjectMemory>("workspace_project", repository.id),
    })),
  }));

  app.post("/api/workspace-memory/zhuma/:id", async (request) => {
    const { summary } = input(request, object({ summary: Type.String({ maxLength: 4000 }) }));
    const repository = store.require<Repository>("repository", param(request));
    return operation(request, "workspace_project/" + repository.id, false, () =>
      store.put<ProjectMemory>("workspace_project", {
        id: repository.id,
        summary: summary.trim(),
        updatedAt: now(),
      }),
    );
  });

  app.get("/api/tasks/:id/review-drafts", async (request) => ({
    candidates: store.currentReviewDrafts(param(request)).map(({ id, title, review }) => ({
      id, title, groups: review.breakdown?.groups?.length ?? lastReviewGroupNumber(review.summaryMarkdown ?? ""),
    })),
  }));

  app.get("/api/workspace-memory/review", async () => {
    const saved = store.list<ReviewMemory>("workspace_review");
    const formatEntry = <T extends { review: ReviewMemory["review"] }>(entry: T): T =>
      ({ ...entry, review: withInterviewReviewFormat(entry.review) });
    return {
      saved: saved.map(formatEntry),
      candidates: store.currentReviewDrafts().map(formatEntry),
    };
  });

  app.post("/api/workspace-memory/review/:id/title", async (request) => {
    const { taskID, title } = input(request, object({ taskID: string(64), title: string(160) }));
    const runID = param(request);
    return operation(request, "workspace_review/" + runID, false, () => {
      const updated = { id: runID, title: title.trim() };
      const saved = store.get<ReviewMemory>("workspace_review", runID);
      if (saved) {
        if (saved.taskID !== taskID) throw new Error("NOT_FOUND");
        store.put<ReviewMemory>("workspace_review", { ...saved, title: updated.title });
      } else {
        if (store.get("workspace_review_dismissed", runID) ||
            !store.reviewCandidates(taskID).some(({ id }) => id === runID))
          throw new Error("NOT_FOUND");
        store.put("workspace_review_title", updated);
      }
      return updated;
    });
  });

  app.post("/api/workspace-memory/review/:id/dismiss", async (request) => {
    const { taskID } = input(request, object({ taskID: string(64) }));
    const runID = param(request);
    return operation(request, "workspace_review/" + runID, false, () => {
      if (!store.reviewCandidates(taskID).some(({ id }) => id === runID))
        throw new Error("NOT_FOUND");
      if (store.get<ReviewMemory>("workspace_review", runID))
        throw new Error("REVIEW_CONFLICT");
      finishDraftAction(store, taskID, runID);
      return store.get<{ id: string; dismissedAt: string }>("workspace_review_dismissed", runID) ??
        store.put("workspace_review_dismissed", { id: runID, dismissedAt: now() });
    });
  });

  app.post("/api/workspace-memory/review/:id", async (request) => {
    const { taskID, title, interviewDate, notes } = input(
      request,
      object({
        taskID: string(64),
        title: string(160),
        interviewDate: Type.Optional(Type.String({ pattern: isoDatePattern })),
        notes: Type.Optional(Type.String({ maxLength: 2000 })),
      }),
    );
    if (interviewDate) validateIsoDate(interviewDate);
    const runID = param(request);
    return operation(request, "workspace_review/" + runID, false, () => {
      const existing = store.get<ReviewMemory>("workspace_review", runID);
      if (existing) {
        if (existing.taskID !== taskID) throw new Error("NOT_FOUND");
        return existing;
      }
      const candidate = store.reviewCandidates(taskID).find(({ id }) => id === runID);
      if (!candidate) throw new Error("NOT_FOUND");
      const saved = saveReviewMemory(store, candidate, title.trim(), {
        interviewDate,
        notes: notes?.trim() || undefined,
      });
      finishDraftAction(store, taskID, runID);
      return saved;
    });
  });
}
