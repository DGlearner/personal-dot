import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { compare, summarize, type Metrics, type Result, type Snapshot } from "./report.js";

const directory = ".runtime/evals";
const files = (dir: string) => readdirSync(dir, { recursive: true, encoding: "utf8" })
  .filter(s => /\.(ts|jsonl|json|js)$/.test(s)).map(s => join(dir, s));
const hash = (files: string[]) => {
  const digest = createHash("sha256");
  for (const path of files.sort()) {
    digest.update(path.replaceAll("\\", "/")).update("\0").update(readFileSync(path, "utf8").replaceAll("\r\n", "\n")).update("\0");
  }
  return digest.digest("hex");
};

export function sourceIdentity() {
  const code = hash([...files("src"), "package-lock.json"]);
  const revision = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8", windowsHide: true }).trim();
  return { code, revision };
}

function pathOf(name: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(name)) throw new Error("INVALID_REPORT_NAME");
  return join(directory, name);
}

export function readSnapshot(name: string): Snapshot {
  return JSON.parse(readFileSync(pathOf(name) + ".json", "utf8"));
}

const titles: Record<string, string> = {
  estimatedUSD: "估算费用 USD",
  resumeCases: "可恢复样本", resumeRate: "断点恢复成功率", staleCases: "应拒绝恢复样本", rejectedStaleRate: "失效断点正确拒绝率",
  passRate: "全部用例通过率", taskSuccess: "应完成任务成功率", goalCoverage: "应完成目标覆盖率",
  falseCompletions: "错误完成数", requests: "模型请求", tools: "工具调用", toolErrors: "工具报错",
  submissions: "证据提交尝试", falseWrites: "误写", missedWrites: "漏写", ambiguousWrites: "歧义写入",
  recall1: "Recall@1", recall3: "Recall@3", mrr3: "MRR@3", twoPageRecall: "两页召回率",
  tokens: "总 Token", tokensPerSuccess: "成功任务平均 Token", cacheHitRate: "输入缓存命中率",
  elapsedMs: "运行耗时 ms", textCoverage: "有可见文本的请求占比", ttftP50: "首文本 p50 ms", ttftP95: "首文本 p95 ms",
};
const rates = new Set(["resumeRate","rejectedStaleRate","passRate","taskSuccess","goalCoverage","recall1","recall3","mrr3","twoPageRecall","cacheHitRate","textCoverage"]);
const signed = (n: number) => (n > 0 ? "+" : "") + Number(n.toFixed(2));

export function markdown(report: Snapshot, prior?: Snapshot) {
  const diff = prior && compare(prior, report);
  const lines = ["# Personal Dot 评测 · " + report.name, "",
    report.date + " · " + report.mode + " · " + report.config, "",
    "题集 " + report.suite.slice(0, 12) + " · 代码 " + report.code.slice(0, 12) + " · Git " + report.revision, "",
    "通过 **" + report.cases.filter(c => c.passed).length + "/" + report.cases.length + "**。" +
      (diff ? " 对比 " + prior!.name + "（代码 " + prior!.code.slice(0,12) + "）。" : " 当前为独立基线。"), "",
    report.mode === "offline" ? "模型请求和工具调用仅统计筑码模拟对话。模拟用量不折算为真实 Token 或费用。" :
      "真实请求仅使用合成题。缺失用量不记零，首文本时间仅统计产生可见文本的请求。", ""];
  const tasks = report.cases.filter(c => c.run?.expected === "completed");
  lines.push("应完成 " + tasks.length + " 题，共 " + tasks.reduce((n,c) => n + c.run!.goals, 0) +
    " 个目标。预期暂停 " + report.cases.filter(c => c.run?.expected === "awaiting_user").length + " 题，单独判定。", "");
  if (report.config.endsWith(" / stability")) {
    lines.push("第一轮与完整评测共享结果，统计总用量时只加第二、三轮。", "",
      "| 关键题 | 首轮 | 第二轮 | 第三轮 | 通过 | 请求数 |", "|---|---|---|---|---:|---|");
    for (const item of report.cases.filter(c => !/-round-\d+$/.test(c.id))) {
      const trials = [item, ...[2,3].map(n => report.cases.find(c => c.id === item.id + "-round-" + n))];
      lines.push(["", item.id, ...trials.map(c => !c ? "缺失" : c.passed ? "通过" : "失败"),
        trials.filter(c => c?.passed).length + "/3", trials.map(c => c?.run?.requests ?? "—").join(" / "), ""].join(" | ").trim());
    }
    lines.push("");
  }
  if (diff) lines.push("改善用例 " + (diff.improved.join("、") || "无") + "。退步用例 " + (diff.regressed.join("、") || "无") + "。", "");
  if (diff) lines.push("相同结果下调用增加 " + (diff.moreCalls.join("、") || "无") +
    "。调用减少 " + (diff.fewerCalls.join("、") || "无") + "。", "");
  lines.push("| 指标 | 基线 | 本次 | 变化 |", "|---|---:|---:|---:|");
  for (const [key, title] of Object.entries(titles)) {
    const rate = rates.has(key);
    const format = (v?: number) => v === undefined ? "—" : rate ? (100 * v).toFixed(2) + "%" : Number(v.toFixed(key === "estimatedUSD" ? 8 : 2));
    const delta = diff?.metrics[key];
    if (report.metrics[key] === undefined && prior?.metrics[key] === undefined) continue;
    const change = !delta ? "—" : rate ? signed(delta.change * 100) + " 个百分点" :
      (key === "estimatedUSD" ? delta.change.toFixed(8) : signed(delta.change)) +
      (delta.relative !== undefined && delta.change ? " (" + signed(delta.relative * 100) + "%)" : "");
    lines.push(["", title, format(prior?.metrics[key]), format(report.metrics[key]), change, ""].join(" | ").trim());
  }
  lines.push("", "## 分项结果", "", "| 分组 | 基线通过 | 本次通过 |", "|---|---:|---:|");
  for (const area of new Set(report.cases.map(c => c.area))) {
    const score = (snapshot: Snapshot) => {
      const rows = snapshot.cases.filter(c => c.area === area);
      return rows.filter(c => c.passed).length + "/" + rows.length;
    };
    lines.push("| " + area + " | " + (prior ? score(prior) : "—") + " | " + score(report) + " |");
  }
  lines.push("", "## 逐题运行记录", "", "| ID | 判定 | 终态 | 目标命中 | 请求 (差值) | 工具 (差值) |",
    "|---|---|---|---:|---:|---:|");
  for (const c of report.cases) {
    if (!c.run) continue;
    const d = diff?.runs.find(r => r.id === c.id);
    const value = (n: number, delta?: number) => n + (delta === undefined ? "" : " (" + signed(delta) + ")");
    lines.push(["", c.id, c.passed ? "通过" : "失败", c.run.status, c.run.matched + "/" + c.run.goals,
      value(c.run.requests, d?.requests), value(c.run.tools, d?.tools), ""].join(" | ").trim());
  }
  for (const { id, trace } of diff?.runs ?? []) {
    if (trace) lines.push("", "- " + id + " 工具链从 `" + trace.before.join(" → ") + "` 变为 `" + trace.after.join(" → ") + "`。");
  }
  if (report.mode === "live") {
    lines.push("", "## 逐题用量", "", "| ID | Token | 缓存命中 / 输入 | 耗时 ms | 估算 USD |", "|---|---:|---:|---:|---:|");
    for (const { id, run } of report.cases) {
      if (!run) continue;
      lines.push(["", id, run.tokens ?? "—", (run.cached ?? "—") + " / " + (run.input ?? "—"),
        run.elapsedMs ?? "—", run.usd?.toFixed(8) ?? "—", ""].join(" | ").trim());
    }
    const traces = report.cases.flatMap(c => "traceID" in c && typeof c.traceID === "string"
      ? ["| " + c.id + " | `" + c.traceID + "` |"] : []);
    if (traces.length) lines.push("", "## Langfuse 评测链路", "", "| ID | Trace ID |", "|---|---|", ...traces);
  }
  for (const c of report.cases.filter(c => !c.passed)) lines.push("", "- " + c.id + " · " + (c.failure ?? c.run?.reason ?? "未达标"));
  return lines.join("\n") + "\n";
}

export function startEvaluation(mode: Snapshot["mode"], settings: string, args: string[]) {
  const { values } = parseArgs({ args, options: {
    against: { type: "string" }, strict: { type: "boolean" }, details: { type: "boolean" },
  } });
  if (values.strict && mode !== "offline") throw new Error("--strict is offline only");
  if (values.strict && !values.against) throw new Error("--strict requires --against <report>");
  const explicit = values.against === undefined ? undefined : readSnapshot(values.against);
  const config = [process.version, process.env.PERSONAL_DOT_INSPECT_BUDGET_STRATEGY || "adaptive", settings].join(" / ");
  const date = new Date().toISOString();
  const name = mode + "-" + date.replace(/[-:.]/g, "") + "-" + randomUUID().slice(0, 6);
  const scripts = files("scripts/eval").filter(path => {
    const file = path.split(/[\\/]/).at(-1)!;
    if (["archive.ts", "compare.ts", "flash-replay.ts", "context-cache.ts", "context-budget.ts", "context-check.ts",
      "tracing.ts", "cache-probe.ts", "session-history.ts", "history-recall.ts"].includes(file)) return false;
    if (file.startsWith("flash-")) return mode === "live" && settings.startsWith("flash-suite");
    if (mode === "live" && settings.startsWith("flash-suite")) return ["demo-judge.ts", "report.ts"].includes(file);
    if (mode === "live") return ["demo-judge.ts", "zhuma-live.ts", "report.ts"].includes(file);
    return file !== "zhuma-live.ts";
  });
  const suite = hash([...scripts, "scripts/demo-repo.ts"]);
  const { code, revision } = sourceIdentity();
  mkdirSync(directory, { recursive: true });
  const compatible = (s: Snapshot) => s.version === 1 && s.mode === mode && s.suite === suite && s.config === config;
  let prior = explicit;
  if (prior && !compatible(prior)) throw new Error("指定基线的题集或运行配置不同，请先建立同版本基线");
  if (!prior) {
    for (const file of readdirSync(directory).filter(f => f.startsWith(mode + "-") && f.endsWith(".json")).sort().reverse()) {
      const other = readSnapshot(file.slice(0, -5));
      if (compatible(other)) { prior = other; break; }
    }
  }
  const save = (cases: (Result & { traceID?: string })[], extra: Metrics = {}, details?: unknown) => {
    const report: Snapshot = { version: 1, name, date, suite, code, revision, mode, cases, config,
      metrics: { ...extra, ...summarize(cases) } };
    const delta = prior && compare(prior, report);
    const strictFailures = values.strict ? delta!.moreCalls : [];
    const path = pathOf(name);
    writeFileSync(path + ".json", JSON.stringify({ ...report, delta, details, strictFailures }, null, 2) + "\n", { flag: "wx" });
    const notice = strictFailures.length ? "\n严格检查未通过，调用增加的用例为 " + strictFailures.join("、") + "。\n" : "";
    writeFileSync(path + ".md", markdown(report, prior) + notice, { flag: "wx" });
    return { name, path: path + ".md", metrics: report.metrics, delta, strictFailures };
  };
  return Object.assign(save, { identity: { name, code, revision } });
}
