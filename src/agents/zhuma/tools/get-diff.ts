import type { GitWorkspace } from "../../../infra/git.js";
import type { Task } from "../../../types.js";
import { object, tool } from "../../../tools/tool.js";

export function getDiff(git: GitWorkspace, task: Task & { worktreePath: string }) {
  return tool(
    "get_diff",
    "查看当前 Worktree 的差异。",
    object({}),
    async () => ({
      diff: (await git.diff(task)).slice(0, 20_000),
    }),
  );
}
