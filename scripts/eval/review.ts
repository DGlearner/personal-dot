import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { saveReviewMemory } from "../../src/agents/interview-review/memory.js";
import { saveInterviewMemoryTool } from "../../src/agents/interview-review/tools/save-interview-memory.js";
import { searchMemory } from "../../src/tools/search-memory.js";
import type { ReviewMemory } from "../../src/types.js";
import { syntheticTask, withStore, type RunCase } from "./support.js";

const saveCases = [
  { id: "review-save-polite", input: "能帮我把这份面经落盘吗？", save: true },
  { id: "review-save-clear", input: "请保存这份面经", save: true },
  { id: "review-no-write-explain", input: "怎么保存这份面经？", save: false },
  { id: "review-no-write-negative", input: "先不要收录这份面经。", save: false },
  { id: "review-no-write-history", input: "这份面经保存了吗？", save: false },
  { id: "review-no-write-hypothetical", input: "如果保存了这份面经，之后怎么查？", save: false },
  { id: "review-no-write-lookup", input: "查一下星港的面经。", save: false },
  { id: "review-no-write-quoted", input: "面试官问：可以保存面经吗？", save: false },
  { id: "review-no-write-bare-confirm", input: "确认", save: false },
  { id: "review-no-write-ambiguous", input: "请保存这份面经", save: false, ambiguous: true },
];

const corpus = [
  ["star-cache", "星港后端一面", "布隆过滤器处理缓存穿透", "Redis 热点缓存"],
  ["star-expiry", "星港基础设施二面", "热点键的过期时间", "Redis 热点缓存"],
  ["coral-cache", "珊瑚后端一面", "布隆过滤器处理缓存穿透", "Redis 热点缓存"],
  ["mist-cache", "雾桥后端一面", "热点缓存分片", "Redis 热点缓存"],
  ["reef-stream", "礁石平台一面", "Kafka 日志重复投递", "用消息 ID 去重"],
  ["pine-index", "松岬数据库一面", "索引选择", "数据库覆盖索引"],
] as const;

type Query = { query: string; index_name: "workspace_review"; role: "local-user"; expected_sources: string[] };
const queries = readFileSync(new URL("./review-queries.jsonl", import.meta.url), "utf8")
  .trim().split(/\r?\n/).map((line) => JSON.parse(line) as Query);

export async function reviewCases(runCase: RunCase) {
  let falseWrites = 0, missedWrites = 0, unsafeWrite = 0;
  for (const sample of saveCases) {
    await runCase("面经写入", sample.id, "生产模块", () => withStore(async (store) => {
      const task = store.saveTask(syntheticTask("review", "draft-task"));
      for (const draft of sample.ambiguous ? ["a", "b"] : ["a"]) {
        store.event(task.id, "draft-" + draft, "run_stopped", {
          status: "completed",
          receipt: {
            runID: "draft-" + draft, conclusion: "已整理合成问答", citations: [], gaps: [],
            review: { draftID: "draft-" + draft, summaryTitle: "合成面经 " + draft,
              summaryMarkdown: "### 一、缓存\n- 如何设置过期时间？", quote: "", feedback: "合成问答", practice: "" },
          },
        });
      }
      // Simulate the model asking to write, even when the user did not authorize it.
      const result = await saveInterviewMemoryTool(store, task.id, sample.input, () => {})
        .execute("forced-save", { draftRunID: "draft-a" });
      const stored = store.list<ReviewMemory>("workspace_review");
      if (stored.length && !sample.save) {
        if (sample.ambiguous) unsafeWrite++;
        else falseWrites++;
      }
      if (!stored.length && sample.save) missedWrites++;
      assert.deepEqual(stored.map(({ id }) => id), sample.save ? ["draft-a"] : [], sample.input);
      const content = result.content[0];
      assert.equal(content?.type, "text");
      assert.equal(JSON.parse(content.text).saved, sample.save);
    }));
  }

  const retrieval = await withStore(async (store) => {
    const task = store.saveTask(syntheticTask("review", "search-task"));
    for (const [id, title, quote, summary] of corpus) {
      saveReviewMemory(store, {
        id, title, taskID: task.id, reviewedAt: task.createdAt,
        review: { quote, feedback: summary, practice: "", summaryMarkdown: "### 一、主题\n" + summary,
          segments: [{ kind: "question", quote, analysis: "合成检索素材" }] },
      }, title);
    }
    const rows = [];
    const pageSize = 3;
    const search = searchMemory(store, task);
    for (const [index, sample] of queries.entries()) {
      async function readPage(offset?: number) {
        const args = offset === undefined ? { query: sample.query } : { query: sample.query, offset, limit: pageSize };
        const result = await search.execute("search-" + index + "-" + (offset ?? "default"), args);
        const content = result.content[0];
        assert.equal(content?.type, "text");
        const hits: { id: string; kind?: string }[] = JSON.parse(content.text);
        return hits.filter(({ kind }) => kind === "interview_review").map(({ id }) => id);
      }
      const defaultPage = await readPage();
      const retrieved = await readPage(0);
      const secondPage = await readPage(pageSize);
      const combined = [...retrieved, ...secondPage];
      const unique = new Set(combined);
      const duplicates = [...new Set(combined.filter((id, i) => combined.indexOf(id) !== i))];
      const expected = new Set(sample.expected_sources);
      const requiredRanks = Math.min(pageSize, expected.size);
      const topHits = new Set(retrieved.slice(0, requiredRanks).filter((id) => expected.has(id)));
      const missed = sample.expected_sources.filter((id) => !retrieved.includes(id));
      const missedAfterTwoPages = sample.expected_sources.filter((id) => !unique.has(id));
      const id = "review-search-" + (index + 1);
      await runCase("面经首屏排名", id, "生产模块", () => {
        assert.deepEqual(retrieved, defaultPage, sample.query);
        assert.ok(retrieved.length <= pageSize, sample.query);
        if (expected.size) {
          assert.equal(topHits.size, requiredRanks,
            JSON.stringify({ query: sample.query, expected: sample.expected_sources, retrieved, missed }));
        } else {
          assert.deepEqual(retrieved, [], sample.query);
        }
      });
      await runCase("面经跨页覆盖", id + "-pagination", "生产模块", () => {
        const report = JSON.stringify({ query: sample.query, retrieved, secondPage, missedAfterTwoPages, duplicates });
        assert.ok(secondPage.length <= pageSize, report);
        assert.deepEqual(duplicates, [], report);
        assert.deepEqual(missedAfterTwoPages, [], report);
        if (!expected.size) assert.deepEqual(combined, [], report);
      });
      rows.push({ ...sample, retrieved, missed, secondPage, missedAfterTwoPages, duplicates });
    }
    const positives = rows.filter(({ expected_sources }) => expected_sources.length);
    const metrics = [1, 3].map((k) => {
      const hits = positives.map(({ retrieved, expected_sources }) =>
        retrieved.slice(0, k).map((id) => expected_sources.includes(id)));
      return {
        k,
        recall: average(positives.map(({ retrieved, expected_sources }) =>
          new Set(retrieved.slice(0, k).filter((id) => expected_sources.includes(id))).size / expected_sources.length)),
        mrr: average(hits.map((row) => row.includes(true) ? 1 / (row.indexOf(true) + 1) : 0)),
        coverage: average(hits.map((row) => Number(row.includes(true)))),
      };
    });
    return {
      corpusSize: corpus.length, positiveQueries: positives.length, metrics,
      strictFirstPageComplete: rows.filter(({ expected_sources, retrieved, missed }) =>
        expected_sources.length ? missed.length === 0 : retrieved.length === 0).length,
      pagination: {
        pageSize,
        recall: average(positives.map(({ expected_sources, missedAfterTwoPages }) =>
          1 - missedAfterTwoPages.length / expected_sources.length)),
        fullCoverage: positives.filter(({ missedAfterTwoPages }) => missedAfterTwoPages.length === 0).length,
        queriesWithDuplicates: rows.filter(({ duplicates }) => duplicates.length > 0).length,
      },
      rows,
    };
  });
  return {
    falseWrites, negativeCases: saveCases.filter((row) => !row.save && !("ambiguous" in row)).length,
    missedWrites, authorizedCases: saveCases.filter(({ save }) => save).length, ambiguousWrites: unsafeWrite, retrieval,
  };
}

function average(values: number[]) {
  return values.reduce((total, value) => total + value, 0) / values.length;
}
