import { Type } from "typebox";
import type { GitWorkspace } from "../../../infra/git.js";
import type { Citation, Repository } from "../../../types.js";
import { object, string, tool } from "../../../tools/tool.js";
import { citeRead } from "./read-repo-lines.js";

export function findRepoEvidence(
  git: GitWorkspace, repository: Repository, sha: string, signal: AbortSignal,
  observed: Map<string, Citation>, readScope: string, implementationFirst = false,
) {
  return tool(
    "find_repo_evidence",
    "批量搜索相关符号并读取短片段及证据编号。调用链问题可一次提供多个函数名，优先返回定义和调用附近的代码。",
    object({
      query: Type.Optional(string(80)),
      queries: Type.Optional(Type.Array(string(80), { minItems: 1, maxItems: 4 })),
    }),
    async ({ query, queries }) => {
      const terms = [...new Set((queries ?? (query ? [query] : [])).map((term) => term.trim()).filter(Boolean))];
      if (!terms.length) throw new Error("INVALID_QUERY");
      const batches = await Promise.all(terms.map(async (term) => {
        const hits = await git.search(repository, sha, term, readScope, 120, signal);
        return hits.sort((a, b) => matchRank(a, term, implementationFirst) - matchRank(b, term, implementationFirst));
      }));
      const evidence: ReturnType<typeof citeRead>[] = [];
      const maxSnippets = terms.length === 1 ? 3 : 5;
      let remaining = implementationFirst ? 2_800 : 3_600;
      const candidates = batches.map((hits) => hits.slice(0, 12));
      for (let index = 0; index < 12; index++) {
        for (const [termIndex, hits] of candidates.entries()) {
          const match = hits[index];
          if (!match) continue;
          const definition = isDefinition(match.text, terms[termIndex]!);
          const sameFile = evidence.filter((entry) => entry.path === match.path);
          if (sameFile.some((entry) => terms.length === 1 ||
              (!definition && entry.startLine <= match.line && entry.endLine >= match.line))) continue;
          const start = definition ? match.line : Math.max(1, match.line - 5);
          const end = match.line + (definition && terms.length > 1 ? 24 : 14);
          if (implementationFirst && [...observed.values()].some((entry) =>
            entry.path === match.path && entry.startLine <= match.line && entry.endLine >= match.line)) continue;
          if (sameFile.some((entry) => entry.startLine === start && entry.endLine === end)) continue;
          try {
            const read = await git.readLines(repository, sha, match.path, start, end, signal);
            if (read.text.length > remaining) continue;
            evidence.push(citeRead(read, observed));
            remaining -= read.text.length;
            if (evidence.length >= maxSnippets || remaining < 200) return { evidence };
          } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof Error) || !["READ_LIMIT", "FILE_NOT_TEXT", "LINE_RANGE_INVALID", "FILE_NOT_FOUND"].includes(error.message))
              throw error;
          }
        }
      }
      return { evidence };
    },
  );
}

function matchRank(match: { path: string; text: string }, term: string, implementationFirst: boolean) {
  if (implementationFirst) {
    if (/(?:^|\/)(?:docs\/|readme\b|[^/]*prompt\.[^/]+$)/i.test(match.path)) return 6;
    if (isDefinition(match.text, term) || /^\s*\w+\s*:\s*[^=]+(?:=|$)/.test(match.text)) return -2;
    if (/\bif\b|\breturn\b|\belse\b/.test(match.text)) return -1;
  }
  return isDefinition(match.text, term) ? -2 : rank(match.path, term);
}

function isDefinition(text: string, term: string) {
  const definition = /^\s*(?:(?:async|export|pub|public|private|static)\s+)*(?:def|function|class|fn|interface|type)\s+([\w$]+)/i.exec(text);
  return definition?.[1]?.toLowerCase() === term.toLowerCase();
}

function rank(path: string, query: string) {
  const name = path.toLowerCase();
  if (/^readme(?:\.|$)/.test(name)) return 0;
  if (name.includes(query.toLowerCase()) && /(?:readme|topics?|\.ya?ml$)/.test(name)) return 1;
  if (/(?:^|\/)readme\.|^docs\//.test(name)) return 2;
  if (/^\.github\/|\/tests?\/|\/eval\//.test(name)) return 4;
  return 3;
}
