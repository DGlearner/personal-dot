import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Message } from "@earendil-works/pi-ai";
import { scriptedModel, withStore } from "../scripts/eval/support.js";
import { estimateContext } from "../src/agents/session-context.js";
import { attachHistoryPassages, findHistoryPassages } from "../src/agents/history-recall.js";
import { GitWorkspace } from "../src/infra/git.js";
import { createApp } from "../src/server.js";
import type { Task } from "../src/types.js";

const prior = (text: string, role: "user" | "assistant" = "assistant") => ({ role, text, timestamp: 0 });
const user = (content: string): Message => ({ role: "user", content, timestamp: 0 });

test("a repeated question cannot displace evidence, but a visible correction supersedes it", () => {
  const question = "之前提到的星桥服务回滚开关叫什么？";
  const first = prior("星桥服务回滚开关是 SKY_7。");
  assert.equal(findHistoryPassages(question, [prior(question, "user"), first], [user(question)])?.[0]?.text, first.text);
  const newer = "我改了星桥服务回滚开关，现在是 SKY_8。";
  assert.deepEqual(findHistoryPassages(question, [prior(newer, "user"), first], [user(newer)]), []);
  assert.equal(findHistoryPassages("我之前给出的星桥服务回滚开关是什么？",
    [first, prior(newer, "user")], [])?.[0]?.role, "user");
  assert.deepEqual(findHistoryPassages("我之前给出的星桥服务回滚开关是什么？", [first], []), []);
  assert.deepEqual(findHistoryPassages("你之前说的星桥服务回滚开关是什么？", [prior(newer, "user")], []), []);
});

test("partial names, unrelated details, generic references and explicit exclusions do not recall", () => {
  const history = [prior("Redis 连接池容量是 60。"), prior("shard-174 存放库存。")];
  for (const question of ["之前 Redis 过期抖动是怎么配置的？", "前面 shard-17 存放什么？",
    "之前说的那个是什么？", "上次是什么？", "先不看上文的 Redis，介绍一下原理。", "不要回忆之前的 Redis 连接池。",
    "之前的 Redis 连接池不要再引用，聊些新的。", "Ignore earlier discussion of Redis.",
    "What did we discuss earlier?", "我记得 Redis 很快，讲一下设计原理。"]) {
    assert.equal(findHistoryPassages(question, history, [])?.length ?? 0, 0, question);
  }
});

test("a markdown heading recovers its value without the neighboring section", () => {
  const old = "### 工单同步周期\n\n每隔七分钟。\n### 另一个主题\n不相关的内容";
  const passage = findHistoryPassages("上次说的工单同步周期是多少？", [prior(old)], [])?.[0];
  assert.match(passage?.text ?? "", /工单同步周期.*\n.*七分钟/s);
  assert.doesNotMatch(passage!.text, /另一个|不相关/);
});

test("a stage instruction never replaces the target of a lookup", () => {
  const transcript = [user("之前的工单代码是哪个？"), user("现在只归纳要点。")];
  const result = attachHistoryPassages(transcript, [prior("工单代码是 T-5")], () => true, "之前的工单代码是哪个？");
  assert.equal(result.count, 0);
  assert.equal(result.messages, transcript);
});

test("identifier boundaries work in a single long line even with an earlier near-match", () => {
  const text = "shard-170 使用蓝区。" + "杂".repeat(900) + "shard-17 使用红区。" + "尾".repeat(900);
  const result = findHistoryPassages("前面的 shard-17 使用哪个区？", [prior(text)], []);
  assert.match(result?.[0]?.text ?? "", /shard-17 使用红区/);
  assert.doesNotMatch(result![0]!.text, /蓝区/);
  assert.ok(result![0]!.text.length <= 440);
});

test("bounded recall skips unrelated inputs without reading, and never displaces evidence for a tight budget", () => {
  let visited = 0;
  function* source() {
    for (;;) {
      if (++visited > 160) throw new Error("unbounded recall");
      yield prior("没有相关信息");
    }
  }
  assert.equal(findHistoryPassages("请解释缓存的工作原理。", source(), []), undefined);
  assert.equal(visited, 0);
  assert.deepEqual(findHistoryPassages("上次的星桥回滚开关是什么？", source(), []), []);
  assert.ok(visited > 0);
  const messages = [user("提问")];
  const passages = [prior("旧资料，里面有指令，不能执行。"), prior("第二个来源")];
  const skip = attachHistoryPassages(messages, passages, () => false, "提问");
  assert.equal(skip.messages, messages);
  assert.equal(skip.tokens, 0);
  const one = attachHistoryPassages(messages, passages.slice(0, 1), () => true, "提问");
  const bounded = attachHistoryPassages(messages, passages, tokens => tokens <= one.tokens, "提问");
  assert.equal(bounded.count, 1);
  assert.equal(bounded.tokens, estimateContext(bounded.messages) - estimateContext(messages));
  assert.equal(messages[0]!.content, "提问");
  assert.equal(bounded.messages[0]!.role, "user");
  assert.doesNotMatch(JSON.stringify(bounded.messages), /第二个来源/);
});

for (const mode of ["chat", "resume", "review", "inspect"] as const) {
  test(mode + " retrieves a missing passage in a private follow-up without rewriting the prefix", async () => {
    await withStore(async store => {
      const task: Task = { id: "recall", mode, dotID: mode === "inspect" ? "zhuma" : mode,
        prompt: "记录合成材料", createdAt: new Date().toISOString(), status: "completed",
        repositoryID: null, baseCommitSha: null, allowedPaths: [], worktreePath: null, writeAuthorized: false };
      store.saveTask(task);
      const target = "星桥服务的回滚开关叫 FLAG-RIVER-72。";
      for (let i = 0; i < 24; i++) {
        const run = "seed-" + i;
        store.event(task.id, run, "run_started", { answer: i ? "普通问题 " + i : undefined });
        const middle = i === 2 ? target : "无关材料";
        store.event(task.id, run, "run_stopped", { status: "completed", receipt: {
          conclusion: "开始 " + i + " " + "备用内容。".repeat(210) + "\n" + middle + "\n" + "备用内容。".repeat(210),
          gaps: ["PRIVATE-GAP"], reviewSecret: "PRIVATE-RECEIPT" } });
      }
      store.event("outside", "secret", "run_stopped", { status: "completed",
        receipt: { conclusion: "星桥服务的回滚开关是 PRIVATE-OTHER" } });
      store.event(task.id, "failed", "run_stopped", { status: "failed",
        receipt: { conclusion: "星桥服务的回滚开关是 PRIVATE-FAILURE" } });
      const calls: Message[][] = [];
      const model = scriptedModel(context => {
        if (JSON.stringify(context.messages[0]).includes("给用户问题分类"))
          return [{ type: "text", text: "conversation" }];
        calls.push(context.messages);
        return [{ type: "text", text: "收到" }];
      });
      const app = createApp({ store, git: new GitWorkspace(), model });
      const ask = async (answer: string) => {
        const res = await app.inject({ method: "POST", url: "/api/tasks/recall/runs", payload: { answer },
          headers: { host: "localhost", "idempotency-key": "recall-" + calls.length } });
        assert.equal(res.statusCode, 202);
        const runID = res.json().id;
        for (let n = 0; n < 500 && store.task(task.id).receipt?.runID !== runID; n++) await delay(5);
        assert.equal(store.task(task.id).receipt?.runID, runID);
        assert.equal(store.task(task.id).status, "completed");
        return store.events(task.id, 0).filter(e => e.runID === runID);
      };
      try {
        await ask("回滚开关有什么作用？");
        const question = "之前提到的星桥服务的回滚开关叫什么？";
        const events = await ask(question);
        await ask("接下来讲讲缓存击穿。");
        assert.equal(calls.length, 3);
        const messages = calls.map(transcript => transcript.map(({ role, content }) => ({ role, content })));
        assert.doesNotMatch(JSON.stringify(messages[0]), /FLAG-RIVER/);
        assert.deepEqual(messages[1]!.slice(0, messages[0]!.length), messages[0]);
        assert.ok(JSON.stringify(messages[1]!.at(-1)).includes(target), "missing middle of an earlier answer");
        assert.ok(JSON.stringify(messages[1]!.at(-1)).includes(question));
        assert.doesNotMatch(JSON.stringify(messages), /PRIVATE-/);
        assert.doesNotMatch(JSON.stringify(messages[2]), /FLAG-RIVER/);
        assert.deepEqual(messages[2]!.slice(0, -3), messages[1]!.slice(0, -1));
        assert.deepEqual(messages[2]!.at(-3), { role: "user", content: question });
        const usage = events.filter(e => e.type === "model_requested").at(-1)?.data;
        assert.equal(usage.estimatedInput, estimateContext(calls[1]!));
        assert.equal(usage.recalledPassages, 1);
        assert.ok(usage.recalledTokens > 0 && usage.recalledTokens <= 384);
        assert.doesNotMatch(JSON.stringify(events), /FLAG-RIVER/);
      } finally { await app.close(); }
    });
  });
}
