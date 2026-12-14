import { Type } from "typebox";
import type { GitWorkspace } from "../../../infra/git.js";
import type { Citation, Repository } from "../../../types.js";
import { id } from "../../../utils.js";
import { object, string, tool } from "../../../tools/tool.js";
import { repoFileScope } from "./list-repo-files.js";

// Keep source out of serialized citations, receipts and checkpoints.
export const citationText = new WeakMap<Citation, string>();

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
        repoFileScope(path, readScope),
        startLine,
        endLine,
        signal,
      );
      return citeRead(read, observed);
    },
  );
}

export function citeRead(read: Awaited<ReturnType<GitWorkspace["readLines"]>>, observed: Map<string, Citation>) {
  const { text, ...location } = read;
  const kind = /(?:^|\/)(?:tests?|__tests__|specs?)(?:\/|$)|[._](?:test|spec)\.|(?:^|\/)test_/i.test(location.path)
    ? "test" : /(?:^|\/)docs\/|\.(?:md|rst|adoc)$/i.test(location.path)
      ? "documentation" : "implementation";
  const existing = [...observed.values()].find((cite) =>
    cite.path === location.path && cite.commitSha === location.commitSha &&
    cite.startLine === location.startLine && cite.endLine === location.endLine &&
    cite.contentDigest === location.contentDigest);
  const citation: Citation = existing ?? { ...location, evidenceID: id(), kind };
  citationText.set(citation, text);
  observed.set(citation.evidenceID, citation);
  return { ...citation, text };
}
