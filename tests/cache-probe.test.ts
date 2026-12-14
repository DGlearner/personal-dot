import { test } from "node:test";
import assert from "node:assert/strict";
import { cacheProtocol, summarizeCache } from "../scripts/eval/cache-probe.js";

test("cache experiments require explicit long mode, leave the short control intact and never disclose answers in later questions", () => {
  const short = cacheProtocol([]);
  assert.deepEqual(short.modes, ["chat", "review"]);
  assert.deepEqual(short.expected, ["收到", "STAR-326", "STAR-347"]);
  assert.equal(short.requestLimit, 6);
  const longer = cacheProtocol(["--long", "review"]);
  assert.deepEqual(longer.modes, ["review"]);
  assert.equal(longer.requestLimit, 10);
  assert.equal(longer.expected.length, longer.questions.length);
  assert.equal(new Set(longer.expected).size, longer.questions.length);
  for (const answer of longer.expected.slice(1)) {
    assert.ok(longer.questions[0]!.includes(answer));
    assert.ok(longer.questions.slice(1).every(q => !q.includes(answer)));
  }
  for (const args of [["--long"], ["--long", "other"], ["--long", "chat", "extra"], ["-l"]])
    assert.throws(() => cacheProtocol(args), /INVALID_CACHE_PROTOCOL/);
});

test("cache analysis keeps recall, weighted cache reads and empty buckets distinct", () => {
  const rows = [
    { turn: 1, input: 2000, hit: 0, passed: true, appended: false },
    { turn: 2, input: 1800, hit: 1600, passed: true, appended: true, sourceVisible: true },
    { turn: 3, input: 200, hit: 200, passed: false, appended: false, sourceVisible: false },
  ];
  const result = summarizeCache(rows);
  assert.equal(result.all.cacheHitRate, 0.45);
  assert.equal(result.followUps.cacheHitRate, 0.9);
  assert.equal(result.followUps.uncached, 200);
  assert.equal(result.sourceMissing.passed, 0);
  assert.equal(result.sourceMissing.cacheHitRate, 1);
  assert.equal(result.sourceVisible.count, 1);
  assert.equal(summarizeCache(rows.slice(0, 2)).sourceMissing.cacheHitRate, undefined);
});
