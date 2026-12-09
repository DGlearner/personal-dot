import type { FastifyInstance } from "fastify";
import { Type } from "typebox";
import type { Store } from "../infra/db.js";
import type { ProjectMemory, Repository, ResumeMemory, ReviewMemory } from "../types.js";
import { saveReviewMemory } from "../agents/interview-review/memory.js";
import { withInterviewReviewFormat } from "../agents/interview-review/format-review.js";
import { editResumeMemory, resumeMemoryWithVerification } from "../agents/resume/memory.js";
import { now } from "../utils.js";
import type { OperationHandler } from "./operation.js";
import { input, object, param, string } from "./request.js";

const resumeEditor = {
  title: string(160),
  resumeDate: Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
  content: string(16000),
};

function validateResumeDate(value: string) {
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
    if (resumeDate) validateResumeDate(resumeDate);
    const runID = param(request);
    return operation(request, "workspace_resume/" + runID, false, () => {
      const task = store.task(taskID);
      const receipt = task.mode === "resume" ? store.completedReceipt(taskID, runID) : undefined;
      if (!receipt?.resume) throw new Error("NOT_FOUND");
      const saved = store.get<ResumeMemory>("workspace_resume", runID);
      if (saved) return resumeMemoryWithVerification(saved);
      return store.put<ResumeMemory>("workspace_resume", resumeMemoryWithVerification({
          id: runID, taskID, title: title.trim(), savedAt: now(), draft: receipt.resume,
          resumeDate, content: content?.trim(),
          citations: receipt.citations, evidenceSource: receipt.evidenceSource,
        }));
    });
  });

  app.post("/api/workspace-memory/resume/:id/edit", async (request) => {
    const { title, resumeDate, content, highlightEdits } = input(request, object({
      title: resumeEditor.title,
      resumeDate: resumeEditor.resumeDate,
      content: Type.Optional(resumeEditor.content),
      highlightEdits: Type.Optional(Type.Array(object({
        index: Type.Integer({ minimum: 0, maximum: 3 }),
        text: string(500),
      }), { minItems: 1, maxItems: 4 })),
    }));
    validateResumeDate(resumeDate);
    if (content !== undefined && highlightEdits !== undefined) throw new Error("INVALID_INPUT");
    const runID = param(request);
    return operation(request, "workspace_resume/" + runID, false, () => {
      const saved = store.require<ResumeMemory>("workspace_resume", runID);
      return store.put<ResumeMemory>("workspace_resume", {
        ...editResumeMemory(saved, { content, highlightEdits }),
        title: title.trim(), resumeDate, updatedAt: now(),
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
        interviewDate: Type.Optional(Type.String({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" })),
        notes: Type.Optional(Type.String({ maxLength: 2000 })),
      }),
    );
    if (interviewDate) {
      const date = new Date(interviewDate + "T00:00:00Z");
      if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== interviewDate)
        throw new Error("INVALID_INPUT");
    }
    const runID = param(request);
    return operation(request, "workspace_review/" + runID, false, () => {
      const existing = store.get<ReviewMemory>("workspace_review", runID);
      if (existing) {
        if (existing.taskID !== taskID) throw new Error("NOT_FOUND");
        return existing;
      }
      const candidate = store.reviewCandidates(taskID).find(({ id }) => id === runID);
      if (!candidate) throw new Error("NOT_FOUND");
      return saveReviewMemory(store, candidate, title.trim(), {
        interviewDate,
        notes: notes?.trim() || undefined,
      });
    });
  });
}
