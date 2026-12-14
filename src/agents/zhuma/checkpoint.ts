import type { CheckpointRecord, CheckpointSpec } from "../checkpoint.js";
import type { GitWorkspace } from "../../infra/git.js";
import type { Receipt, Repository } from "../../types.js";
import type { Findings, InvestigationCoverage } from "./coverage.js";
import { repoFileScope } from "./tools/list-repo-files.js";
import { citationText } from "./tools/read-repo-lines.js";

export const checkpointKind = "zhuma_investigation_checkpoint";
type Source = NonNullable<Receipt["repositorySource"]>;

type InvestigationProgress = {
  source: Source;
  question: string;
  guide: boolean;
  nextChecks: string[];
  findings?: Findings;
  coverage?: ReturnType<InvestigationCoverage["checkpoint"]>;
};
export type InvestigationCheckpoint = CheckpointRecord<InvestigationProgress>;

export const investigationSpec: CheckpointSpec<InvestigationProgress> = {
  kind: checkpointKind, version: 1, dotID: "zhuma", acceptLegacy: true, retainOnFinish: true,
  valid: entry => typeof entry.question === "string" && typeof entry.guide === "boolean" &&
    Array.isArray(entry.nextChecks) && !!entry.source &&
    (!entry.coverage || (Array.isArray(entry.coverage.targets) && Array.isArray(entry.coverage.claimTargets))) &&
    [entry.findings, entry.coverage?.findings].every(f => !f || (Array.isArray(f.citations) && Array.isArray(f.gaps))),
};

export function isInvestigationResume(question: string) {
  return /^(?:请|那就|帮我)?\s*(?:(?:继续|接着)(?:查(?:证|一下)?|分析|调查|看(?:看|一下)?)?(?:(?:上(?:一)?轮|上次)(?:的查证|剩下的部分)?|剩下的部分)?|resume|continue)\s*[。！？.!?]?$/iu.test(question.trim());
}

export function matchingCheckpoint(checkpoint: InvestigationProgress | undefined, source: Source) {
  if (checkpoint && checkpoint.source.repositoryID === source.repositoryID && checkpoint.source.commitSha === source.commitSha &&
      checkpoint.source.readScope === source.readScope)
    return checkpoint;
}

export async function recheckCheckpoint(
  checkpoint: InvestigationProgress, repository: Repository, git: GitWorkspace, signal: AbortSignal,
) {
  const findings = checkpoint.coverage?.findings ?? checkpoint.findings;
  if (!findings) return [];
  const ids = new Set(findings.citations.map(cite => cite.evidenceID));
  if (findings.claims?.some(claim => claim.evidenceIDs.some(id => !ids.has(id)))) return;
  for (const cite of findings.citations) {
    if (cite.commitSha !== checkpoint.source.commitSha) return;
    try {
      const path = repoFileScope(cite.path, checkpoint.source.readScope ?? ".");
      const read = await git.readLines(repository, cite.commitSha, path, cite.startLine, cite.endLine, signal);
      if (read.contentDigest !== cite.contentDigest) return;
      citationText.set(cite, read.text);
    } catch {
      signal.throwIfAborted();
      return;
    }
  }
  return findings.citations;
}
