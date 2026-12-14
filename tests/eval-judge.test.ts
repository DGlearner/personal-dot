import assert from "node:assert/strict";
import { test } from "node:test";
import { scoreDemo } from "../scripts/eval/demo-judge.js";
import type { Receipt } from "../src/types.js";

function receipt(conclusion: string, endLine = 6): Receipt {
  return { runID: "r", conclusion, gaps: [],
    claims: [{ id: "test", conclusion, evidenceIDs: ["test"], support: "supported" }],
    citations: [{ evidenceID: "test", kind: "test", path: "answer.test.mjs", commitSha: "sha",
      startLine: 1, endLine, contentDigest: "digest" }] };
}

test("demo rubric checks expected value role and line range independently of the agent", () => {
  const right = '期望值为 "Verified personal-dot fixture"，实际为 "TODO personal-dot fixture"';
  const wrong = '期望值为 "TODO personal-dot fixture"，实际为 "Verified personal-dot fixture"';
  assert.deepEqual(scoreDemo(receipt(right), "sha"), [false, true]);
  assert.deepEqual(scoreDemo(receipt(wrong), "sha"), [false, false]);
  assert.deepEqual(scoreDemo(receipt(right, 5), "sha"), [false, false]);
  assert.deepEqual(scoreDemo(receipt(right), "other"), [false, false]);
  assert.deepEqual(scoreDemo(receipt('不是 "Verified personal-dot fixture"'), "sha"), [false, false]);
  assert.deepEqual(scoreDemo(receipt('期望 "Verified personal-dot fixture extra"'), "sha"), [false, false]);
  assert.deepEqual(scoreDemo(receipt('assert.equal(answer, "Verified personal-dot fixture")'), "sha"), [false, true]);
  assert.deepEqual(scoreDemo(receipt('实际值为 "Verified personal-dot fixture"'), "sha"), [false, false]);
  assert.deepEqual(scoreDemo(receipt('测试 `assert.equal(answer, "Verified personal-dot fixture")`'), "sha"), [false, true]);
  assert.deepEqual(scoreDemo(receipt('期望 `wrong` 或 `Verified personal-dot fixture`'), "sha"), [false, false]);
  const withTitle = 'test("answer has been updated") 的断言为 `assert.equal(answer, "Verified personal-dot fixture")`，期望字符串是 "Verified personal-dot fixture"。';
  assert.deepEqual(scoreDemo(receipt(withTitle), "sha"), [false, true]);
  assert.deepEqual(scoreDemo(receipt('测试 "answer has been updated" 使用 assert.equal(answer, "Verified personal-dot fixture")'), "sha"), [false, true]);
  const exported = receipt('第 1 行导出常量 answer，其字符串值为 "TODO personal-dot fixture"。');
  exported.citations[0]!.path = "answer.mjs";
  assert.deepEqual(scoreDemo(exported, "sha"), [true, false]);
});
