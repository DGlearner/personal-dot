import assert from "node:assert/strict";
import { test } from "node:test";
import { assessContextMatrix } from "../scripts/eval/context-check.js";

const rows = [24000, 48000, 96000].flatMap(cap =>
  ["two-files", "repair", "six-files", "eight-files"].map((scenario, i) => {
    const success = cap >= [24000, 24000, 48000, 96000][i]!;
    return { cap, scenario, success, feedback: i && success ? true : null, questionKept: true,
      compactions: 0, estimatedTokens: cap - 100, requests: 6, reason: success ? undefined : "EVIDENCE_REQUIRED" };
  }));

test("context acceptance permits expected low-budget pauses and improvements", () => {
  assert.deepEqual(assessContextMatrix(rows), []);
  assert.deepEqual(assessContextMatrix(rows.map(r => r.scenario !== "six-files" ? r :
    { ...r, success: true, feedback: true, reason: undefined })), []);
});

test("context acceptance rejects missing, duplicate, degraded and over-budget results", () => {
  assert.ok(assessContextMatrix(rows.slice(1)).length);
  assert.ok(assessContextMatrix(rows.concat(rows[0]!)).length);
  for (const broken of [
    { success: false }, { feedback: false }, { feedback: null }, { questionKept: false },
    { compactions: 1 }, { estimatedTokens: 96001 }, { requests: 13 },
  ]) assert.ok(assessContextMatrix(rows.map((r, i) => i === 11 ? { ...r, ...broken } : r)).length, JSON.stringify(broken));
  assert.ok(assessContextMatrix(rows.map((r, i) => i === 3 ? { ...r, reason: "MODEL_FAILED" } : r)).length);
});
