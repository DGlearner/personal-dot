import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { demoRepo } from "../scripts/demo-repo.js";
import { checkpointKind, recheckCheckpoint, type InvestigationCheckpoint } from "../src/agents/zhuma/checkpoint.js";
import { zhuma } from "../src/agents/zhuma/index.js";
import { explicitInvestigationTargets, InvestigationCoverage } from "../src/agents/zhuma/coverage.js";
import { citeRead } from "../src/agents/zhuma/tools/read-repo-lines.js";
import { TaskPlan } from "../src/agents/task-plan.js";
import { Store } from "../src/infra/db.js";
import { GitWorkspace } from "../src/infra/git.js";
import type { Citation, Run, Task } from "../src/types.js";

const objectives = ["入口如何接收请求", "请求缓存", "任务调度", "数据持久化", "异常恢复"];
async function prepare(items: string[], fixture?: { store: Store; path: string; sha: string }) {
  const store = fixture?.store ?? new Store(":memory:");
  const task: Task = { id: "t", mode: "inspect", dotID: "zhuma", status: "created", createdAt: new Date().toISOString(),
    repositoryID: "repo", baseCommitSha: fixture?.sha ?? "a".repeat(40), allowedPaths: [], worktreePath: null, writeAuthorized: false,
    prompt: "请逐项核对项目源码：\n" + items.map((s,i) => (i + 1) + ". " + s).join("\n") };
  const run: Run = { id: "r", taskID: task.id, status: "planning", createdAt: task.createdAt, configuration: "offline" };
  store.saveTask({ ...task, runID: run.id, status: "planning" });
  store.put("repository", { id: "repo", path: fixture?.path ?? ".", name: "Demo", defaultRef: "HEAD" });
  let calls = 0;
  let plan: TaskPlan | undefined;
  try {
    const result = await zhuma.prepare({ task, run, store, git: new GitWorkspace(), event() {},
      signal: new AbortController().signal, createPlan(labels) { return plan = new TaskPlan(labels); },
      requestModel: async () => { calls++; throw new Error("Planner unavailable"); } });
    return { calls, plan, result };
  } finally { if (!fixture) store.close(); }
}

test("string checks reject unrelated literals, keep valid targets and recheck evidence on resume", async t => {
  const root = await mkdtemp(join(tmpdir(), "zhuma-literals-"));
  const store = new Store(":memory:");
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const path = demoRepo(root);
  const git = new GitWorkspace(root);
  const sha = await git.resolveCommit({ path }, "HEAD");
  const items = ["answer.mjs 导出的 answer 字符串是什么？", "answer.test.mjs 的测试断言期望什么字符串？"];
  const { plan, result } = await prepare(items, { store, path, sha });
  assert.ok("tools" in result);
  async function call(name: string, args: object) {
    const tool = "tools" in result && result.tools.find(item => item.name === name);
    assert.ok(tool);
    const part = (await tool.execute(name, args)).content[0]!;
    assert.equal(part.type, "text");
    return JSON.parse(part.text);
  }
  const read = (path: string) => call("read_repo_lines", { path, startLine: 1, endLine: 10 });
  const a = await read("answer.mjs"), b = await read("answer.test.mjs");
  const first = { target: 1, conclusion: '导出值为 "TODO personal-dot fixture"', support: "supported", evidenceIDs: [a.evidenceID] };
  const second = { target: 2, conclusion: '期望值为 "answer has been updated"', support: "supported", evidenceIDs: [b.evidenceID] };
  const save = (...claims: object[]) => call("record_evidence", { claims, gaps: [] });
  const partial = await save(first, second);
  assert.deepEqual(plan?.unfinished.map(step => step.id), [2]);
  assert.match(partial.pendingTargets[0].missingEvidence, /字符串/);
  assert.deepEqual(partial.acceptedTargets, [1]);
  assert.doesNotMatch(result.receipt("").conclusion, /answer has been updated/);
  const failure = result.policy?.failure?.("MODEL_FAILED", "");
  assert.match(failure!.receipt.conclusion, /TODO personal-dot fixture/);
  for (const conclusion of ['期望 "TODO personal-dot fixture"', '期望 "Verified"', '期望 "wrong"', '已核实']) {
    const invalid = await save({ ...second, conclusion, evidenceIDs: [a.evidenceID, b.evidenceID] });
    assert.equal(invalid.saved, false);
    assert.equal(result.shouldEnd(), false);
  }
  const corrected = await save({ ...second, conclusion: "期望值为“Verified personal-dot fixture”，实际值为“TODO personal-dot fixture”。" });
  assert.deepEqual(corrected.pendingTargets, []);
  assert.equal(result.shouldEnd(), true);
  const saved = store.require<InvestigationCheckpoint>(checkpointKind, "t");
  assert.doesNotMatch(JSON.stringify(saved), /export const|node:assert|answer has been updated/);
  const repo = { id: "repo", path, name: "Demo", defaultRef: "HEAD" };
  const snapshot = saved.coverage!;
  const restore = () => new InvestigationCoverage(new TaskPlan(snapshot.targets)).save(snapshot.findings, snapshot.claimTargets, []);
  assert.equal(restore().claims?.length, 0);
  assert.ok(await recheckCheckpoint(saved, repo, git, new AbortController().signal));
  assert.equal(restore().claims?.length, 2);
  snapshot.findings.claims![0]!.conclusion = '导出值为 "corrupted"';
  assert.equal(restore().claims?.length, 1);
});

test("assertion checks distinguish test names, actual values and expected values", () => {
  const observed = new Map<string, Citation>();
  const { evidenceID } = citeRead({ path: "answer.test.mjs", startLine: 1, endLine: 1, commitSha: "a",
    contentDigest: "b", text: 'test("title", () => assert.equal(answer, "expected"));' }, observed);
  const cases = [
    ['测试 "title" 期望值为 "expected"，实际值为 "actual"', true],
    ['测试 "title" 调用 assert.equal(answer, "expected")', true],
    ['期望值为 "wrong"，实际值为 "expected"', false],
    ['期望值为 "title"', false],
    ['期望值为 "wrong" 或 "expected"', false],
  ] as const;
  for (const [conclusion, expected] of cases) {
    const plan = new TaskPlan(["测试断言期望什么字符串"]);
    const coverage = new InvestigationCoverage(plan);
    const submit = () => coverage.save({ conclusion, gaps: [], citations: [...observed.values()],
      claims: [{ id: "x", conclusion, support: "supported", evidenceIDs: [evidenceID] }] }, [1], []);
    submit();
    assert.equal(plan.completed, expected, conclusion);
    if (!expected) {
      assert.equal(plan.stalled, false);
      submit();
      assert.equal(plan.stalled, true, "重复提交相同证据和错误值应暂停");
    }
  }
});

test("explicit repository checklist preserves all five goals without routing or planning calls", async () => {
  const { calls, plan } = await prepare(objectives);
  assert.deepEqual(plan?.unfinished.map(step => step.objective), objectives);
  assert.equal(calls, 0);
});

test("rewording the same wrong literal stalls only when the evidence has not changed", () => {
  const plan = new TaskPlan(["测试断言期望什么字符串"]);
  const coverage = new InvestigationCoverage(plan);
  const refs = new Map<string, Citation>();
  function submit(line: number, conclusion: string) {
    const { evidenceID } = citeRead({ path: "example.test.ts", startLine: line, endLine: line,
      commitSha: "a", contentDigest: "b", text: 'assert.equal(name, "correct")' }, refs);
    coverage.save({ conclusion, gaps: [], citations: [...refs.values()],
      claims: [{ id: "x", conclusion, support: "supported", evidenceIDs: [evidenceID] }] }, [1], []);
  }
  submit(1, '期望值为 "bad"');
  submit(2, '再次确认，期望值为 "bad"');
  assert.equal(plan.stalled, false);
  submit(2, '再次确认，期望值为 "other"');
  assert.equal(plan.stalled, false);
  submit(2, '测试预期是“other”。');
  assert.equal(plan.stalled, true);
  submit(2, '实际期望值为 "correct"');
  assert.equal(plan.completed, true);
});

test("oversized explicit lists ask for a split instead of dropping the ninth item", async () => {
  const { calls, result } = await prepare(Array.from({length: 9}, (_, i) => "目标 " + i));
  assert.ok("status" in result && result.status === "awaiting_user");
  assert.match(result.receipt.conclusion, /9.*8/);
  assert.equal(calls, 0);
});

test("an explicit plan cannot silently lose an overlong item or absorb example lists", () => {
  const numbered = "1. " + "长".repeat(101) + "\n2. 入口";
  assert.match(explicitInvestigationTargets("逐项核对仓库源码\n" + numbered)?.gap ?? "", /100/);
  assert.equal(explicitInvestigationTargets("举例说明如何核对源码\n" + numbered), undefined);
  assert.equal(explicitInvestigationTargets("核对项目代码\n1. 入口\n2. 缓存\n再给出改进方案"), undefined);
  assert.deepEqual(explicitInvestigationTargets("分别核对仓库源码：入口、缓存")?.targets, ["入口", "缓存"]);
});

test("framework names and string transformations are descriptive, spec files are test evidence", () => {
  const plan = new TaskPlan(["Node.js 如何启动服务", "字符串值如何传递", "测试断言期望什么字符串"]);
  const coverage = new InvestigationCoverage(plan);
  const observed = new Map<string, Citation>();
  const cite = (path: string, text: string) => citeRead({ path, text, commitSha: "a", contentDigest: "b",
    startLine: 1, endLine: 1 }, observed).evidenceID;
  const source = cite("server.ts", "app.listen(config.port)");
  const spec = cite("server.spec.ts", 'expect(name).toBe("demo")');
  coverage.save({ conclusion: "", gaps: [], citations: [...observed.values()],
    claims: ["监听服务端口", "从配置读取并传入", '期望 "demo"'].map((conclusion, i) =>
      ({ conclusion, id: String(i), support: "supported", evidenceIDs: [i === 2 ? spec : source] })) }, [1, 2, 3], []);
  assert.deepEqual(coverage.unresolvedGaps, []);
});

test("a real but unrelated citation leaves its target open and can be corrected", () => {
  const plan = new TaskPlan(["src/submit.ts 的入口", "测试断言期望什么值"]);
  const coverage = new InvestigationCoverage(plan);
  const cite = (id: string, path: string, kind: Citation["kind"]): Citation => ({
    evidenceID: id, path, kind, startLine: 1, endLine: 3, commitSha: "a", contentDigest: "b",
  });
  const submit = cite("ok", "src/submit.ts", "implementation");
  const other = cite("other", "lib/submit.ts", "implementation");
  const test = cite("test", "tests/submit.test.ts", "test");
  function record(first: Citation, second: Citation) {
    return coverage.save({ conclusion: "", citations: [first, second], gaps: [],
      claims: [first, second].map((c, index) => ({ id: String(index), conclusion: c.path, support: "supported",
        evidenceIDs: [c.evidenceID] })) }, [1, 2], []);
  }
  const invalid = record(other, submit);
  assert.equal(plan.completed, false);
  assert.equal(invalid.claims?.some(c => c.support === "supported"), false);
  assert.match(coverage.unresolvedGaps.join(" "), /src\/submit.ts.*测试/);
  const valid = record(submit, test);
  assert.equal(plan.completed, true);
  assert.deepEqual(valid.citations.map(c => c.evidenceID), ["ok", "test"]);
  assert.deepEqual(coverage.unresolvedGaps, []);
});
