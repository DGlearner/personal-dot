type ContextRow = {
  cap: number; scenario: string; success: boolean; feedback: boolean | null;
  questionKept: boolean; compactions: number; estimatedTokens: number; requests: number; reason?: string;
};

// Expected minimum coverage on this fixture. Lower-cost successes remain valid.
const minimum = { "two-files": 24_000, repair: 24_000, "six-files": 48_000, "eight-files": 96_000 };

export function assessContextMatrix(results: readonly ContextRow[]) {
  const failures: string[] = [];
  for (const cap of [24_000, 48_000, 96_000]) for (const [scenario, threshold] of Object.entries(minimum)) {
    const key = cap + "/" + scenario;
    const matches = results.filter(r => r.cap === cap && r.scenario === scenario);
    if (matches.length !== 1) {
      failures.push(key + " missing or duplicate");
      continue;
    }
    const row = matches[0]!;
    if (!row.success && (cap >= threshold || row.reason !== "EVIDENCE_REQUIRED")) failures.push(key + " incomplete");
    if (row.feedback === false || (row.success && scenario !== "two-files" && !row.feedback)) failures.push(key + " feedback");
    if (!row.questionKept || row.compactions !== 0) failures.push(key + " context");
    if (!(row.estimatedTokens > 0 && row.estimatedTokens <= cap && row.requests > 0 && row.requests <= 12))
      failures.push(key + " budget");
  }
  return failures;
}
