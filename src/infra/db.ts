import { mkdirSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { InterviewReview, Operation, ResumeDraft, ReviewCandidate, Run, Task } from "../types.js";
import { json, now } from "../utils.js";
import { withInterviewReviewFormat } from "../agents/interview-review/format-review.js";
import { reviewDraftKey } from "../agents/interview-review/memory.js";

const operationRetentionMs = 7 * 24 * 60 * 60 * 1000;
const operationPruneBatch = 200;
export const taskEventPageSize = 200;
export type ConversationEntry = { role: "user" | "assistant"; text: string; timestamp: number; sequence?: number };

export class Store {
  readonly db: DatabaseSync;
  private readonly path: string;
  private owner?: { release: () => void };
  private readonly transactionEvents: Set<string>[] = [];
  private readonly eventListeners = new Map<string, Set<() => void>>();
  constructor(path = resolve(".runtime/personal-dot.sqlite")) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.path = path === ":memory:" ? path : realpathSync.native(path);
    this.db.exec("PRAGMA busy_timeout=5000;");
    const versionRow = this.db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
    const version = Number(versionRow?.user_version ?? 0);
    if (version > 1) throw new Error("DATABASE_VERSION_UNSUPPORTED");
    if (version === 0) {
      this.db.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id));
        CREATE TABLE IF NOT EXISTS timeline (seq INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL, data TEXT NOT NULL);
      `);
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS timeline_task_seq ON timeline(task,seq);
      CREATE INDEX IF NOT EXISTS timeline_task_type_seq ON timeline(task, json_extract(data, '$.type'), seq);
      CREATE INDEX IF NOT EXISTS timeline_task_run_seq ON timeline(task, json_extract(data, '$.runID'), seq);
      CREATE INDEX IF NOT EXISTS operation_unknown_resource ON records(json_extract(data, '$.resource'))
        WHERE kind='operation' AND json_extract(data, '$.state')='unknown';
      CREATE INDEX IF NOT EXISTS operation_done_at ON records(json_extract(data, '$.doneAt'))
        WHERE kind='operation' AND json_extract(data, '$.state')='done';
      CREATE INDEX IF NOT EXISTS operation_running ON records(id)
        WHERE kind='operation' AND json_extract(data, '$.state')='running';
      CREATE INDEX IF NOT EXISTS task_group_dot ON records(
        json_extract(data,'$.groupID'), json_extract(data,'$.dotID')
      ) WHERE kind='task' AND json_extract(data,'$.groupID') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS saved_review_by_draft ON records(
        coalesce(json_extract(data,'$.review.draftID'),'task:' || json_extract(data,'$.taskID')),
        json_extract(data,'$.reviewedAt')
      ) WHERE kind='workspace_review';
    `);
    if (version === 0) this.db.exec("PRAGMA user_version=1;");
  }

  completedReceipt(taskID: string, runID: string, includePartial = false): import("../types.js").Receipt | undefined {
    const row = this.db.prepare(`
      SELECT json_extract(data, '$.data.receipt') AS receipt FROM timeline
      WHERE task = ? AND json_extract(data, '$.runID') = ?
        AND json_extract(data, '$.type') = 'run_stopped'
        AND json_type(data, '$.data.receipt') = 'object'
        AND (json_extract(data, '$.data.status') = 'completed'
          OR (? = 1 AND json_extract(data, '$.data.status') = 'awaiting_user'))
      ORDER BY seq DESC LIMIT 1
    `).get(taskID, runID, Number(includePartial));
    return typeof row?.receipt === "string" ? JSON.parse(row.receipt) : undefined;
  }

  latestResumeDraft(taskID: string): ResumeDraft | undefined {
    const row = this.db.prepare(`
      SELECT json_extract(data, '$.data.receipt.resume') AS draft FROM timeline
      WHERE task = ? AND json_extract(data, '$.type') = 'run_stopped'
        AND json_extract(data, '$.data.status') = 'completed'
        AND json_type(data, '$.data.receipt.resume') = 'object'
      ORDER BY seq DESC LIMIT 1
    `).get(taskID);
    return typeof row?.draft === "string" ? JSON.parse(row.draft) as ResumeDraft : undefined;
  }

  transaction<T>(fn: () => T): T {
    const depth = this.transactionEvents.length;
    const savepoint = depth ? `nested_${depth}` : undefined;
    this.db.exec(savepoint ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
    const events = new Set<string>();
    this.transactionEvents.push(events);
    let committed = false;
    try {
      const result = fn();
      if (result && typeof (result as unknown as PromiseLike<unknown>).then === "function")
        throw new Error("ASYNC_TRANSACTION_NOT_SUPPORTED");
      this.db.exec(savepoint ? `RELEASE ${savepoint}` : "COMMIT");
      committed = true;
      return result;
    } catch (error) {
      try {
        if (savepoint) this.db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
        else if (this.db.isTransaction) this.db.exec("ROLLBACK");
      } catch {
        // SQLite may have already rolled back on fatal/auto-abort errors.
      }
      throw error;
    } finally {
      this.transactionEvents.pop();
      if (committed) for (const taskID of events) this.notifyTask(taskID);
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
      if ((((error as { errcode?: number }).errcode ?? 0) & 0xff) === 5) throw new Error("DATABASE_BUSY");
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
    const operation = kind === "operation" ? item as T & Operation : undefined;
    const data = operation?.state === "done" && !operation.doneAt ? { ...item, doneAt: now() } : item;
    this.db
      .prepare(
        "INSERT INTO records VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data",
      )
      .run(kind, item.id, json(data));
    return data as T;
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

  listConversations() {
    const rows = this.db.prepare(`
      SELECT records.data, COALESCE(
        json_extract(latest.data, '$.createdAt'),
        json_extract(records.data, '$.createdAt')
      ) AS lastActiveAt
      FROM records
      LEFT JOIN timeline AS latest ON latest.seq = (
        SELECT seq FROM timeline WHERE task = records.id ORDER BY seq DESC LIMIT 1
      )
      WHERE records.kind = 'task' AND json_type(records.data, '$.collaboration') IS NULL
      ORDER BY lastActiveAt DESC, latest.seq DESC, records.rowid DESC
    `).all();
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
    this.notifyTask(taskID);
  }

  subscribeTask(taskID: string, listener: () => void) {
    const listeners = this.eventListeners.get(taskID) ?? new Set<() => void>();
    listeners.add(listener);
    this.eventListeners.set(taskID, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && this.eventListeners.get(taskID) === listeners) this.eventListeners.delete(taskID);
    };
  }

  private notifyTask(taskID: string) {
    const transaction = this.transactionEvents.at(-1);
    if (transaction) { transaction.add(taskID); return; }
    const listeners = this.eventListeners.get(taskID);
    if (listeners?.size) {
      const snapshot = [...listeners];
      queueMicrotask(() => {
        for (const listener of snapshot) {
          try { listener(); } catch (error) { console.error("TASK_LISTENER_FAILED", error); }
        }
      });
    }
  }

  events(taskID: string, after: number) {
    return this.db
      .prepare(
        "SELECT * FROM timeline WHERE task=? AND seq>? ORDER BY seq LIMIT ?",
      )
      .all(taskID, after, taskEventPageSize)
      .map((row) => {
        const event = JSON.parse(String(row.data));
        const review = event.type === "run_stopped" ? event.data?.receipt?.review : undefined;
        if (review) event.data.receipt.review = withInterviewReviewFormat(review);
        return { sequence: Number(row.seq), ...event };
      });
  }

  recentUserInputs(taskID: string, limit = 3) {
    const rows = this.db.prepare(`
      SELECT json_extract(data, '$.data.answer') AS message
      FROM timeline
      WHERE task = ? AND json_extract(data, '$.type') = 'run_started'
        AND json_type(data, '$.data.answer') = 'text'
      ORDER BY seq DESC LIMIT ?
    `).all(taskID, limit);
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
    const latestEvent = (type: string) => {
      const found = this.db.prepare(`
        SELECT data FROM timeline WHERE task = ? AND json_extract(data, '$.runID') = ?
          AND json_extract(data, '$.type') = ?
        ORDER BY seq DESC LIMIT 1
      `).get(taskID, stopped.runID, type);
      return found ? (JSON.parse(String(found.data)) as {
        data: { reason?: string; phase?: string; detail?: string; tokenAllowance?: number };
      }).data : undefined;
    };
    return { ...stopped.data, budgetStop: latestEvent("budget_stop"), lastRequest: latestEvent("model_requested") };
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

  previousHistoryWindow(taskID: string) {
    const row = this.db.prepare(`
      SELECT json_extract(data, '$.data.limit') AS capacity, json_extract(data, '$.data.excerptThrough') AS boundary
      FROM timeline WHERE task = ? AND json_extract(data, '$.type') = 'history_restored'
        AND json_extract(data, '$.data.scope') = 'session'
      ORDER BY seq DESC LIMIT 1
    `).get(taskID);
    if (typeof row?.capacity === "number" && typeof row.boundary === "number")
      return { limit: row.capacity, excerptThrough: row.boundary };
  }

  // SQLite merges two ordered timeline_task_type_seq scans. Stop the cursor as
  // soon as the consumer has enough context, without loading full receipts.
  *conversationHistoryNewestFirst(taskID: string, runID: string): Generator<ConversationEntry> {
    const rows = this.db.prepare(`
      SELECT seq, 'user' AS role, json_extract(data, '$.createdAt') AS createdAt,
             json_extract(data, '$.data.answer') AS text
      FROM timeline WHERE task = ? AND json_extract(data, '$.type') = 'run_started'
        AND json_extract(data, '$.runID') != ? AND NOT coalesce(json_extract(data, '$.data.revalidate'), 0)
      UNION ALL
      SELECT seq, 'assistant' AS role, json_extract(data, '$.createdAt') AS createdAt,
             json_extract(data, '$.data.receipt.conclusion') AS text
      FROM timeline WHERE task = ? AND json_extract(data, '$.type') = 'run_stopped'
        AND json_extract(data, '$.runID') != ? AND NOT coalesce(json_extract(data, '$.data.revalidate'), 0)
        AND json_extract(data, '$.data.status') = 'completed'
      ORDER BY seq DESC
    `).iterate(taskID, runID, taskID, runID);
    let hasHistory = false;
    for (const { role, text, createdAt, seq } of rows) {
      hasHistory = true;
      if (typeof text === "string" && text.trim())
        yield { role: role === "user" ? "user" : "assistant", text, timestamp: Date.parse(String(createdAt)), sequence: Number(seq) };
    }
    // Initial runs carry the question on the task. Older stores may only
    // contain a completion, and a brand new run has no prior question.
    if (hasHistory) {
      const task = this.task(taskID);
      yield { role: "user", text: task.prompt, timestamp: Date.parse(task.createdAt) };
    }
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
        ${taskID === undefined ? "" : "AND timeline.task = ?"}
      ORDER BY timeline.seq DESC
    `).all(...(taskID === undefined ? [] : [taskID]));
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
    const candidates = this.reviewCandidates(taskID);
    if (!candidates.length) return [];
    // Probe the shared draft key even for a continuation saved from another task.
    // Only read existence flags, never deserialize the saved interview bodies.
    const excluded = this.db.prepare(`
      SELECT 1 FROM records WHERE kind IN ('workspace_review','workspace_review_dismissed') AND id=?
      UNION ALL
      SELECT 1 FROM records WHERE kind='workspace_review'
        AND coalesce(json_extract(data,'$.review.draftID'),'task:' || json_extract(data,'$.taskID'))=?
        AND json_extract(data,'$.reviewedAt')>?
      LIMIT 1
    `);
    const seenDrafts = new Set<string>();
    return candidates.filter((candidate) => {
      const key = reviewDraftKey(candidate);
      if (seenDrafts.has(key)) return false;
      seenDrafts.add(key);
      return !excluded.get(candidate.id, key, candidate.reviewedAt);
    });
  }

  recentReviewReplies(taskID: string, limit = 2) {
    const rows = this.db.prepare(
      "SELECT data FROM timeline WHERE task = ? AND json_extract(data, '$.type') = 'run_stopped' " +
      "AND json_extract(data, '$.data.status') = 'completed' AND json_type(data, '$.data.receipt') = 'object' ORDER BY seq DESC LIMIT ?",
    ).all(taskID, limit);
    return rows.map(({ data }) => {
      const event = JSON.parse(String(data)) as { runID: string; createdAt: string; data: { receipt: import("../types.js").Receipt } };
      return { id: event.runID, reviewedAt: event.createdAt, conclusion: event.data.receipt.conclusion,
        savedReviewID: event.data.receipt.savedReviewID, structured: !!event.data.receipt.review,
        lookup: !!event.data.receipt.reviewMemoryReferences?.length };
    });
  }

  recover() {
    if (!this.owner) throw new Error("DATABASE_OWNER_REQUIRED");
    this.transaction(() => {
      const activeTasks = this.db.prepare(
        "SELECT data FROM records WHERE kind='task' AND json_extract(data, '$.status') IN ('planning','executing','verifying')",
      ).all();
      for (const { data } of activeTasks) {
        const task = JSON.parse(String(data)) as Task;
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
      const running = this.db.prepare("SELECT data FROM records WHERE kind='operation' AND json_extract(data, '$.state')='running'").all();
      for (const { data } of running) {
        const operation = JSON.parse(String(data)) as Operation;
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

  hasUnknownOperation(resource: string) {
    return !!this.db.prepare(`SELECT 1 FROM records WHERE kind='operation'
      AND json_extract(data, '$.state')='unknown' AND json_extract(data, '$.resource')=? LIMIT 1`).get(resource);
  }

  unknownOperations(resource?: string): Operation[] {
    const query = "SELECT data FROM records WHERE kind='operation' AND json_extract(data, '$.state')='unknown'";
    const rows = resource === undefined ? this.db.prepare(query + " ORDER BY rowid DESC").all()
      : this.db.prepare(query + " AND json_extract(data, '$.resource')=? ORDER BY rowid DESC").all(resource);
    return rows.map(({ data }) => JSON.parse(String(data)) as Operation);
  }

  pruneOperations(time = Date.now()) {
    const cutoff = new Date(time - operationRetentionMs).toISOString();
    return this.transaction(() => {
      // Historical receipts without a completion date get the full retry window from the first upgrade.
      const epoch = this.get<{ id: string; at: string }>("metadata", "operation_retention") ??
        this.put("metadata", { id: "operation_retention", at: new Date(time).toISOString() });
      const completed = "SELECT rowid FROM records WHERE kind='operation' AND json_extract(data, '$.state')='done'";
      const removedLegacy = epoch.at <= cutoff ? Number(this.db.prepare(`DELETE FROM records WHERE rowid IN (
        ${completed} AND json_extract(data, '$.doneAt') IS NULL LIMIT ?
      )`).run(operationPruneBatch).changes) : 0;
      if (removedLegacy === operationPruneBatch) return removedLegacy;
      return removedLegacy + Number(this.db.prepare(`DELETE FROM records WHERE rowid IN (
        ${completed} AND json_extract(data, '$.doneAt') <= ?
        ORDER BY json_extract(data, '$.doneAt') LIMIT ?
      )`).run(cutoff, operationPruneBatch - removedLegacy).changes);
    });
  }

  pruneGroupTurns(time = Date.now()) {
    const cutoff = new Date(time - operationRetentionMs).toISOString();
    return Number(this.db.prepare(`
      DELETE FROM records WHERE rowid IN (
        SELECT rowid FROM records WHERE kind='group_turn'
          AND json_type(data, '$.createdAt') = 'text'
          AND json_extract(data, '$.createdAt') <= ?
        LIMIT ?
      )
    `).run(cutoff, operationPruneBatch).changes);
  }

  removeOperation(id: string) {
    this.db.prepare("DELETE FROM records WHERE kind='operation' AND id=?").run(id);
  }

  pruneRunDeltas(taskID: string, runID: string) {
    return Number(this.db.prepare(
      "DELETE FROM timeline WHERE task = ? AND json_extract(data, '$.runID') = ? AND json_extract(data, '$.type') = 'text_delta'",
    ).run(taskID, runID).changes);
  }

  pruneCompletedDeltas(limit = 2000) {
    return Number(this.db.prepare(`
      DELETE FROM timeline WHERE seq IN (
        SELECT delta.seq FROM timeline AS delta
        WHERE json_extract(delta.data, '$.type') = 'text_delta'
          AND json_type(delta.data, '$.runID') = 'text'
          AND EXISTS (
            SELECT 1 FROM timeline AS stopped
            WHERE stopped.task = delta.task
              AND json_extract(stopped.data, '$.runID') = json_extract(delta.data, '$.runID')
              AND json_extract(stopped.data, '$.type') = 'run_stopped'
          )
        LIMIT ?
      )
    `).run(limit).changes);
  }

  close() {
    try {
      this.db.close();
    } finally {
      this.owner?.release();
    }
  }
}
