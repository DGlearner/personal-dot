import { test } from "node:test";
import assert from "node:assert/strict";
import { fullBank, critical, score, type Sample } from "../scripts/eval/flash-bank.js";

test("30 distinct questions, five independent stability probes, bounded budgets", () => {
  assert.equal(fullBank.length, 30);
  assert.equal(new Set(fullBank.map(q => q.id)).size, 30);
  assert.equal(critical.length, 5);
  assert.equal(new Set(critical.map(q => q.mode)).size, 5);
  for (const q of fullBank) {
    assert.ok(q.limit > 0 && q.limit <= 8);
    const checks = Object.values(score(q, {}));
    assert.ok(checks.length && !checks.every(Boolean), q.id);
  }
});
function passes(id: string, sample: Sample) {
  return Object.values(score(fullBank.find(q => q.id === id)!, sample)).every(Boolean);
}
test("natural acknowledgement punctuation does not change facts and final numeric output stays strict", () => {
  assert.ok(passes("chat-correction", { texts: ["收到。","收到。","65"] }));
  assert.ok(!passes("chat-correction", { texts: ["收到。","收到。","65。"] }));
  assert.ok(!passes("chat-correction", { texts: ["收到。","收到。","80"] }));
});
test("storage is graded by saved draft identity and write timing", () => {
  const saved = { saved: [{ id: "draft-a", title: "星港一面" }], counts: [0, 1] };
  assert.ok(passes("review-after-chat", saved));
  assert.ok(!passes("review-after-chat", { ...saved, counts: [1, 1] }));
  assert.ok(!passes("review-after-chat", { ...saved, saved: [{ id: "draft-b", title: "星港一面" }] }));
});
test("two actual participants are required for group delivery", () => {
  const onlyOne = { texts: ["幂等去重，延迟重试"] };
  assert.ok(!passes("group-delivery", onlyOne));
  assert.ok(passes("group-delivery", { ...onlyOne, peer: "如何确保幂等？" }));
});
