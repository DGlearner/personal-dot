import { reviewCases } from "./review.js";
import { routingCases } from "./routing.js";
import { resumeCasesWithEvidence, sourceCases } from "./evidence.js";
import { contractCases } from "./contracts.js";
import type { RunCase } from "./support.js";
import { startEvaluation } from "./archive.js";
import { loopCases } from "./loop.js";
import { frameworkCases } from "./framework.js";
import type { Result } from "./report.js";

const archive = startEvaluation("offline", "scripted", process.argv.slice(2));
const results: Result[] = [];
const runCase: RunCase = async (area, id, scope, check) => {
  try {
    await check();
    results.push({ area, id, scope, passed: true });
  } catch (error) {
    results.push({ area, id, scope, passed: false, failure: error instanceof Error ? error.message : String(error) });
  }
};

const review = await reviewCases(runCase);
await routingCases(runCase);
await resumeCasesWithEvidence(runCase);
const sourceCoverage = await sourceCases(runCase);
await contractCases(runCase);
await frameworkCases(runCase);
results.push(...await loopCases());
const failures = results.filter(({ passed }) => !passed);
const { retrieval, falseWrites, missedWrites, ambiguousWrites } = review;
const snapshot = archive(results, {
  falseWrites, missedWrites, ambiguousWrites, recall1: retrieval.metrics[0]!.recall,
  recall3: retrieval.metrics[1]!.recall, mrr3: retrieval.metrics[1]!.mrr,
  twoPageRecall: retrieval.pagination.recall,
}, { review, sourceCoverage });
const report = {
  snapshot,
  passed: results.length - failures.length,
  total: results.length,
  areas: [...new Set(results.map(({ area }) => area))].map((area) => {
    const cases = results.filter((row) => row.area === area);
    return { area, passed: cases.filter(({ passed }) => passed).length, total: cases.length };
  }),
  failures, review, sourceCoverage,
  ...(process.argv.includes("--details") ? { cases: results } : {}),
};
console.log(JSON.stringify(report, null, 2));
if (failures.length || snapshot.strictFailures.length) process.exitCode = 1;
