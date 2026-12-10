import { Type } from "typebox";
import type { Store } from "../../../infra/db.js";
import { repoPath, type GitWorkspace } from "../../../infra/git.js";
import type { Operation, Task } from "../../../types.js";
import { digest } from "../../../utils.js";
import { object, string, tool } from "../../../tools/tool.js";

export function applyPatch(
  store: Store,
  git: GitWorkspace,
  task: Task & { worktreePath: string },
  runID: string,
  signal: AbortSignal,
  observedFiles: Map<string, string>,
  onApplied: (result: Awaited<ReturnType<GitWorkspace["patch"]>>) => void,
  requestInput: (question: string) => void,
) {
  let patches = 0;
  return tool(
    "apply_patch",
    "精确替换已授权文件中的一处片段。提供刚读取的文件摘要，从 anchorLine（从 1 开始）的行首逐字复制 expectedOld（含缩进和原换行），replacement 仅填写替换片段。",
    object({
      path: string(),
      expectedDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
      anchorLine: Type.Integer({ minimum: 1, maximum: 200_001 }),
      expectedOld: Type.String({ minLength: 1, maxLength: 4000 }),
      replacement: Type.String({ maxLength: 4000 }),
    }),
    async ({ path, expectedDigest, anchorLine, expectedOld, replacement }, _signal, callID) => {
      const normalizedPath = repoPath(path);
      const edit = { anchorLine, expectedOld, replacement };
      const operation: Operation = {
        id: runID + "/" + callID,
        fingerprint: digest({ path: normalizedPath, expectedDigest, ...edit }),
        resource: task.id,
        state: "running",
      };
      const current = store.get<Operation>("operation", operation.id);
      if (
        current?.state === "done" &&
        current.fingerprint === operation.fingerprint
      ) {
        const error = (current.response as { error?: string } | undefined)?.error;
        if (error) throw new Error(error);
        return current.response;
      }
      if (current) throw new Error("OPERATION_UNKNOWN");
      if (observedFiles.get(normalizedPath) !== expectedDigest)
        throw new Error("FILE_READ_REQUIRED");
      if (patches >= 3) throw new Error("REPAIR_BUDGET_EXHAUSTED");
      store.put("operation", operation);
      try {
        const applied = await git.patch(
          task,
          normalizedPath,
          expectedDigest,
          edit,
          signal,
        );
        patches++;
        store.transaction(() => {
          store.put("operation", {
            ...operation,
            state: "done",
            response: applied,
          });
          onApplied(applied);
        });
        observedFiles.delete(normalizedPath);
        return applied;
      } catch (error) {
        const reason = error instanceof Error ? error.message : "";
        if (["PATCH_CONFLICT", "ANCHOR_MISMATCH", "PATCH_NO_CHANGE"].includes(reason)) {
          store.put("operation", {
            ...operation,
            state: "done",
            response: { error: reason },
          });
          if (reason === "PATCH_CONFLICT")
            requestInput("文件在读取后被修改。请重新核对 Worktree 再继续。");
        } else {
          store.put("operation", { ...operation, state: "unknown" });
          requestInput("补丁结果未确认。请检查 Worktree 与操作记录。");
        }
        throw error;
      }
    },
  );
}
