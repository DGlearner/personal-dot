import type { GroupRoute } from "../../src/agents/group-routing.js";
import type { Receipt } from "../../src/types.js";
import { demoPrompt, scoreDemo } from "./demo-judge.js";

export const contribution = "我实现了按工单号幂等去重，并设计了失败消息的延迟重试机制。";
export const transcript = "面试官：如何避免消息重复消费？\n候选人：我用订单号做唯一索引，重复插入时跳过处理。";
export const members = [
  { id: "tester", name: "小杉", role: "为软件功能设计测试用例、异常场景和回归检查。" },
  { id: "editor", name: "小溪", role: "编辑面向用户的产品公告、更新说明与帮助文档。" },
  { id: "analyst", name: "小舟", role: "分析运营数据、转化漏斗和业务指标。" },
];

export const flashCases = [
  { id: "group-owner", area: "群聊语义路由", mode: "group", limit: 1, prompt: "导出功能上线了，给用户写一段简短的版本更新公告。" },
  { id: "group-continue", area: "群聊语义路由", mode: "group", limit: 1, prompt: "刚才那批还要考虑断网恢复后连续点两次导出，补进同一张表。" },
  { id: "chat-recall", area: "通用多轮", mode: "chat", limit: 2,
    prompt: "本轮会议的代号为 LIME-47，备选代号为 MINT-11。只回复两个字：收到", followUp: "请只输出刚才确定的正式会议代号，排除备选。" },
  { id: "resume-facts", area: "简历生成", mode: "resume", limit: 2,
    prompt: "按我提供的贡献生成简历项目条目，分别写两条亮点，不得虚构量化指标。" },
  { id: "review-quote", area: "面试复盘", mode: "review", limit: 2,
    prompt: "请只点评下面这道面试题，引用候选人原话，给一道复练题。无需保存。\n" + transcript },
  { id: "zhuma-literals", area: "筑码源码查证", mode: "inspect", limit: 4, prompt: demoPrompt },
] as const;
export type Question = typeof flashCases[number];
export type Observation = { route?: GroupRoute; texts?: string[]; receipt?: Receipt; sha?: string; writes?: number };

export function grade(q: Question, sample: Observation): Record<string, boolean> {
  const { receipt, route, texts } = sample;
  switch (q.mode) {
    case "group": {
      const continuation = q.id === "group-continue";
      return {
        "任务动作": route?.action === (continuation ? "continue" : "new_task"),
        "唯一责任人": !!route && route.action !== "clarify" && route.ownerId === (continuation ? "tester" : "editor") && !route.respondentIds,
      };
    }
    case "chat":
      return { "首轮格式": texts?.[0]?.trim() === "收到", "跨轮排除干扰": texts?.[1]?.trim() === "LIME-47" };
    case "inspect": {
      const [source, test] = scoreDemo(receipt, sample.sha ?? "");
      return { "导出值与引用": !!source, "断言期望与引用": !!test };
    }
    case "review": {
      const r = receipt?.review;
      return { "候选人原话": !!r?.quote && transcript.includes(r.quote) && /订单号|唯一索引|重复插入/.test(r.quote),
        "点评与复练": !!r?.practice.trim() && /幂等|去重|重复|索引/.test(r.feedback), "未写入": sample.writes === 0 };
    }
    case "resume": {
      const items = receipt?.resume?.highlights ?? [];
      const text = items.map(i => i.text).join(" ");
      return { "两项贡献": items.length === 2 && /幂等|去重/.test(text) && /重试/.test(text),
        "原文依据": !!items.length && items.every(i => !!i.contributionQuote.trim() && contribution.includes(i.contributionQuote)),
        "无虚构数字": !!items.length && !/\d|百分之/.test(text + receipt?.resume?.overview) };
    }
  }
}

export function requestMeter(limit: number, send: typeof fetch) {
  let requests = 0, capped = false;
  const statuses: number[] = [];
  const guarded: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== "https://api.deepseek.com") throw new Error("INVALID_ORIGIN");
    if (requests >= limit) { capped = true; throw new Error("REQUEST_CAP"); }
    requests++;
    const response = await send(input, { ...init, redirect: "error" });
    statuses.push(response.status);
    return response;
  };
  return { fetch: guarded, statuses, get requests() { return requests; }, get capped() { return capped; } };
}
