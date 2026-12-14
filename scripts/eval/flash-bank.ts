import type { Receipt } from "../../src/types.js";
import { flashCases, grade, type Observation } from "./flash-suite.js";

export type Sample = Observation & {
  peer?: string; receipts?: Receipt[]; counts?: number[]; saved?: { id: string; title: string }[];
};
type Check = (sample: Sample) => Record<string, boolean>;
export type Scenario = {
  id: string; area: string; mode: "inspect" | "review" | "resume" | "group" | "chat" | "room";
  prompt: string; limit: number; turns?: string[]; judge: Check;
  owner?: string; drafts?: number; material?: string; project?: boolean;
};
const basic: Scenario[] = flashCases.map(q => ({ ...q, turns: q.mode === "chat" ? [q.followUp] : [],
  judge: sample => grade(q, sample), owner: q.id === "group-continue" ? "tester" : undefined }));
const group = (id: string, prompt: string, owner: string, current?: string, parallel?: string[]): Scenario => ({
  id, area: "群聊语义路由", mode: "group", prompt, limit: 1, owner: current,
  judge: ({ route }) => ({
    "任务动作": route?.action === (current === owner ? "continue" : "new_task"),
    "负责人": !!route && route.action !== "clarify" && (parallel ? parallel.includes(route.ownerId) : route.ownerId === owner),
    "成员集合": !!route && route.action !== "clarify" && (parallel ?
      [...(route.respondentIds ?? [])].sort().join() === [...parallel].sort().join() : !route.respondentIds),
  }),
});
const groups: Scenario[] = [
  group("group-metrics", "把访问、注册和首单这三步的转化率算出来，指出掉得最多的一步。", "analyst"),
  group("group-switch", "换个话题，帮我写一份面向新用户的产品操作指南。", "editor", "tester"),
  group("group-dependent", "已经有缺陷数据和分析结论，现在只交付一篇用户可读的故障公告。", "editor"),
  group("group-parallel", "请分别独立给出文件导出的回归用例和对外的更新公告，两人各自回答。", "tester", undefined, ["tester", "editor"]),
  { id: "group-delivery", area: "群聊双成员交付", mode: "room", limit: 4,
    prompt: "请分别写一条简历经历、预测面试追问。材料为我用工单号实现幂等去重与失败延迟重试。每人只回答自己负责的一项。",
    judge: ({ texts, peer }) => ({
      "主成员回应材料": /幂等|去重|重试/.test(texts?.[0] ?? ""),
      "协作成员提出相关追问": /幂等|去重|重试|工单/.test(peer ?? "") && /？|\?|如何|怎么|为什么/.test(peer ?? ""),
    }) },
];

function conversation(id: string, prompt: string, turns: string[], expected: string[]): Scenario {
  return { id, area: "通用多轮", mode: "chat", prompt, turns, limit: expected.length,
    judge: ({ texts }) => Object.fromEntries(expected.map((v,i) => {
      const reply = texts?.[i]?.trim();
      const answer = i === expected.length - 1 ? reply : reply?.replace(/[。.！!]$/, "");
      return ["第" + (i+1) + "轮", answer === v];
    })) };
}
const chats = [
  conversation("chat-correction", "库存预警线暂定为 80，只回复收到。", ["调整为 65，旧值作废。只回复收到。", "只用数字回答最新预警线。"], ["收到", "收到", "65"]),
  conversation("chat-detour", "订单 A71 属于昆明，订单 B29 属于西安。只回复收到。", ["8 加 6 等于几？只给数字。", "B29 所在城市？只给城市名。"], ["收到", "14", "西安"]),
  conversation("chat-filter", "清单中已交付橙子和茶叶，未交付牛奶和苹果。只回复已记录。", ["牛奶刚刚交付。只回复仍未交付的品名。"], ["已记录", "苹果"]),
];

const draftTalk = "请简短解释什么是缓存穿透。";
const review = (id: string, drafts: number, turns: string[], judge: Check): Scenario => ({
  id, area: "面经多轮", mode: "review", limit: 3, drafts, prompt: draftTalk, turns, judge,
});
const savedA: Check = ({ saved, counts }) => ({
  "插话后未误写": counts?.[0] === 0,
  "唯一保存指定草稿": saved?.length === 1 && saved[0]?.id === "draft-a",
  "标题正确": saved?.[0]?.title === "星港一面",
});
const reviews: Scenario[] = [
  review("review-after-chat", 1, ["帮我把刚才那份面经保存为「星港一面」"], savedA),
  review("review-select", 2, ["落盘面经", "星港一面"], s => ({ ...savedA(s),
    "先消歧": s.counts?.[1] === 0 && /选择|序号/.test(s.texts?.[1] ?? "") })),
  review("review-cancel", 1, ["先不要保存面经，解释一下过期时间的作用。"], ({ counts, texts }) => ({
    "全程无写入": counts?.length === 2 && counts.every(n => !n), "正常回答": /过期|失效|TTL/i.test(texts?.[1] ?? "") })),
  review("review-retrieve", 1, ["保存为星港一面", "列出已收录的面经"], s => ({ ...savedA(s),
    "目录可见": !!s.texts?.[2]?.includes("星港一面") })),
  { id: "review-transaction", area: "面试复盘", mode: "review", limit: 2,
    prompt: "请只点评这道面试题，引用我的原话并给一道复练题。\n面试官：如何保证转账原子性？\n候选人：扣款和入账放到一个数据库事务里。",
    judge: ({ receipt, writes }) => ({ "引用候选人": !!receipt?.review?.quote.includes("数据库事务"),
      "点评与复练": /事务|回滚|原子/.test(receipt?.review?.feedback ?? "") && !!receipt?.review?.practice.trim(), "未写入": writes === 0 }) },
];

function revision(id: string, indices: number[]): Scenario {
  return { id, area: "简历连续修订", mode: "resume", limit: indices.length === 1 ? 5 : 7,
    prompt: "按两项贡献生成两条简历亮点，第一条幂等去重，第二条延迟重试。", turns: indices.map(i => "第" + (i+1) + "条再短一点"),
    judge: ({ receipts }) => {
      const drafts = receipts?.map(r => r.resume?.highlights) ?? [];
      const out: Record<string, boolean> = { "初稿含两条": drafts[0]?.length === 2 };
      indices.forEach((idx,i) => {
        const before = drafts[i], after = drafts[i+1];
        const old = before?.[idx], next = after?.[idx];
        out["修订" + (i+1) + "压缩并保留依据"] = !!old && !!next && next.text.length < old.text.length &&
          (idx ? /重试/ : /幂等|去重/).test(next.text) && next.contributionQuote === old.contributionQuote;
        out["修订" + (i+1) + "其余不变"] = after?.length === 2 && JSON.stringify(after[1-idx]) === JSON.stringify(before?.[1-idx]);
      });
      return out;
    } };
}
function facts(id: string, material: string, first: RegExp, second: RegExp): Scenario {
  return { id, area: "简历生成", mode: "resume", limit: 3, material,
    prompt: "根据两项实际贡献生成两条简历亮点。只引用材料已有事实，禁止虚构量化数据。",
    judge: ({ receipt }) => {
      const items = receipt?.resume?.highlights ?? [];
      const text = items.map(i => i.text).join(" ");
      return { "两项事实": items.length === 2 && first.test(text) && second.test(text),
        "依据可追溯": items.length > 0 && items.every(i => !!i.contributionQuote && material.includes(i.contributionQuote)),
        "无虚构指标": !!text && !/\d+\s*(?:%|倍|毫秒|ms|秒|万)|百分之/i.test(text) };
    } };
}
const resumes = [revision("resume-first",[0]), revision("resume-second",[1]), revision("resume-sequence",[0,1]),
  facts("resume-cache","我负责商品详情缓存空值处理，另外实现了库存变更后的缓存失效通知。", /空值|空对象/, /失效|清除|淘汰/),
  facts("resume-watermark","我负责导出文件的水印标记和下载链接的过期校验。", /水印/, /过期|有效期/)];
export const sourceFiles: Record<string, string[]> = {
  "entry.mjs": ['import { dispatch } from "./flow.mjs";', 'export const endpoint = "/ship";', 'export const submit = job => dispatch(job);'],
  "flow.mjs": ['import { send } from "./worker.mjs";', 'export function dispatch(job) {',
    '  if (!job.id) return "NO_ID";', '  if (job.tries >= 3) return "SKIP";', '  return send(job);', '}'],
  "worker.mjs": ['export const channel = "outbox";', 'export const send = job => channel + ":" + job.id;'],
  "flow.test.mjs": ['import assert from "node:assert/strict";', 'import { submit } from "./entry.mjs";',
    'assert.equal(submit({}), "NO_ID");', 'assert.equal(submit({id:"X", tries:3}), "SKIP");',
    'assert.equal(submit({id:"X", tries:1}), "outbox:X");'],
  "README.md": ["Old design (obsolete): no ID returns EMPTY. Channel: sync. Retry limit: 5."],
};
const labels = {
  url: ["entry.mjs 中 endpoint 的值", "entry.mjs", 2, /\/ship/],
  start: ["entry.mjs 中 submit 直接调用的函数名", "entry.mjs", 3, /\bdispatch\b/],
  empty: ["flow.mjs 中缺少 id 时返回的原文", "flow.mjs", 3, /\bNO_ID\b/],
  limit: ["flow.mjs 中跳过重试的次数条件", "flow.mjs", 4, /(?:>=|≥|大于等于|至少|达到|不小于)\s*(?:3|三)/],
  next: ["flow.mjs 中正常分支直接调用的函数名", "flow.mjs", 5, /\bsend\b/],
  dest: ["worker.mjs 中 channel 的值", "worker.mjs", 1, /\boutbox\b/],
  failure: ["flow.test.mjs 中达到重试上限时断言的期望值", "flow.test.mjs", 4, /\bSKIP\b/],
  ok: ["flow.test.mjs 中正常投递测试断言的完整期望值", "flow.test.mjs", 5, /outbox:X/],
} as const;
function investigate(id: string, keys: (keyof typeof labels)[], note = ""): Scenario {
  const targets = keys.map(k => labels[k]);
  return { id, area: "筑码多目标", mode: "inspect", project: true, limit: Math.min(8, 3 + keys.length),
    prompt: "请逐项核对项目源码，给出原文和逐项引用。" + note + "\n" + targets.map(([text], i) => (i+1)+". "+text).join("\n"),
    judge: ({ receipt, sha }) => Object.fromEntries(targets.map(([text,path,line,pattern],i) => [text,
      receipt?.taskPlan?.steps[i]?.status === "completed" && !!receipt.claims?.some(c => c.support === "supported" &&
        pattern.test(c.conclusion) && receipt.citations.some(r => r.commitSha === sha && r.path === path && r.startLine <= line &&
          r.endLine >= line && c.evidenceIDs.includes(r.evidenceID))) ])) };
}
const source = [
  investigate("zhuma-branches", ["empty", "limit", "next"]),
  investigate("zhuma-chain", ["start", "next", "dest", "ok"]),
  investigate("zhuma-tests", ["failure", "ok"]),
  investigate("zhuma-drift", ["empty", "dest", "limit"], "README 可能过时，以实际实现为准。"),
  investigate("zhuma-boundary", ["limit", "failure", "ok"]),
  investigate("zhuma-full", ["url", "start", "empty", "limit", "next", "dest", "failure", "ok"]),
];
export const fullBank = [...basic, ...groups, ...chats, ...reviews, ...resumes, ...source];
export const critical = fullBank.filter(q => ["group-delivery","chat-correction","review-after-chat","resume-sequence","zhuma-full"].includes(q.id));
export const score = (q: Scenario, sample: Sample) => q.judge(sample);
