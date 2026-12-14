import { Type } from "typebox";
import { repoReadPath, type GitWorkspace } from "../../../infra/git.js";
import type { Repository } from "../../../types.js";
import { object, string, tool } from "../../../tools/tool.js";

export function listRepoFiles(git: GitWorkspace, repository: Repository, sha: string, readScope = ".") {
  // Each tool instance belongs to one Run and one immutable Git tree.
  let tree: string[] | undefined;
  return tool(
    "list_repo_files",
    "分页列出固定提交的文件。优先用 prefix 缩小目录范围，省略或用 . 列全仓。需更多时保持 prefix，传 nextOffset 作为 offset。",
    object({
      prefix: Type.Optional(string()),
      offset: Type.Optional(
        Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
      ),
    }),
    async ({ prefix, offset = 0 }) => {
      const scope = repoSearchScope(prefix, readScope);
      tree ??= await git.listFiles(repository.path, sha);
      const entries = scope === "." ? tree : tree.filter(name => name === scope || name.startsWith(scope + "/"));
      const files: string[] = [];
      // Leave space for metadata within the first 2400-character compaction threshold.
      let remaining = 2300;
      for (const name of entries.slice(offset, offset + 150)) {
        remaining -= JSON.stringify(name).length + 1;
        if (remaining < 0 && files.length) break;
        files.push(name);
      }
      const next = offset + files.length;
      return { files, total: entries.length, nextOffset: next < entries.length ? next : null };
    },
  );
}

export function repoSearchScope(requested: string | undefined, allowed: string) {
  const normalizedAllowed = repoReadPath(allowed, true);
  const path = requested === undefined ? "." : repoReadPath(requested, true);
  if (path === ".") return normalizedAllowed;
  if (normalizedAllowed !== "." && path !== normalizedAllowed && !path.startsWith(normalizedAllowed + "/"))
    throw new Error("PATH_FORBIDDEN");
  return path;
}

export function repoFileScope(requested: string, allowed: string) {
  const normalizedAllowed = repoReadPath(allowed, true);
  const path = repoReadPath(requested, false);
  if (normalizedAllowed !== "." && path !== normalizedAllowed && !path.startsWith(normalizedAllowed + "/"))
    throw new Error("PATH_FORBIDDEN");
  return path;
}
