import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Task, Run, Operation } from "./types.js";
import { json, now } from "./utils.js";

export class Store {
  readonly db: DatabaseSync;
  constructor(path = resolve(".runtime/personal-dot.sqlite")) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS timeline (seq INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS timeline_task_seq ON timeline(task,seq);
      PRAGMA user_version=1;
    `);
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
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

  list<T>(kind: string): T[] {
    return this.db
      .prepare("SELECT data FROM records WHERE kind=? ORDER BY rowid DESC")
      .all(kind)
      .map((row) => JSON.parse(String(row.data)) as T);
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
      .map((row) => ({
        sequence: Number(row.seq),
        ...JSON.parse(String(row.data)),
      }));
  }

  recover() {
    this.transaction(() => {
      for (const operation of this.list<Operation>("operation")) {
        if (operation.state === "running")
          this.put("operation", { ...operation, state: "unknown" });
      }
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
    });
  }

  close() {
    this.db.close();
  }
}
