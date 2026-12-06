import { Type } from "typebox";
import type { GitWorkspace } from "../../../infra/git.js";
import type { Citation, Repository } from "../../../types.js";
import { id } from "../../../utils.js";
import { object, string, tool } from "../../../tools/tool.js";
import { repoSearchScope } from "./list-repo-files.js";

export function readRepoLines(
  git: GitWorkspace,
  repository: Repository,
  sha: string,
  signal: AbortSignal,
  observed: Map<string, Citation>,
  readScope = ".",
) {
  return tool(
    "read_repo_lines",
    "读取固定提交的 1 至 100 行并取得证据编号。",
    object({
      path: string(),
      startLine: Type.Integer({ minimum: 1 }),
      endLine: Type.Integer({ minimum: 1 }),
    }),
    async ({ path, startLine, endLine }) => {
      const read = await git.readLines(
        repository,
        sha,
        repoSearchScope(path, readScope),
        startLine,
        endLine,
        signal,
      );
      const { text, ...location } = read;
      const kind = /(?:^|\/)(?:tests?|__tests__|specs?)(?:\/|$)|(?:\.|_)test\.|(?:^|\/)test_/i.test(location.path)
        ? "test" : /(?:^|\/)docs\/|\.(?:md|rst|adoc)$/i.test(location.path)
          ? "documentation" : "implementation";
      const citation: Citation = { ...location, evidenceID: id(), kind };
      observed.set(citation.evidenceID, citation);
      return { ...citation, text };
    },
  );
}
