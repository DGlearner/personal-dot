import { Type } from "typebox";
import type { GitWorkspace } from "../../../infra/git.js";
import type { Repository } from "../../../types.js";
import { object, string, tool } from "../../../tools/tool.js";
import { repoSearchScope } from "./list-repo-files.js";

export function searchRepo(git: GitWorkspace, repository: Repository, sha: string, signal: AbortSignal, readScope = ".") {
  return tool(
    "search_repo",
    "在固定提交中搜索文本。搜索整个仓库时省略 path，或使用 .；也可指定相对路径。",
    object({ query: string(150), path: Type.Optional(string()) }),
    async ({ query, path }) =>
      git.search(repository, sha, query, repoSearchScope(path, readScope), 20, signal),
  );
}
