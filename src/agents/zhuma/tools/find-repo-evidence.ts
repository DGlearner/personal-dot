import type { GitWorkspace } from "../../../infra/git.js";
import type { Citation, Repository } from "../../../types.js";
import { object, string, tool } from "../../../tools/tool.js";
import { citeRead } from "./read-repo-lines.js";

export function findRepoEvidence(
  git: GitWorkspace, repository: Repository, sha: string, signal: AbortSignal,
  observed: Map<string, Citation>, readScope: string,
) {
  return tool(
    "find_repo_evidence",
    "搜索一个组件关键词，返回少量不同文件的匹配片段及证据编号。",
    object({ query: string(80) }),
    async ({ query }) => {
      const matches = await git.search(repository, sha, query, readScope, 120, signal);
      matches.sort((a, b) => rank(a.path, query) - rank(b.path, query));
      const paths = new Set<string>();
      const evidence: ReturnType<typeof citeRead>[] = [];
      let remaining = 3_600;
      for (const match of matches) {
        if (paths.has(match.path)) continue;
        paths.add(match.path);
        const start = Math.max(1, match.line - 5);
        try {
          const read = await git.readLines(repository, sha, match.path, start, match.line + 10, signal);
          if (read.text.length > remaining) continue;
          evidence.push(citeRead(read, observed));
          remaining -= read.text.length;
          if (evidence.length >= 3 || remaining < 200) break;
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof Error) || !["READ_LIMIT", "FILE_NOT_TEXT", "LINE_RANGE_INVALID"].includes(error.message))
            throw error;
        }
      }
      return { evidence };
    },
  );
}

function rank(path: string, query: string) {
  const name = path.toLowerCase();
  if (/^readme(?:\.|$)/.test(name)) return 0;
  if (name.includes(query.toLowerCase()) && /(?:readme|topics?|\.ya?ml$)/.test(name)) return 1;
  if (/(?:^|\/)readme\.|^docs\//.test(name)) return 2;
  if (/^\.github\/|\/tests?\/|\/eval\//.test(name)) return 4;
  return 3;
}
