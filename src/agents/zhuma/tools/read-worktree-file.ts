import type { GitWorkspace } from "../../../infra/git.js";
import type { Task } from "../../../types.js";
import { object, string, tool } from "../../../tools/tool.js";

export function readWorktreeFile(
  git: GitWorkspace,
  task: Task,
  observedFiles: Map<string, string>,
) {
  return tool(
    "read_worktree_file",
    "读取允许修改文件的当前内容与摘要。",
    object({ path: string() }),
    async ({ path }) => {
      const file = await git.readEditable(task, path);
      if (file.content.length > 48_000) throw new Error("READ_LIMIT");
      observedFiles.set(file.path, file.fileDigest);
      return {
        path: file.path,
        content: file.content,
        fileDigest: file.fileDigest,
      };
    },
  );
}
