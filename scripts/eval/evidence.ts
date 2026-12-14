import assert from "node:assert/strict";
import { resume } from "../../src/agents/resume/index.js";
import { recordEvidence } from "../../src/agents/zhuma/tools/record-evidence.js";
import { GitWorkspace } from "../../src/infra/git.js";
import type { Citation, EvidenceClaim, Receipt, Run } from "../../src/types.js";
import { syntheticTask, withStore, type RunCase } from "./support.js";

const requirements = [
  { id: "entry", path: "src/submit.ts", conclusion: "入口调用 submitTicket。" },
  { id: "guard", path: "src/guard.ts", conclusion: "空请求在 validateTicket 被拒绝。" },
  { id: "retry", path: "tests/retry.test.ts", conclusion: "测试断言重试达到上限时停止。" },
] as const;
const citations: Citation[] = requirements.map(({ id, path }) => ({
  evidenceID: id, path, startLine: 2, endLine: 5, commitSha: "a".repeat(40), contentDigest: "b".repeat(64),
}));
const confirmed = "我实现了工单入口和空请求校验";
const resumeCases = [
  { id: "resume-evidence-valid", quote: confirmed, evidenceIDs: ["entry", "guard"] },
  { id: "resume-evidence-unavailable", quote: confirmed, evidenceIDs: ["retry"], error: /EVIDENCE_UNKNOWN/ },
  { id: "resume-contribution-invented", quote: "我将接口性能提升了 80%", evidenceIDs: ["entry"], error: /QUOTE_NOT_FOUND/ },
] as const;

export async function resumeCasesWithEvidence(runCase: RunCase) {
  for (const sample of resumeCases) {
    await runCase("简历证据一致性", sample.id, "生产模块", () => withStore(async (store) => {
      const task = syntheticTask("resume", "resume-task");
      task.resumeInput = { projectName: "星港工单", target: "后端", contribution: confirmed };
      task.evidenceHandoff = { sourceTaskID: "source-task", sourceRunID: "source-run",
        citations: citations.slice(0, 2), claims: [] };
      const run: Run = { id: "draft", taskID: task.id, status: "executing", configuration: "offline", createdAt: task.createdAt };
      const prepared = await resume.prepare({ store, git: new GitWorkspace(), task, run,
        signal: new AbortController().signal, event() {} });
      assert.ok("tools" in prepared);
      const record = prepared.tools.find(({ name }) => name === "record_resume");
      assert.ok(record);
      const submit = () => record.execute("submit", {
        overview: "合成工单系统",
        highlights: [
          { title: "工单入口", text: "实现工单入口", contributionQuote: sample.quote, evidenceIDs: [...sample.evidenceIDs] },
          { title: "校验", text: "拒绝空请求", contributionQuote: confirmed, evidenceIDs: ["guard"] },
        ],
      });
      if ("error" in sample) {
        await assert.rejects(submit, sample.error);
        assert.equal(prepared.receipt("").resume, undefined);
      } else {
        await submit();
        const receipt = prepared.receipt("");
        assert.equal((await prepared.complete(receipt)).status, "completed");
        assert.deepEqual(receipt.evidenceSource, { taskID: "source-task", runID: "source-run" });
        assert.deepEqual(receipt.citations.map(({ evidenceID }) => evidenceID), ["entry", "guard"]);
        assert.ok(receipt.resume?.highlights.every(({ contributionQuote }) => contributionQuote === confirmed));
      }
    }));
  }
}

type Candidate = Pick<EvidenceClaim, "conclusion" | "support" | "evidenceIDs"> & { title: undefined; target: undefined };
const supported: Candidate[] = requirements.map(({ id, conclusion }) => ({
  conclusion, support: "supported", evidenceIDs: [id], title: undefined, target: undefined,
}));
const evidencePayload = (claims: Candidate[], gaps: string[]) => ({
  claims, gaps, guideSummary: undefined, blockedTargets: undefined, nextChecks: undefined,
});

function scoreRequirements(receipt: Pick<Receipt, "claims" | "citations" | "gaps">) {
  const paths = new Map(receipt.citations.map(({ path, evidenceID }) => [evidenceID, path]));
  return requirements.map(({ id, path, conclusion }) => ({
    id,
    covered: !!receipt.claims?.some((claim) => claim.support === "supported" &&
      claim.conclusion === conclusion && claim.evidenceIDs.some((key) => paths.get(key) === path)),
    gap: receipt.gaps.some((text) => text.includes(path)),
  }));
}

export async function sourceCases(runCase: RunCase) {
  const scores: { id: string; covered: number; total: number; rubric: ReturnType<typeof scoreRequirements> }[] = [];
  const scenarios = [
    { id: "zhuma-all-requirements", claims: supported, gaps: [], expected: [true, true, true] },
    { id: "zhuma-declared-gap", claims: supported.slice(0, 2), gaps: ["尚未核对 tests/retry.test.ts"],
      expected: [true, true, false] },
    { id: "zhuma-mismatched-evidence", claims: [{ ...supported[0]!, evidenceIDs: ["guard"] }, ...supported.slice(1)],
      gaps: [], expected: [false, true, true] },
  ];
  for (const sample of scenarios) {
    await runCase("筑码多要求", sample.id, "生产模块", async () => {
      let recorded: Pick<Receipt, "claims" | "citations" | "gaps"> | undefined;
      const record = recordEvidence(new Map(citations.map((cite) => [cite.evidenceID, cite])),
        (receipt) => { recorded = receipt; });
      await record.execute("submit-evidence", evidencePayload(sample.claims, sample.gaps));
      assert.ok(recorded);
      const rubric = scoreRequirements(recorded);
      scores.push({ id: sample.id, covered: rubric.filter(({ covered }) => covered).length, total: rubric.length, rubric });
      assert.deepEqual(rubric.map(({ covered }) => covered), sample.expected);
      if (sample.gaps.length) assert.ok(rubric.find(({ id }) => id === "retry")?.gap);
    });
  }
  await runCase("筑码多要求", "zhuma-unknown-citation", "生产模块", async () => {
    let recorded = false;
    const record = recordEvidence(new Map(), () => { recorded = true; });
    await assert.rejects(record.execute("unknown-evidence", evidencePayload([supported[0]!], [])), /EVIDENCE_UNKNOWN/);
    assert.equal(recorded, false);
  });
  return scores;
}
