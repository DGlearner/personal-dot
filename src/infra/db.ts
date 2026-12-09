import { mkdirSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { InterviewReview, Operation, ReviewCandidate, Run, Task } from "../types.js";
import { json, now } from "../utils.js";
import { withInterviewReviewFormat } from "../agents/interview-review/format-review.js";
import { reviewDraftKey } from "../agents/interview-review/memory.js";

export class Store {
  completedReceipt(taskID: string, runID: string, includePartial = false): import("../types.js").Receipt | undefined {
    const row = this.db.prepare(`
      SELECT json_extract(data, '$.data.receipt') AS receipt FROM timeline
      WHERE task = ? AND json_extract(data, '$.runID') = ?
        AND json_extract(data, '$.type') = 'run_stopped'
        AND (json_extract(data, '$.data.status') = 'completed'
          OR (? = 1 AND json_extract(data, '$.data.status') = 'awaiting_user'))
      ORDER BY seq DESC LIMIT 1
    `).get(taskID, runID, Number(includePartial));
    return typeof row?.receipt === "string" ? JSON.parse(row.receipt) : undefined;
  }
  readonly db: DatabaseSync;
  private readonly path: string;
  private owner?: { release: () => void };
  private transactionDepth = 0;
  constructor(path = resolve(".runtime/personal-dot.sqlite")) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.path = path === ":memory:" ? path : realpathSync.native(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS timeline (seq INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS timeline_task_seq ON timeline(task,seq);
      PRAGMA user_version=1;
    `);
  }

  transaction<T>(fn: () => T): T {
    const savepoint = this.transactionDepth ? `nested_${this.transactionDepth}` : undefined;
    this.db.exec(savepoint ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
    this.transactionDepth++;
    try {
      const result = fn();
      this.db.exec(savepoint ? `RELEASE ${savepoint}` : "COMMIT");
      return result;
    } catch (error) {
      this.db.exec(savepoint ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : "ROLLBACK");
      throw error;
    } finally {
      this.transactionDepth--;
    }
  }

  acquireRuntime() {
    if (this.owner) throw new Error("DATABASE_BUSY");
    // Keep the ownership transaction in a separate file so application writes can commit normally.
    const lock = this.path === ":memory:" ? undefined : new DatabaseSync(this.path + ".owner.sqlite");
    try {
      lock?.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
    } catch (error) {
      lock?.close();
      if ((error as { errcode?: number }).errcode === 5) throw new Error("DATABASE_BUSY");
      throw error;
    }
    const owner = { release: () => {
      if (this.owner !== owner) return;
      lock?.close();
      this.owner = undefined;
    } };
    this.owner = owner;
    return owner.release;
  }

  put<T extends { id: string }>(kind: string, item: T): T {
    this.db
      .prepare(
        "INSERT INTO records VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data",
      )
      .run(kind, item.id, json(item));
    return item;
  }

  get<T>(kind: string, id: string): T | undefined {
    const row = this.db
      .prepare("SELECT data FROM records WHERE kind=? AND id=?")
      .get(kind, id);
    return row && (JSON.parse(String(row.data)) as T);
  }

  require<T>(kind: string, id: string): T {
    const item = this.get<T>(kind, id);
    if (!item) throw new Error("NOT_FOUND");
    return item;
  }

  list<T>(kind: string, { includeArchived = false } = {}): T[] {
    return this.db
      .prepare(`SELECT data FROM records WHERE kind=?
        AND (kind != 'repository' OR ? = 1 OR json_extract(data, '$.archivedAt') IS NULL)
        ORDER BY rowid DESC`)
      .all(kind, Number(includeArchived))
      .map((row) => JSON.parse(String(row.data)) as T);
  }

  listConversations(query = "") {
    const search = query.trim();
    const rows = this.db.prepare(`
      SELECT records.data, COALESCE(
        json_extract(latest.data, '$.createdAt'),
        json_extract(records.data, '$.createdAt')
      ) AS lastActiveAt
      FROM records
      LEFT JOIN timeline AS latest ON latest.seq = (
        SELECT seq FROM timeline WHERE task = records.id ORDER BY seq DESC LIMIT 1
      )
      WHERE records.kind = 'task' AND json_type(records.data, '$.collaboration') IS NULL AND (
        ? = '' OR instr(lower(json_extract(records.data, '$.prompt')), lower(?)) > 0
        OR instr(lower(json_extract(records.data, '$.title')), lower(?)) > 0
        OR EXISTS (
          SELECT 1 FROM timeline AS message
          WHERE message.task = records.id AND instr(lower(CASE json_extract(message.data, '$.type')
            WHEN 'run_started' THEN json_extract(message.data, '$.data.answer')
            WHEN 'assistant' THEN json_extract(message.data, '$.data.text')
            WHEN 'run_stopped' THEN json_extract(message.data, '$.data.receipt.conclusion')
          END), lower(?)) > 0
        )
      )
      ORDER BY lastActiveAt DESC, latest.seq DESC, records.rowid DESC
      LIMIT ?
    `).all(search, search, search, search, search ? 30 : -1);
    return rows.map((row) => ({
      ...(JSON.parse(String(row.data)) as Task),
      lastActiveAt: typeof row.lastActiveAt === "string" ? row.lastActiveAt : undefined,
    }));
  }

  task(id: string) {
    return this.require<Task>("task", id);
  }
  saveTask(task: Task) {
    return this.put("task", task);
  }

  event(taskID: string, runID: string | null, type: string, data: unknown) {
    this.db
      .prepare("INSERT INTO timeline(task,data) VALUES(?,?)")
      .run(taskID, json({ taskID, runID, type, data, createdAt: now() }));
  }

  events(taskID: string, after: number) {
    return this.db
      .prepare(
        "SELECT * FROM timeline WHERE task=? AND seq>? ORDER BY seq LIMIT 200",
      )
      .all(taskID, after)
      .map((row) => {
        const event = JSON.parse(String(row.data));
        const review = event.type === "run_stopped" ? event.data?.receipt?.review : undefined;
        if (review) event.data.receipt.review = withInterviewReviewFormat(review);
        return { sequence: Number(row.seq), ...event };
      });
  }

  recentUserInputs(taskID: string) {
    const rows = this.db.prepare(`
      SELECT json_extract(data, '$.data.answer') AS message
      FROM timeline
      WHERE task = ? AND json_extract(data, '$.type') = 'run_started'
        AND json_type(data, '$.data.answer') = 'text'
      ORDER BY seq DESC LIMIT 3
    `).all(taskID);
    return rows.reverse().map((row) => String(row.message));
  }

  lastRunStop(taskID: string) {
    const row = this.db.prepare(`
      SELECT data FROM timeline WHERE task = ? AND json_extract(data, '$.type') = 'run_stopped'
      ORDER BY seq DESC LIMIT 1
    `).get(taskID);
    if (!row) return;
    const stopped = JSON.parse(String(row.data)) as { runID: string; data: {
      reason?: string; status: Run["status"]; usage?: Run["usage"];
      receipt: NonNullable<Task["receipt"]>; budget?: { tokens: number };
    } };
    const recent = this.db.prepare(`
      SELECT data FROM timeline WHERE task = ? AND json_extract(data, '$.runID') = ?
        AND json_extract(data, '$.type') IN ('budget_stop', 'model_requested')
      ORDER BY seq DESC LIMIT 2
    `).all(taskID, stopped.runID).map(({ data }) => JSON.parse(String(data)) as {
      type: string; data: { reason?: string; phase?: string; detail?: string; tokenAllowance?: number };
    });
    return { ...stopped.data, budgetStop: recent.find(({ type }) => type === "budget_stop")?.data,
      lastRequest: recent.find(({ type }) => type === "model_requested")?.data };
  }

  recentSourceRuns(taskID: string) {
    const rows = this.db.prepare(`
      SELECT json_extract(started.data, '$.data.answer') AS answer,
             json_extract(stopped.data, '$.data.receipt') AS receipt
      FROM timeline AS stopped
      JOIN timeline AS started ON started.task = stopped.task
        AND json_extract(started.data, '$.runID') = json_extract(stopped.data, '$.runID')
        AND json_extract(started.data, '$.type') = 'run_started'
      WHERE stopped.task = ? AND json_extract(stopped.data, '$.type') = 'run_stopped'
        AND json_extract(stopped.data, '$.data.status') = 'completed'
        AND json_extract(started.data, '$.data.sourceOnly') IS NULL
        AND (json_type(stopped.data, '$.data.receipt.repositorySource') = 'object'
          OR json_type(stopped.data, '$.data.receipt.overviewSource') = 'object')
      ORDER BY stopped.seq DESC LIMIT 24
    `).all(taskID);
    return rows.map(({ answer, receipt }) => ({
      answer: typeof answer === "string" ? answer : undefined,
      receipt: JSON.parse(String(receipt)) as import("../types.js").Receipt,
    }));
  }

  conversationHistory(taskID: string, runID: string) {
    const rows = this.db.prepare(
      "SELECT data FROM timeline WHERE task = ? AND json_extract(data, '$.runID') != ? " +
      "AND json_extract(data, '$.type') IN ('run_started','run_stopped') ORDER BY seq DESC LIMIT 24",
    ).all(taskID, runID);
    if (!rows.length) return [];
    const task = this.task(taskID);
    const history: { role: "user" | "assistant"; text: string; timestamp: number }[] = [];
    if (rows.length < 24)
      history.push({ role: "user", text: task.prompt, timestamp: Date.parse(task.createdAt) });
    for (const row of rows.reverse()) {
      const { type, data, createdAt } = JSON.parse(String(row.data));
      if (data.revalidate) continue;
      const text = type === "run_started" ? data.answer
        : data.status === "completed" ? data.receipt?.conclusion : undefined;
      if (typeof text === "string" && text.trim()) {
        history.push({
          role: type === "run_started" ? "user" : "assistant",
          text,
          timestamp: Date.parse(createdAt),
        });
      }
    }
    return history;
  }

  reviewCandidates(taskID?: string): ReviewCandidate[] {
    const rows = this.db.prepare(`
      SELECT timeline.data, json_extract(records.data, '$.prompt') AS prompt,
        json_extract(titles.data, '$.title') AS custom_title
      FROM timeline
      JOIN records ON records.kind = 'task' AND records.id = timeline.task
      LEFT JOIN records AS titles ON titles.kind = 'workspace_review_title'
        AND titles.id = json_extract(timeline.data, '$.runID')
      WHERE json_extract(records.data, '$.dotID') = 'review'
        AND json_extract(timeline.data, '$.type') = 'run_stopped'
        AND json_extract(timeline.data, '$.data.status') = 'completed'
        AND json_type(timeline.data, '$.data.receipt.review') = 'object'
        AND (? IS NULL OR timeline.task = ?)
      ORDER BY timeline.seq DESC
    `).all(taskID ?? null, taskID ?? null);
    return rows.map((row) => {
      const event = JSON.parse(String(row.data)) as {
        taskID: string;
        runID: string;
        createdAt: string;
        data: { receipt: { review: InterviewReview } };
      };
      const review = event.data.receipt.review;
      // Prefer the question from this run, including when a session has several interviews.
      const question = review.segments?.find(({ kind }) => kind === "question");
      const title = (typeof row.custom_title === "string" ? row.custom_title : "") ||
        review.summaryTitle || ((review.breakdown ? question?.analysis : question?.quote) ||
        (review.breakdown ? question?.quote : undefined) ||
        review.quote || String(row.prompt)).trim().split(/\r?\n/, 1)[0].slice(0, 100);
      return { id: event.runID, taskID: event.taskID, title, review, reviewedAt: event.createdAt };
    });
  }

  currentReviewDrafts(taskID?: string): ReviewCandidate[] {
    const savedAtByDraft = new Map<string, string>();
    const savedIDs = new Set<string>();
    for (const saved of this.list<import("../types.js").ReviewMemory>("workspace_review")) {
      savedIDs.add(saved.id);
      const key = reviewDraftKey(saved);
      if (saved.reviewedAt > (savedAtByDraft.get(key) ?? ""))
        savedAtByDraft.set(key, saved.reviewedAt);
    }
    const seenDrafts = new Set<string>();
    return this.reviewCandidates(taskID).filter((candidate) => {
      const key = reviewDraftKey(candidate);
      if (seenDrafts.has(key)) return false;
      seenDrafts.add(key);
      return !savedIDs.has(candidate.id) &&
        !this.get("workspace_review_dismissed", candidate.id) &&
        candidate.reviewedAt >= (savedAtByDraft.get(key) ?? "");
    });
  }

  recentReviewReplies(taskID: string, limit = 2) {
    const rows = this.db.prepare(
      "SELECT data FROM timeline WHERE task = ? AND json_extract(data, '$.type') = 'run_stopped' " +
      "AND json_extract(data, '$.data.status') = 'completed' ORDER BY seq DESC LIMIT ?",
    ).all(taskID, limit);
    return rows.map(({ data }) => {
      const event = JSON.parse(String(data)) as { runID: string; createdAt: string; data: { receipt: import("../types.js").Receipt } };
      return { id: event.runID, reviewedAt: event.createdAt, conclusion: event.data.receipt.conclusion,
        savedReviewID: event.data.receipt.savedReviewID };
    });
  }

  recover() {
    if (!this.owner) throw new Error("DATABASE_OWNER_REQUIRED");
    this.transaction(() => {
      for (const task of this.list<Task>("task")) {
        if (!["planning", "executing", "verifying"].includes(task.status))
          continue;
        this.saveTask({ ...task, status: "awaiting_user" });
        const run = task.runID && this.get<Run>("run", task.runID);
        if (run)
          this.put("run", {
            ...run,
            status: "failed",
            reason: "RUN_INTERRUPTED",
          });
        this.event(task.id, task.runID ?? null, "run_stopped", {
          status: "awaiting_user",
          reason: "RUN_INTERRUPTED",
        });
      }
      for (const operation of this.list<Operation>("operation")) {
        if (operation.state !== "running") continue;
        const task = operation.cancelRunID && operation.resource ? this.get<Task>("task", operation.resource) : undefined;
        if (task && task.runID === operation.cancelRunID) {
          this.put<Operation>("operation", { ...operation, state: "done", response: task });
        } else {
          const state = operation.recovery === "retryable" && !operation.cancelRunID ? "retryable" : "unknown";
          this.put<Operation>("operation", { ...operation, state });
        }
      }
    });
  }

  removeOperation(id: string) {
    this.db.prepare("DELETE FROM records WHERE kind='operation' AND id=?").run(id);
  }

  close() {
    this.db.close();
    this.owner?.release();
  }
}
