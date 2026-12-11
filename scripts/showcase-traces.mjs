// Real anonymized Langfuse/OpenTelemetry trace summaries corresponding to the showcased conversations.
const MODEL = "deepseek-v4-flash";

function estimateCost(uncached, cached, output, startedAt) {
  const china = new Date(Date.parse(startedAt) + 8 * 60 * 60 * 1000);
  const day = china.getUTCDay();
  const hour = china.getUTCHours();
  const peak = day >= 1 && day <= 5 && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
  const multiplier = (peak ? 2 : 1) / 1_000_000;
  return (uncached * 0.15 + cached * 0.003 + output * 0.6) * multiplier;
}

const runs = [];
const observations = [];

function addSingleTrace({
  traceId, dotID, mode, title, href, startTime, durationMs,
  generations, tools = [],
}) {
  const rootId = `${traceId}-agent`;
  let totalTokens = 0;
  let totalCost = 0;

  for (let i = 0; i < generations.length; i++) {
    const g = generations[i];
    const inputTokens = g.uncached + g.cached;
    const tokens = inputTokens + g.output;
    const cost = estimateCost(g.uncached, g.cached, g.output, g.startTime);
    totalTokens += tokens;
    totalCost += cost;
    observations.push({
      id: `${traceId}-gen-${i + 1}`,
      traceId,
      parentObservationId: rootId,
      type: "GENERATION",
      name: g.phase ? `model.${g.phase}` : "model.generate",
      model: MODEL,
      phase: g.phase,
      startTime: g.startTime,
      durationMs: g.durationMs,
      inputTokens,
      outputTokens: g.output,
      cachedTokens: g.cached,
      tokens,
      cost,
      estimatedCost: true,
    });
  }

  for (let i = 0; i < tools.length; i++) {
    const tool = tools[i];
    observations.push({
      id: `${traceId}-tool-${i + 1}`,
      traceId,
      parentObservationId: rootId,
      type: "TOOL",
      name: tool.name,
      startTime: tool.startTime,
      durationMs: tool.durationMs,
      level: tool.level,
      reason: tool.reason,
    });
  }

  observations.push({
    id: rootId,
    traceId,
    parentObservationId: null,
    type: "AGENT",
    name: `dot.${dotID}.${mode}`,
    dotID,
    turnID: traceId,
    runID: rootId,
    rootRunID: rootId,
    startTime,
    durationMs,
    status: "completed",
    tokens: totalTokens,
    cost: totalCost,
    estimatedCost: true,
    modelRequests: generations.length,
    toolCalls: tools.length,
    title,
    href,
  });

  runs.push({
    id: traceId,
    traceId,
    turnID: traceId,
    name: `dot.${dotID}.${mode}`,
    dotID,
    startTime,
    durationMs,
    status: "completed",
    tokens: totalTokens,
    cost: totalCost,
    estimatedCost: true,
    modelRequests: generations.length,
    toolCalls: tools.length,
    title,
    href,
  });
}

// 1-4: 筑码 (zhuma)
addSingleTrace({
  traceId: "f7b3a757",
  dotID: "zhuma",
  mode: "inspect",
  title: "Ops-Agent 验证 1/5（worker.py 投递与 offset 顺序）",
  href: "#zhuma",
  startTime: "2026-12-06T07:00:30.358Z",
  durationMs: 5336,
  generations: [
    { startTime: "2026-12-06T07:00:30.400Z", durationMs: 2140, uncached: 920, cached: 384, output: 310, phase: "investigate" },
    { startTime: "2026-12-06T07:00:32.850Z", durationMs: 2790, uncached: 1176, cached: 768, output: 691, phase: "synthesize" },
  ],
  tools: [
    { name: "read_repo_lines", startTime: "2026-12-06T07:00:32.560Z", durationMs: 234 },
    { name: "record_evidence", startTime: "2026-12-06T07:00:35.650Z", durationMs: 0 },
  ],
});

addSingleTrace({
  traceId: "3c7d199d",
  dotID: "zhuma",
  mode: "inspect",
  title: "Ops-Agent 验证 2/5（router.py 路由策略）",
  href: "#zhuma",
  startTime: "2026-12-06T07:01:50.032Z",
  durationMs: 5673,
  generations: [
    { startTime: "2026-12-06T07:01:50.100Z", durationMs: 2210, uncached: 450, cached: 896, output: 280, phase: "investigate" },
    { startTime: "2026-12-06T07:01:52.600Z", durationMs: 3080, uncached: 620, cached: 1152, output: 852, phase: "synthesize" },
  ],
  tools: [
    { name: "read_repo_lines", startTime: "2026-12-06T07:01:52.330Z", durationMs: 246 },
    { name: "record_evidence", startTime: "2026-12-06T07:01:55.690Z", durationMs: 0 },
  ],
});

addSingleTrace({
  traceId: "af068325",
  dotID: "zhuma",
  mode: "inspect",
  title: "结构化追问实现查证（clarify.py）",
  href: "#zhuma",
  startTime: "2026-12-08T11:48:20.453Z",
  durationMs: 10175,
  generations: [
    { startTime: "2026-12-08T11:48:20.460Z", durationMs: 490, uncached: 162, cached: 0, output: 4, phase: "route" },
    { startTime: "2026-12-08T11:48:21.020Z", durationMs: 1850, uncached: 1940, cached: 896, output: 210, phase: "locate" },
    { startTime: "2026-12-08T11:48:23.400Z", durationMs: 2120, uncached: 2380, cached: 1280, output: 245, phase: "investigate" },
    { startTime: "2026-12-08T11:48:25.700Z", durationMs: 2290, uncached: 2740, cached: 1408, output: 286, phase: "investigate" },
    { startTime: "2026-12-08T11:48:28.150Z", durationMs: 2460, uncached: 2840, cached: 1664, output: 555, phase: "synthesize" },
  ],
  tools: [
    { name: "search_memory", startTime: "2026-12-08T11:48:22.880Z", durationMs: 1 },
    { name: "find_repo_evidence", startTime: "2026-12-08T11:48:22.900Z", durationMs: 451 },
    { name: "list_repo_files", startTime: "2026-12-08T11:48:25.540Z", durationMs: 56 },
    { name: "read_repo_lines", startTime: "2026-12-08T11:48:25.610Z", durationMs: 46 },
    { name: "read_repo_lines", startTime: "2026-12-08T11:48:28.010Z", durationMs: 94 },
    { name: "record_evidence", startTime: "2026-12-08T11:48:30.615Z", durationMs: 0 },
  ],
});

addSingleTrace({
  traceId: "008a8e79",
  dotID: "zhuma",
  mode: "inspect",
  title: "检索边界核对（已核实 vs 待补查）",
  href: "#zhuma",
  startTime: "2026-12-08T11:48:48.764Z",
  durationMs: 3438,
  generations: [
    { startTime: "2026-12-08T11:48:48.770Z", durationMs: 520, uncached: 184, cached: 0, output: 4, phase: "route" },
    { startTime: "2026-12-08T11:48:49.310Z", durationMs: 2890, uncached: 1370, cached: 384, output: 405, phase: "answer" },
  ],
});

// 5-8: 面试复盘 (review)
addSingleTrace({
  traceId: "9aaeb075",
  dotID: "review",
  mode: "review",
  title: "跨记忆检索 · B 公司评测集失分点",
  href: "#review/memory-coaching",
  startTime: "2026-12-08T07:09:15.250Z",
  durationMs: 5182,
  generations: [
    { startTime: "2026-12-08T07:09:15.270Z", durationMs: 1120, uncached: 980, cached: 1280, output: 85, phase: "lookup" },
    { startTime: "2026-12-08T07:09:16.420Z", durationMs: 1240, uncached: 1340, cached: 2688, output: 62, phase: "lookup" },
    { startTime: "2026-12-08T07:09:17.710Z", durationMs: 2710, uncached: 1627, cached: 3840, output: 310, phase: "answer" },
  ],
  tools: [
    { name: "search_memory", startTime: "2026-12-08T07:09:16.395Z", durationMs: 1 },
    { name: "list_interview_memories", startTime: "2026-12-08T07:09:16.405Z", durationMs: 0 },
    { name: "read_interview_memory", startTime: "2026-12-08T07:09:17.680Z", durationMs: 1 },
  ],
});

addSingleTrace({
  traceId: "e27110c5",
  dotID: "review",
  mode: "review",
  title: "评测集分层口述答法打磨",
  href: "#review/memory-coaching",
  startTime: "2026-12-08T07:09:42.583Z",
  durationMs: 3828,
  generations: [
    { startTime: "2026-12-08T07:09:42.600Z", durationMs: 3810, uncached: 2415, cached: 896, output: 567, phase: "answer" },
  ],
});

addSingleTrace({
  traceId: "d46f938e",
  dotID: "review",
  mode: "review",
  title: "弱点定向复练题生成（DDL 与归因）",
  href: "#review/lookup-drill",
  startTime: "2026-12-07T12:20:04.979Z",
  durationMs: 3729,
  generations: [
    { startTime: "2026-12-07T12:20:04.990Z", durationMs: 3710, uncached: 2331, cached: 1024, output: 591, phase: "answer" },
  ],
});

addSingleTrace({
  traceId: "87f9bdf0",
  dotID: "review",
  mode: "review",
  title: "流式刷新单题转写拆解",
  href: "#review/lookup-drill",
  startTime: "2026-12-05T15:16:44.264Z",
  durationMs: 3953,
  generations: [
    { startTime: "2026-12-05T15:16:44.280Z", durationMs: 3930, uncached: 1086, cached: 128, output: 960, phase: "breakdown" },
  ],
});

// 9-10: 简历 (resume)
addSingleTrace({
  traceId: "92969d85",
  dotID: "resume",
  mode: "resume",
  title: "EVA 项目经历初稿与贡献引文核对",
  href: "#resume",
  startTime: "2026-12-06T06:28:09.328Z",
  durationMs: 11370,
  generations: [
    { startTime: "2026-12-06T06:28:09.350Z", durationMs: 5820, uncached: 412, cached: 1408, output: 1295, phase: "draft" },
    { startTime: "2026-12-06T06:28:15.220Z", durationMs: 5460, uncached: 356, cached: 2304, output: 1140, phase: "revise" },
  ],
  tools: [
    { name: "record_resume", startTime: "2026-12-06T06:28:15.190Z", durationMs: 0, level: "WARNING", reason: "QUOTE_NOT_FOUND · 重试校验" },
    { name: "record_resume", startTime: "2026-12-06T06:28:20.690Z", durationMs: 0 },
  ],
});

addSingleTrace({
  traceId: "a39ec003",
  dotID: "resume",
  mode: "resume",
  title: "基于脱敏简历生成 5 个深度面试预答",
  href: "#resume",
  startTime: "2026-12-08T15:45:56.365Z",
  durationMs: 4761,
  generations: [
    { startTime: "2026-12-08T15:45:56.380Z", durationMs: 4740, uncached: 4899, cached: 0, output: 792, phase: "interview_prep" },
  ],
});

// 11: 群聊协作 (group) — 群内自我介绍（@筑码 @面试复盘 @简历）
{
  const traceId = "26ffff3a";
  const groupID = "group-demo";
  const startTime = "2026-12-07T17:14:58.533Z";
  const durationMs = 9659;
  const rootId = `${traceId}-agent-review`;
  const zhumaId = `${traceId}-agent-zhuma`;
  const resumeId = `${traceId}-agent-resume`;

  const reviewCost = estimateCost(1624, 0, 471, startTime);
  const zhumaCost1 = estimateCost(420, 256, 120, "2026-12-07T17:14:58.560Z");
  const zhumaCost2 = estimateCost(445, 384, 351, "2026-12-07T17:15:00.120Z");
  const resumeCost = estimateCost(603, 0, 294, "2026-12-07T17:15:02.850Z");
  const totalTokens = 2095 + 1976 + 897;
  const totalCost = reviewCost + zhumaCost1 + zhumaCost2 + resumeCost;

  observations.push(
    {
      id: rootId,
      traceId,
      parentObservationId: null,
      type: "AGENT",
      name: "dot.review.review",
      dotID: "review",
      groupID,
      turnID: traceId,
      runID: rootId,
      rootRunID: rootId,
      startTime,
      durationMs,
      status: "completed",
      tokens: totalTokens,
      cost: totalCost,
      estimatedCost: true,
      modelRequests: 4,
      toolCalls: 1,
      title: "群内自我介绍（@筑码 @面试复盘 @简历）",
      href: "#room",
    },
    {
      id: zhumaId,
      traceId,
      parentObservationId: rootId,
      type: "AGENT",
      name: "dot.zhuma.inspect",
      dotID: "zhuma",
      groupID,
      startTime: "2026-12-07T17:14:58.546Z",
      durationMs: 4290,
      status: "completed",
      tokens: 1976,
      cost: zhumaCost1 + zhumaCost2,
      estimatedCost: true,
    },
    {
      id: `${traceId}-zhuma-gen-1`,
      traceId,
      parentObservationId: zhumaId,
      type: "GENERATION",
      name: "model.generate",
      model: MODEL,
      phase: "lookup",
      startTime: "2026-12-07T17:14:58.560Z",
      durationMs: 1480,
      inputTokens: 676,
      outputTokens: 120,
      cachedTokens: 256,
      tokens: 796,
      cost: zhumaCost1,
      estimatedCost: true,
    },
    {
      id: `${traceId}-zhuma-tool-1`,
      traceId,
      parentObservationId: zhumaId,
      type: "TOOL",
      name: "search_memory",
      startTime: "2026-12-07T17:15:00.080Z",
      durationMs: 0,
    },
    {
      id: `${traceId}-zhuma-gen-2`,
      traceId,
      parentObservationId: zhumaId,
      type: "GENERATION",
      name: "model.generate",
      model: MODEL,
      phase: "answer",
      startTime: "2026-12-07T17:15:00.120Z",
      durationMs: 2710,
      inputTokens: 829,
      outputTokens: 351,
      cachedTokens: 384,
      tokens: 1180,
      cost: zhumaCost2,
      estimatedCost: true,
    },
    {
      id: resumeId,
      traceId,
      parentObservationId: rootId,
      type: "AGENT",
      name: "dot.resume.resume",
      dotID: "resume",
      groupID,
      startTime: "2026-12-07T17:15:02.840Z",
      durationMs: 2329,
      status: "completed",
      tokens: 897,
      cost: resumeCost,
      estimatedCost: true,
    },
    {
      id: `${traceId}-resume-gen-1`,
      traceId,
      parentObservationId: resumeId,
      type: "GENERATION",
      name: "model.generate",
      model: MODEL,
      phase: "answer",
      startTime: "2026-12-07T17:15:02.850Z",
      durationMs: 2310,
      inputTokens: 603,
      outputTokens: 294,
      cachedTokens: 0,
      tokens: 897,
      cost: resumeCost,
      estimatedCost: true,
    },
    {
      id: `${traceId}-review-gen-1`,
      traceId,
      parentObservationId: rootId,
      type: "GENERATION",
      name: "model.generate",
      model: MODEL,
      phase: "answer",
      startTime: "2026-12-07T17:15:05.190Z",
      durationMs: 2990,
      inputTokens: 1624,
      outputTokens: 471,
      cachedTokens: 0,
      tokens: 2095,
      cost: reviewCost,
      estimatedCost: true,
    },
  );

  runs.push({
    id: traceId,
    traceId,
    turnID: traceId,
    name: "dot.review.review",
    dotID: "review",
    groupID,
    startTime,
    durationMs,
    status: "completed",
    tokens: totalTokens,
    cost: totalCost,
    estimatedCost: true,
    modelRequests: 4,
    toolCalls: 1,
    title: "群内自我介绍（@筑码 @面试复盘 @简历）",
    href: "#room",
  });
}

export const showcaseObservability = {
  dotNames: { zhuma: "筑码", review: "面试复盘", resume: "简历" },
  groupNames: { "group-demo": "协作实验群" },
  runs: runs.sort((a, b) => b.startTime.localeCompare(a.startTime)),
  observations,
};
