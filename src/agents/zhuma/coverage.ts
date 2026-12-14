import { normalizeContext, type AssistantMessage } from "@earendil-works/pi-ai";
import type { Citation, Receipt } from "../../types.js";
import { maxPlanSteps, TaskPlan } from "../task-plan.js";
import { citationText } from "./tools/read-repo-lines.js";

export const unresolvedTargetPrefix = "待查目标：";
export const maxTargets = maxPlanSteps;
export type Findings = Pick<Receipt, "conclusion" | "citations" | "gaps" | "claims" | "guideSummary">;
type Claim = NonNullable<Findings["claims"]>[number];

// Only a closed, explicit checklist can bypass semantic planning.
export function explicitInvestigationTargets(question: string) {
  const [header, ...lines] = question.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!header || !/源码|仓库|项目代码/.test(header) ||
      !/查证|核对|核实|核验|逐项分析|分别分析/.test(header) ||
      /不要|无需|不用|举例|示例|假设|如果/.test(header)) return;
  let targets: string[];
  if (lines.length >= 2) {
    targets = [];
    for (const [i, line] of lines.entries()) {
      const item = /^(\d+)[.、)）．]\s*(\S.*)$/.exec(line);
      if (!item || Number(item[1]) !== i + 1) return;
      targets.push(item[2]!);
    }
  } else {
    const list = !lines.length && /(?:分别|逐项).{0,24}[：:]\s*([^：:。！？\n]+)[。！？]?$/.exec(header);
    if (!list || !list[1]!.includes("、")) return;
    targets = list[1]!.split("、").map(item => item.trim());
  }
  if (targets.length > maxTargets) return { gap: "清单包含 " + targets.length + " 项，每轮最多查证 " + maxTargets + " 项。请分批提交。" };
  const long = targets.findIndex(t => t.length > 100);
  if (long >= 0) return { gap: "清单第 " + (long + 1) + " 项超过 100 字。请拆分或精简该项后再查证。" };
  if (targets.some(t => !t) ||
      new Set(targets.map(t => t.normalize("NFKC").toLowerCase())).size !== targets.length) return;
  return { targets };
}

const assertionArgument = /(?:\b(?:equal|strictEqual|deepEqual|deepStrictEqual|assertEqual)\s*\([^,\n]+,|\.(?:toBe|toEqual|toStrictEqual)\s*\(|==)\s*$/;

function claimedStrings(conclusion: string, assertion: boolean) {
  const quoted = [...conclusion.matchAll(/"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)'|“([^”\n]*)”/g)];
  const matches = quoted.length ? quoted : [...conclusion.matchAll(/\x60([^\x60\n]*)\x60/g)];
  const values = matches.map(m => m[1] ?? m[2] ?? m[3]!);
  if (assertion) {
    // A test name and an actual value can be quoted in the same sentence.
    const expected = values.filter((_, i) => {
      const before = conclusion.slice(0, matches[i]!.index);
      return assertionArgument.test(before) || /(?:期望|预期|expected)(?:的?字符串|值)?\s*(?:为|是|[:：=])?\s*[\x60*]*$/i.test(before);
    });
    if (expected.length) return expected;
  }
  return quoted.length ? values : values.slice(-1);
}

// This check is deliberately limited to requests for a literal. Explanations
// of string handling and general source analysis can legitimately paraphrase.
function literalMismatch(objective: string, conclusion: string, citations: Citation[]) {
  if (!/字符串(?:原文|字面量|的?值)?(?:是(?:什么|啥)|为(?:什么值|何值))|(?:什么|哪个|哪段|哪一个|具体|原文)字符串|字符串(?:原文|字面量|的?值)[。？?！!]*$/.test(objective)) return;
  const assertion = /断言|测试.{0,8}(?:预期|期望)/.test(objective);
  const values = claimedStrings(conclusion, assertion);
  if (!values.length) return "请用引号标明具体字符串原文";
  const symbol = /导出(?:的)?\s*\x60?([a-z_$][\w$]*)\x60?\s*(?:的)?字符串/i.exec(objective)?.[1];
  const literals = new Set<string>();
  for (const cite of citations) {
    const text = citationText.get(cite);
    if (!text) continue;
    for (const match of text.matchAll(/(["'\x60])((?:\\.|(?!\1)[^\\\n])*)\1/g)) {
      const before = text.slice(Math.max(0, match.index - 256), match.index);
      if (assertion && !assertionArgument.test(before)) continue;
      if (symbol && /([\w$]+)\s*(?::\s*string\s*)?=\s*$/.exec(before)?.[1] !== symbol) continue;
      literals.add(match[2]!);
    }
  }
  if (!values.every(value => literals.has(value)))
    return { reason: "引用片段无法核对所述字符串，请核对原文或补充直接证据", values };
}

function evidenceMismatch(objective: string, conclusion: string, citations: Citation[]) {
  if (!citations.length) return "缺少已读取的引用";
  const filePattern = /(?:[\w.-]+\/)*[\w-]+(?:\.[\w-]+)*\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|java|cpp|cs|sql|md|json|ya?ml)(?![\w-]|\.\w)/gi;
  const paths = (objective.replaceAll("\\", "/").match(filePattern) ?? [])
    .filter(path => !/^(?:node|next|nuxt|vue|express|nest|react|three|d3)\.js$/i.test(path))
    .map(path => path.replace(/^\.\//, ""));
  const matches = (c: Citation, path: string) => c.path === path || (!path.includes("/") && c.path.endsWith("/" + path));
  for (const path of paths) {
    if (!citations.some(c => matches(c, path)))
      return "缺少目标文件 " + path + " 的引用";
  }
  const relevant = paths.length ? citations.filter(c => paths.some(path => matches(c, path))) : citations;
  const testOnly = !paths.length && /测试(?:用例的?|中(?:的)?)?(?:断言|期望值?|预期)|断言期望值/.test(objective);
  const direct = testOnly ? relevant.filter(c => c.kind === "test") : relevant;
  if (!direct.length) return "需要测试源码中的断言证据";
  return literalMismatch(objective, conclusion, direct);
}

export function coveragePlanningContext(question: string, previousGaps: string[]) {
  return normalizeContext({
    systemPrompt: "从用户的查证请求抽取每个独立的必答目标。比较问题保留双方，列举的分支、字段、条件和返回位置不要合并或遗漏。续查时只纳入用户这次要继续的未查项。保持原问题范围，不添加推测。只返回 JSON 字符串数组，2 至 8 项，每项最多 100 字。",
    tools: [],
    messages: [{ role: "user", timestamp: Date.now(), content: JSON.stringify({ question, previousGaps }) }],
  });
}

export function parseCoveragePlan(message: AssistantMessage): string[] | undefined {
  if (message.stopReason !== "stop") return;
  try {
    const value: unknown = JSON.parse(message.content.flatMap(part => part.type === "text" ? [part.text] : []).join(""));
    if (!Array.isArray(value) || value.length < 2 || value.length > maxTargets) return;
    if (!value.every(item => typeof item === "string" && item.trim() && item.trim().length <= 100)) return;
    const targets = (value as string[]).map(item => item.trim());
    if (new Set(targets.map(item => item.normalize("NFKC").toLowerCase())).size === targets.length) return targets;
  } catch {
    // An invalid plan cannot establish the required coverage.
  }
}

export class InvestigationCoverage {
  private readonly byTarget = new Map<number, Claim[]>();
  private readonly citations = new Map<string, Findings["citations"][number]>();
  private readonly gaps = new Set<string>();
  private readonly rejected = new Map<number, { reason: string; fingerprint: string }>();

  readonly targets: readonly string[];
  constructor(readonly plan: TaskPlan) {
    this.targets = plan.snapshot().steps.map(step => step.objective);
  }

  get pending() {
    return this.plan.unfinished.map(({ id, objective }) => ({ target: id, label: objective,
      ...(this.rejected.has(id) ? { missingEvidence: this.rejected.get(id)!.reason } : {}) }));
  }

  get unresolvedGaps() {
    return this.plan.unfinished.map(({ id, objective, reason }) =>
      unresolvedTargetPrefix + objective + "。阻碍：" + (reason ?? this.rejected.get(id)?.reason ?? "尚无足以核实该目标的源码结论。"));
  }

  checkpoint() {
    // Keep one representative claim per target and its cited locations.
    const entries = this.targets.flatMap((_, i) => {
      const claims = this.byTarget.get(i + 1) ?? [];
      const claim = claims.find(item => item.support === "supported") ?? claims[0];
      return claim ? [{ target: i + 1, claim }] : [];
    });
    const ids = [...new Set(entries.flatMap(({ claim }) => claim.evidenceIDs))];
    return {
      targets: [...this.targets],
      claimTargets: entries.map(({ target }) => target),
      findings: {
        claims: entries.map(({ claim }) => claim),
        citations: ids.map(id => this.citations.get(id)!),
        conclusion: "",
        gaps: [...this.gaps].slice(-10),
      },
      unresolvedGaps: this.unresolvedGaps,
    };
  }

  save(findings: Findings, claimTargets: number[], blocked: { target: number; reason: string }[], accepted?: Set<number>): Findings {
    for (const cite of findings.citations) this.citations.set(cite.evidenceID, cite);
    for (const gap of findings.gaps) this.gaps.add(gap);
    for (const [i, claim] of (findings.claims ?? []).entries()) {
      const target = claimTargets[i]!;
      if (claim.support === "supported") {
        const cites = claim.evidenceIDs.flatMap(id => this.citations.get(id) ?? []);
        const mismatch = evidenceMismatch(this.targets[target - 1]!, claim.conclusion, cites);
        if (mismatch) {
          // Compare rejected literal values independently of explanatory wording.
          const reason = typeof mismatch === "string" ? mismatch : mismatch.reason;
          const value = typeof mismatch === "string" ? claim.conclusion.trim() : mismatch.values;
          const fingerprint = JSON.stringify([reason, value, [...claim.evidenceIDs].sort()]);
          if (this.rejected.get(target)?.fingerprint === fingerprint)
            this.plan.update(target, "blocked", "重复提交相同结论和证据。" + reason);
          this.rejected.set(target, { reason, fingerprint });
          continue;
        }
        this.rejected.delete(target);
      }
      accepted?.add(target);
      const previous = this.byTarget.get(target) ?? [];
      const same = previous.some(item => item.conclusion === claim.conclusion && item.support === claim.support &&
        item.evidenceIDs.join() === claim.evidenceIDs.join());
      if (!same) this.byTarget.set(target, [...previous, claim]);
      this.plan.update(target, claim.support === "supported" && claim.evidenceIDs.length ? "completed" : "running");
    }
    for (const { target, reason } of blocked) this.plan.update(target, "blocked", reason);
    const claims = this.plan.snapshot().steps.flatMap(({ id, status }) => {
      const entries = this.byTarget.get(id) ?? [];
      return status === "completed" ? entries.filter(claim => claim.support === "supported") : entries;
    });
    const ids = [...new Set(claims.flatMap(({ evidenceIDs }) => evidenceIDs))];
    return {
      claims,
      citations: ids.map(id => this.citations.get(id)!),
      conclusion: claims.map(claim => claim.conclusion +
        (claim.evidenceIDs.length ? " [" + claim.evidenceIDs.join(", ") + "]" : "")).join("\n"),
      gaps: [...this.gaps],
    };
  }
}
