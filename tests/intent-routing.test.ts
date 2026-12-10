import assert from "node:assert/strict";
import { test } from "node:test";
import { routeGroupMessage, type GroupRoute } from "../src/agents/group-routing.js";
import { interviewReview } from "../src/agents/interview-review/index.js";
import { resume } from "../src/agents/resume/index.js";
import type { RunContext } from "../src/agents/definition.js";
import { Store } from "../src/infra/db.js";

const members = [
  { id: "resume", name: "简历", role: "撰写简历" },
  { id: "review", name: "复盘", role: "复盘面试" },
  { id: "zhuma", name: "筑码", role: "源码查证" },
];
const active = { ownerId: "resume", status: "completed", topic: "项目经历", recent: [] };
const material = {
  projectName: "任务队列", target: "后端工程师", contribution: "实现了重试去重",
};
const transcript = "面试官：缓存击穿怎么处理？候选人：用互斥锁合并回源。";

type RouteCase =
  | { area: "group"; name: string; input: string; expected: GroupRoute; noCurrent?: boolean }
  | { area: "review" | "resume"; name: string; input: string; expected: string;
      previous?: string; withMaterial?: boolean };

const cases: RouteCase[] = [
  { area: "group", name: "普通问候", input: "大家好", noCurrent: true,
    expected: { action: "new_task", ownerId: "resume" } },
  { area: "group", name: "沿用原负责人", input: "把第二条再压短一点",
    expected: { action: "continue", ownerId: "resume" } },
  { area: "group", name: "切换到面试追问", input: "面试官看到这条重试经历会怎么追问",
    expected: { action: "new_task", ownerId: "review" } },
  { area: "group", name: "换话题优先于回指", input: "换个话题，继续查源码",
    expected: { action: "new_task", ownerId: "zhuma" } },
  { area: "group", name: "先查证再写只走简历负责人", input: "核实代码实现再写成简历项目经历",
    expected: { action: "new_task", ownerId: "resume" } },
  { area: "group", name: "没有足够信息选负责人", input: "这个帮我看看",
    expected: { action: "clarify" } },
  { area: "review", name: "面试知识咨询", input: "面试里怎么准备缓存相关问题？", expected: "chat" },
  { area: "review", name: "普通知识追问", input: "那缓存穿透呢？", previous: "缓存击穿是什么？", expected: "chat" },
  { area: "review", name: "手头没有材料时明确要求出稿", input: "生成一份面试复盘报告", expected: "needs-transcript" },
  { area: "review", name: "粘贴原文进入拆分", input: transcript, expected: "breakdown" },
  { area: "review", name: "仅提到保存而且明确拒绝", input: "先不要保存面经", expected: "chat" },
  { area: "review", name: "显式切换到另一场面试", input: "另一场面试", expected: "new-transcript" },
  { area: "resume", name: "咨询怎么写", input: "这段经历在简历里怎么写得更好？", expected: "chat" },
  { area: "resume", name: "缺材料时明确要求生成", input: "请生成一份简历项目经历", expected: "questionnaire" },
  { area: "resume", name: "有材料时明确要求生成", input: "请生成一份简历项目经历", withMaterial: true, expected: "draft" },
  { area: "resume", name: "有材料也尊重否定", input: "先不要写简历，讲一下项目背景", withMaterial: true, expected: "chat" },
  { area: "resume", name: "短追问继承本会话材料", input: "把这段精简一点", withMaterial: true, expected: "draft" },
  { area: "resume", name: "切题后普通咨询", input: "幂等键是什么？", withMaterial: true, expected: "chat" },
  { area: "resume", name: "面试准备优先于简历出稿", input: "根据这份简历预测面试追问，并生成简历项目经历",
    withMaterial: true, expected: "interview-prep" },
];

for (const fixture of cases) {
  test(`意图路由 / ${fixture.area} / ${fixture.name}`, async () => {
    if (fixture.area === "group") {
      assert.deepEqual(await routeGroupMessage(fixture.input, members, fixture.noCurrent ? undefined : active), fixture.expected);
      return;
    }
    const store = new Store(":memory:");
    try {
      let ranBreakdown = false;
      const context: RunContext = {
        task: {
          id: "fixture-task", mode: fixture.area, dotID: fixture.area,
          status: "completed", prompt: fixture.previous ?? "你好",
          ...(fixture.withMaterial ? { resumeInput: material } : {}),
        } as RunContext["task"],
        run: { id: "fixture-run" } as RunContext["run"],
        answer: fixture.input, store,
        git: undefined as never,
        signal: new AbortController().signal, event() {},
        async runWorkflow(_name, work) {
          ranBreakdown = true;
          return work({ signal: context.signal, contextLimit: 2400, canRequest: () => false,
            usage: { source: "fixture", requests: 0, reportedRequests: 0, input: 0, output: 0,
              cacheRead: 0, cacheWrite: 0, totalTokens: 0 } });
        },
      };
      const result = await (fixture.area === "review" ? interviewReview : resume).prepare(context);
      const route = "status" in result
        ? ranBreakdown ? "breakdown" : result.receipt.reviewStartNew ? "new-transcript" : "needs-transcript"
        : result.tools.some(({ name }) => name === "request_resume_questionnaire") ? "questionnaire"
        : result.promptContext?.interviewPrepMaterial ? "interview-prep"
        : result.tools.some(({ name }) => name === "record_resume") ? "draft" : "chat";
      assert.equal(route, fixture.expected);
    } finally {
      store.close();
    }
  });
}
