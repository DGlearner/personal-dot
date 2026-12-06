import type { GitWorkspace } from "../../infra/git.js";
import type { Citation, EvidenceClaim, Repository } from "../../types.js";
import { digest, id } from "../../utils.js";

export function asksForProjectOverview(question: string, project: string) {
  let text = question.trim().replace(/[\s，。！？?!]/g, "");
  text = text.replace(/^(?:请(?:你)?|能不能|可以|帮我|简单|大致|总体上)+/, "");
  if (text.toLowerCase().startsWith(project.toLowerCase()))
    text = "项目" + text.slice(project.length);
  return /^(?:(?:介绍(?:一下)?|概述|总结(?:一下)?|讲讲|说说)(?:一下)?(?:这个|本|该)?项目(?:的(?:主要功能|核心功能|功能|用途|亮点|整体架构|架构))?|(?:这个|该|本)?项目(?:主要|大概|是)?(?:做什么(?:的)?|用来做什么|解决(?:了)?什么问题|实现(?:了)?(?:一个|哪些|什么|哪些主要|什么主要)(?:什么)?功能|有(?:哪些|什么)(?:功能|亮点|特点)))(?:呢|吗)?$/.test(text);
}

export async function readProjectOverview(
  git: GitWorkspace, repository: Repository, sha: string, scope: string, signal: AbortSignal,
) {
  const files = (await git.listFiles(repository.path, sha))
    .filter((file) => scope === "." || file === scope || file.startsWith(scope + "/"));
  const candidates = files
    .filter((path) => /(?:^|\/)readme(?:\.(?:md|rst|txt))?$|(?:^|\/)(?:project-design|overview|architecture)\.md$/i.test(path))
    .sort((left, right) => score(left) - score(right) || left.localeCompare(right))
    .slice(0, 3);
  for (const path of candidates) {
    signal.throwIfAborted();
    try {
      const read = await git.readLines(repository, sha, path, 1, 36, signal);
      const points = overviewPoints(read.text);
      if (!points.length) continue;
      const claims: EvidenceClaim[] = [];
      const citations: Citation[] = [];
      for (const { raw, text, offset } of points) {
        const line = read.startLine + offset;
        const evidenceID = id();
        citations.push({
          evidenceID, path, commitSha: sha, startLine: line, endLine: line,
          contentDigest: digest(raw), kind: "documentation",
        });
        claims.push({ id: id(), conclusion: text, support: "supported", evidenceIDs: [evidenceID] });
      }
      return { claims, citations };
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof Error) || !["READ_LIMIT", "FILE_NOT_TEXT", "FILE_NOT_FOUND"].includes(error.message))
        throw error;
    }
  }
}

function overviewPoints(source: string) {
  const lines = source.split("\n");
  const points: { raw: string; text: string; offset: number }[] = [];
  let insideCode = false;
  for (const [offset, raw] of lines.entries()) {
    const line = raw.trim();
    if (/^`{3,}|^~{3,}/.test(line)) {
      if (points.length) break;
      insideCode = !insideCode;
      continue;
    }
    if (insideCode) continue;
    if (/^(?:#{1,6}\s+)?(?:安装|快速开始|使用方法|一键演示|installation|quick start|getting started|usage)\b/i.test(line) ||
        /^#{1,6}\s+(?:安装|快速开始|一键演示|使用方法)/.test(line)) break;
    if (!line || /^(?:#|<|!\[|\[!|\|)|^[-=*]+$/.test(line)) continue;
    const text = line.replace(/^>\s*/, "").replace(/^[-*+]\s+/, "").trim();
    if (/^(?:https?:\/\/|设计文档[：:]|document(?:ation)?[：:])/i.test(text) || text.length < 12) continue;
    // Keep an entire source line in the citation even when its display text is shortened.
    points.push({ raw, text: text.length > 380 ? text.slice(0, 380) + "…" : text, offset });
    if (points.length === 5) break;
  }
  return points;
}

function score(path: string) {
  const segments = path.split("/");
  if (segments.length === 1 && /^readme/i.test(path)) return 0;
  if (/^(?:docs\/)?(?:project-design|overview|architecture)\.md$/i.test(path)) return 1;
  return segments.length + 1;
}
