// Score passages present in the actual Pi input. This fixture never calls an external model.
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { GitWorkspace } from "../../src/infra/git.js";
import { createApp } from "../../src/server.js";
import { digest } from "../../src/utils.js";
import { sourceIdentity } from "./archive.js";
import { scriptedModel, syntheticTask, withStore } from "./support.js";

const { values } = parseArgs({ options: { strict: { type: "boolean" } } });
const dataset = "scripts/fixtures/history-recall.jsonl";
type Example = { query: string; index_name: "thread" | "overflow"; role: "user"; expected_sources: string[] };
const cases: Example[] = readFileSync(dataset, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
const passages: Record<string, string> = {
  switch: "星桥回滚开关使用 SKY_PILOT，禁止写入配置。",
  jitter: "Redis 缓存过期抖动设为百分之七。",
  night: "夜航清单每十四天归档。",
  shard17: "shard-17 对应蓝色分区。",
  shard170: "shard-170 对应绿色分区。",
  invoice: "The invoice_sync timeout is 4750 ms.",
  queue: "蓝鲸队列的重试间隔为六十五秒。",
  patrol: "海风任务的巡检频率为每周三次。",
  service17: "服务 17 的项目编号是 ST-331C。",
  origin: "清单中 ORBIT-64 的批次为 827。",
  gateway: "水杉网关的限流阈值是每分钟 853 次。",
};
const padding = "合成背景材料。".repeat(150);
const embed = (source?: string) => padding + "\n" + (source ? passages[source] + " [ref:" + source + "]" : "无关的过往答复") + "\n" + padding;
const results = await withStore(async store => {
  const requests: { last: string; prior: string }[] = [];
  const model = scriptedModel(({ messages }) => {
    requests.push({ last: JSON.stringify(messages.at(-1)?.content), prior: JSON.stringify(messages.slice(0, -1)) });
    return [{ type: "text", text: "收到" }];
  });
  const app = createApp({ store, git: new GitWorkspace(), model });
  const entries = [];
  try {
    for (const [index, item] of cases.entries()) {
      if (item.role !== "user" || !["thread", "overflow"].includes(item.index_name) ||
          item.expected_sources.some(key => !Object.hasOwn(passages, key))) throw new Error("Invalid example " + index);
      const id = "query-" + index;
      const overflow = item.index_name === "overflow";
      const prompt = overflow ? padding.repeat(19) + "\n" + embed("origin") + "\n" + padding.repeat(19) : "合成对话";
      store.saveTask({ ...syntheticTask("review", id), mode: "chat", dotID: "chat", status: "completed", prompt });
      for (let i = 0; i < 24; i++) {
        const answer = !i ? undefined : overflow && i === 1 ? padding.repeat(35) + "\n" + embed("gateway") : "问题 " + i;
        store.event(id, "seed-" + i, "run_started", { answer });
        const key = !overflow && i < 9 ? Object.keys(passages)[i] : undefined;
        store.event(id, "seed-" + i, "run_stopped", { status: "completed", receipt: { conclusion: embed(key) } });
      }
      const res = await app.inject({ method: "POST", url: "/api/tasks/" + id + "/runs", payload: { answer: item.query },
        headers: { host: "localhost", "idempotency-key": "history-recall-" + index } });
      if (res.statusCode !== 202) throw new Error("Start failed");
      const runID = res.json().id;
      for (let n = 0; n < 500 && store.task(id).receipt?.runID !== runID; n++) await delay(5);
      if (store.task(id).status !== "completed" || store.task(id).receipt?.runID !== runID || requests.length !== index + 1)
        throw new Error("Expected one completed request for " + id);
      const { prior, last } = requests[index]!;
      if (prior.includes("[ref:")) throw new Error("Fixture evidence visible before recall at " + id);
      const retrieved = [...last.matchAll(/\[ref:(\w+)\]/g)].map(m => m[1]!);
      const requested = store.events(id, 0).find(e => e.runID === runID && e.type === "model_requested")?.data;
      entries.push({ ...item, retrieved, tokens: Number(requested?.recalledTokens ?? 0) });
    }
    return entries;
  } finally { await app.close(); }
});

const positives = results.filter(r => r.expected_sources.length);
const controls = results.filter(r => !r.expected_sources.length);
function metrics(k: number) {
  let coverage = 0, recall = 0, reciprocal = 0;
  for (const { retrieved, expected_sources: expected } of positives) {
    const top = retrieved.slice(0, k);
    const rank = top.findIndex(id => expected.includes(id));
    if (rank >= 0) { coverage++; reciprocal += 1 / (rank + 1); }
    recall += expected.filter(id => top.includes(id)).length / expected.length;
  }
  return { k, coverage: coverage / positives.length, recall: recall / positives.length, mrr: reciprocal / positives.length };
}
const failures = results.filter(r => r.expected_sources.some(id => !r.retrieved.includes(id)) ||
  r.retrieved.some(id => !r.expected_sources.includes(id)) || r.tokens > 384 || (!r.expected_sources.length && r.tokens));
const summary = { dataset, suite: digest([cases, passages, padding]), positive: positives.length, negative: controls.length,
  falseActivations: controls.filter(r => r.tokens || r.retrieved.length).length, metrics: [metrics(1), metrics(2)],
  totalTokensAdded: results.reduce((n, r) => n + r.tokens, 0), failed: failures.length };
const path = ".runtime/evals/history-recall-" + Date.now() + ".json";
mkdirSync(".runtime/evals", { recursive: true });
writeFileSync(path, JSON.stringify({ ...sourceIdentity(), summary, results }, null, 2) + "\n", { flag: "wx" });
console.log(summary, path);
for (const r of failures.slice(0, 5)) console.log(r.query, r.expected_sources, r.retrieved);
if (values.strict && failures.length) process.exitCode = 1;
