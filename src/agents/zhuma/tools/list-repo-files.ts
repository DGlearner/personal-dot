import { Type } from "typebox";
import { repoReadPath, type GitWorkspace } from "../../../infra/git.js";
import type { Repository } from "../../../types.js";
import { object, string, tool } from "../../../tools/tool.js";

export function listRepoFiles(git: GitWorkspace, repository: Repository, sha: string, readScope = ".") {
  return tool(
    "list_repo_files",
    "列出固定提交的文件。列整个仓库时省略 prefix，或使用 .；也可指定相对目录。",
    object({
      prefix: Type.Optional(string()),
      offset: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 50_000 }),
      ),
    }),
    async ({ prefix, offset = 0 }) => {
      const scope = repoSearchScope(prefix, readScope);
      const files = (
        await git.listFiles(repository.path, sha)
      ).filter((name) => scope === "." || name === scope || name.startsWith(scope + "/"));
      return {
        files: files.slice(offset, offset + 150),
        total: files.length,
        nextOffset: offset + 150 < files.length ? offset + 150 : null,
      };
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
