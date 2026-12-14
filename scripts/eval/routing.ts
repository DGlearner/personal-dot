import assert from "node:assert/strict";
import { routeGroupMessage, type GroupRoute } from "../../src/agents/group-routing.js";
import { scriptedModel, type RunCase } from "./support.js";

const members = [
  { id: "resume", name: "简历", role: "起草简历" },
  { id: "review", name: "复盘", role: "整理面经" },
  { id: "zhuma", name: "筑码", role: "查证源码" },
];
type Current = NonNullable<Parameters<typeof routeGroupMessage>[2]>;
const active = (ownerId: string, status = "completed"): Current => ({
  ownerId, status, topic: "合成项目", recent: [],
});

const cases: { id: string; message: string; current?: Current; expected: GroupRoute; reply?: GroupRoute }[] = [
  { id: "group-resume-continue", message: "第二条再短一点", current: active("resume"),
    expected: { action: "continue", ownerId: "resume" } },
  { id: "group-new-owner", message: "换个话题，查一下消息发送的源码", current: active("resume"),
    expected: { action: "new_task", ownerId: "zhuma" } },
  { id: "group-review-save", message: "请保存上次的面经", current: active("review"),
    expected: { action: "continue", ownerId: "review" } },
  { id: "group-repository-followup", message: "C:/synthetic/nebula", current: active("zhuma", "awaiting_user"),
    expected: { action: "continue", ownerId: "zhuma" } },
  { id: "group-ambiguous-no-model", message: "这个能帮我看看吗", expected: { action: "clarify" } },
  { id: "group-router-valid", message: "请处理编号 N-47", current: active("review"),
    reply: { action: "new_task", ownerId: "resume" }, expected: { action: "new_task", ownerId: "resume" } },
  { id: "group-router-outside-member", message: "请处理编号 N-48", current: active("review"),
    reply: { action: "new_task", ownerId: "outsider" }, expected: { action: "clarify" } },
  { id: "group-router-owner-drift", message: "请处理编号 N-49", current: active("review"),
    reply: { action: "continue", ownerId: "resume" }, expected: { action: "clarify" } },
];

export async function routingCases(runCase: RunCase) {
  for (const sample of cases) {
    await runCase("群聊路由", sample.id, sample.reply ? "模拟模型" : "生产模块", async () => {
      let calls = 0;
      const model = sample.reply && scriptedModel(() => {
        calls++;
        return [{ type: "text", text: JSON.stringify(sample.reply) }];
      });
      assert.deepEqual(await routeGroupMessage(sample.message, members, sample.current, model), sample.expected);
      assert.equal(calls, sample.reply ? 1 : 0);
    });
  }
}
