import type { Store } from "../infra/db.js";
import type { Run, Task } from "../types.js";
import { now } from "../utils.js";

export type CheckpointSpec<T extends object> = {
  kind: `${string}_checkpoint`;
  version: number;
  dotID: Task["dotID"];
  // Only for data written before checkpoints carried a Dot identity.
  acceptLegacy?: boolean;
  retainOnFinish?: boolean;
  valid: (data: T) => boolean;
};

export type CheckpointRecord<T> = T & {
  id: string;
  runID: string;
  version: number;
  dotID?: Task["dotID"];
  customDotID?: string;
  savedAt?: string;
};

export type Checkpoint<T> = {
  interrupted: boolean;
  load(): T | undefined;
  save(data: T): void;
};

// task is the pre-start snapshot. The stored task already belongs to the new run.
export class RunCheckpoints {
  private readonly transient = new Set<string>();
  constructor(private readonly store: Store, private readonly task: Task,
    private readonly run: Run, private readonly signal: AbortSignal) {}

  open<T extends object>(spec: CheckpointSpec<T>): Checkpoint<T> {
    const { store, task, run, signal } = this;
    const enabled = !task.groupID && !task.collaboration && task.dotID === spec.dotID &&
      task.id === run.taskID && task.mode !== "edit";
    const previous = enabled && task.status === "awaiting_user" && task.runID
      ? store.get<Run>("run", task.runID) : undefined;
    const interrupted = !!previous && previous.id === task.runID && previous.taskID === task.id &&
      previous.status === "failed" && previous.reason === "RUN_INTERRUPTED";
    const assertOwner = () => {
      signal.throwIfAborted();
      const current = store.task(task.id);
      if (!enabled || current.runID !== run.id || current.dotID !== task.dotID ||
          current.customDotID !== task.customDotID || current.groupID || current.collaboration ||
          !["planning", "executing", "verifying"].includes(current.status))
        throw new Error("CHECKPOINT_STALE");
    };
    if (enabled && !spec.retainOnFinish) this.transient.add(spec.kind);
    return {
      interrupted,
      load() {
        if (!interrupted) return;
        assertOwner();
        const entry = store.get<CheckpointRecord<T>>(spec.kind, task.id);
        if (!entry || entry.id !== task.id || entry.runID !== task.runID || entry.version !== spec.version ||
            entry.customDotID !== task.customDotID ||
            (entry.dotID !== task.dotID && !(spec.acceptLegacy && entry.dotID === undefined))) return;
        return spec.valid(entry) ? entry : undefined;
      },
      save(data) {
        if (!enabled) return;
        assertOwner();
        store.put(spec.kind, { ...data, id: task.id, runID: run.id, version: spec.version,
          dotID: task.dotID, customDotID: task.customDotID, savedAt: now() });
      },
    };
  }

  // Called in the same transaction as the receipt. An abrupt process exit
  // skips this step, keeping the last durable checkpoint available.
  finish() {
    for (const kind of this.transient) {
      this.store.db.prepare("DELETE FROM records WHERE kind=? AND id=? AND json_extract(data, '$.runID') IN (?,?)")
        .run(kind, this.task.id, this.run.id, this.task.runID ?? null);
    }
  }
}
