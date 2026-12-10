// Public multi-turn excerpts from the longest local sessions of each Dot.
// Real company names, school names, and identifying details have been anonymized.
export const sessions = [
  {
    id: "zhuma",
    name: "筑码",
    role: "源码查证与修改",
    title: "项目分析与查证",
    messages: [
      {
        user: true,
        text: "Ops-Agent 验证 1/5。读取 worker.py 第 67–131 行。分析结果投递和 offset 提交的顺序是什么？若投递重试或提交重试耗尽，各有什么结果？用带源码依据的简短结论回答。",
      },
      { text: "我会直接读取指定的行范围。" },
      {
        text: "**顺序是先投递结果、后提交 offset**（至少一次语义）：\n\n- `run()` 中 `handle()` 成功后，先调用 `_retry(\"publish analysis\", _send(AGENT_RESULTS, ...))`，完成后才执行 `_retry(\"commit offset\", _commit(message))`；Dead-letter 投递同样在 commit 之前。\n- **投递重试耗尽**：`_retry` 在重试延迟用尽或遇到非瞬时错误时直接上抛异常，仅在 `finally` 关闭 consumer，offset 不提交，重启后消息会被重新投递。\n- **提交重试耗尽**：此时结果已投递成功，但 offset 未推进，消息重投会导致同一任务结果被重复发布（结果侧未做去重）。\n- **停机信号**：若重试期间 `stop` 置位，`_retry` 返回 `False`，走 `break` 干净退出，既不继续投递也不提交 offset。",
        details: {
          label: "查看源码依据 · 5 条结论",
          text: "- `worker.py:67–131` 确认 `_send(AGENT_RESULTS, ...)` 位于 `_commit(message)` 之前。\n- `_send` 内部 flush 重试耗尽抛出 `RuntimeError`，不在 `_retry` 捕获的 `(BufferError, KafkaException)` 内，直接上抛且不提交 offset。",
        },
      },
      {
        user: true,
        text: "Ops-Agent 验证 2/5。只读 router.py 第 189–229 行。对话路由何时直接采用规则，何时调用模型，模型结果不可用时怎么处理？",
      },
      {
        text: "**两级路由策略（规则优先 + 模型兜底 + 异常降级）：**\n\n- `Router.decide` 先调用 `match_rules(...)`；当 `rules.sure` 为真时直接返回 `method=\"rule\"`，不调用模型。\n- 未配置模型（`self._model is None`）时直接走规则猜测，返回 `method=\"fallback\"`。\n- 仅当规则不确定且存在模型时调用 `self.classify(...)`（`json_output=True` 并用 `ModelRoute.model_validate` 校验）。\n- **模型不可用降级**：捕获 `ValueError / ValidationError / JSONDecodeError` 或其他 `Exception` 时均记录 warning，回退为 `rules.route` + `method=\"fallback\"` 并沿用规则提取的实体。",
        details: {
          label: "查看源码依据 · 6 条结论",
          text: "- `router.py:189–229` 确认 `rules.sure` 短路分支、模型 JSON 校验以及两类异常降级路径。\n- 模型成功时实体合并规则：`services` 以规则结果为准并追加 catalog 内去重服务；`incident_ids` 仅取规则结果。",
        },
      },
      {
        user: true,
        text: "Ops-Agent 验证 3/5。只读 contracts.py 第 64–95 行。收到 Kafka 任务后解析、JSON Schema 校验和模型转换是什么顺序？无效 JSON 和 schema 不合规各怎样处理？",
      },
      {
        text: "**`Schemas.task(raw)` 按严格三步顺序执行：**\n\n1. `json.loads(raw)` 解析原始字符串；\n2. `self.validate(\"agent-task\", message)` 执行 Draft 2020-12 JSON Schema 校验；\n3. `AgentTask.model_validate(message)` 转换为 Pydantic 模型。\n\n- **无效 JSON**：捕获 `ValueError` 并包装为 `ContractError(\"agent-task: not JSON: ...\")` 抛出，后续校验和模型转换均不执行。\n- **Schema 不合规**：通过 `Draft202012Validator.iter_errors` 收集并排序错误，拼接前 5 条路径与错误信息抛出 `ContractError`，同样阻断模型转换。",
        details: {
          label: "查看源码依据 · 4 条结论",
          text: "- `contracts.py:64–95` 逐行确认三步调用顺序与 `ContractError`（继承 `ValueError`）抛出时机。\n- 校验器按 `<name>.schema.json` 加载并通过 `@cache` 复用。",
        },
      },
      {
        user: true,
        text: "Ops-Agent 验证 4/5。只读 usage.py 第 22–64 行。统计如何区分模型回报用量和工具步骤？没有用量回报时 token 总数和 calls_without_usage 怎么显示？",
      },
      {
        text: "**按 Span 的 `kind` 字段严格区分，且缺失用量不伪造为 0：**\n\n- `model` 取 `kind == MODEL` 的全部 span；`tools` 取 `kind == STEP` 且 `step_kind == \"tool\"` 的 span。\n- `reported` 筛选出 `prompt_tokens` 或 `completion_tokens` 不为 `None` 的模型 span。\n- **完全没有用量回报时**：`prompt_tokens`、`completion_tokens`、`total_tokens` 全部返回 `None`（而非 `0`），同时 `calls_without_usage = len(model) - len(reported)` 等于全部模型调用数，用以明确表达「有调用但无用量回报」。",
        details: {
          label: "查看源码依据 · 7 条结论",
          text: "- `usage.py:22–64` 确认 `total_tokens = (prompt or 0) + (completion or 0)` 仅在 `reported` 非空时计算，不含 cached/reasoning token 与工具步骤。\n- `settle()` 将未完成 span 标为 `cancelled` 但保留在列表中，仍计入总调用统计。",
        },
      },
      {
        user: true,
        text: "我想知道仓库里是否有实现结构化追问的部分？具体怎么做？",
      },
      { text: "我会先查记忆和仓库结构。仓库里有 `chat/clarify.py` 和对应测试，我来读。" },
      {
        text: "**有，集中在 `agent/src/ops_agent/chat/clarify.py` 模块。**\n\n- **两条触发路径**：编排层（诊断未指明故障/组件且窗口内存在多个不同组件故障时触发）与模型层 `ask_user`（需要工具无法告知的信息时发问，resume 后不再重复追问）。\n- **编排暂停点**：工作流为 `route → locate →（暂停：问卷）→ gather → reason → verify`；`server.py` 通过 SSE `questionnaire` 事件推送问卷，回答经 CAS（`close_pause`）一次性消费，重复提交返回 `409 PAUSE_CLOSED`，非法答案返回 `400` 且不消耗问卷。\n- **问卷硬性约束**：最多 4 题、每题最多 5 个选项、单条自由输入上限 200 字、暂停有效期 30 分钟；用户回答作为确定「决定」写入处置单（`casework.py`）。",
        details: {
          label: "查看源码依据与已核对边界",
          text: "- `agent/src/ops_agent/chat/clarify.py` 确认 `MAX_QUESTIONS=4`、`MAX_OPTIONS=5`、`PAUSE_TTL=30m` 与 `pause_record` 结构。\n- `agent/tests/test_chat_clarify.py` 验证了问卷下发、`resume_plan` 续跑、`409` 幂等拦截与 `400` 校验行为。",
        },
      },
      { user: true, text: "这是检索完毕了吗？" },
      {
        text: "**不是**。前两轮只完成了部分读取，我把已核实和未核实的边界分开列明：\n\n**已核实内容**\n- `clarify.py` 前 100 行的问卷规格、触发过滤条件和暂停点数据结构；\n- 工作流图的暂停节点位置与 `test_chat_clarify.py` 端到端测试行为。\n\n**仍未逐行读到的关键实现**\n1. `clarify.py` 第 100 行之后的 `read_answers` 完整答案解析逻辑；\n2. `graph.py` 中暂停与恢复分支的具体代码；\n3. `gaps.py` 将信息缺口映射为追问问题的具体实现。\n\n如果你需要，我可以接着逐文件把这几处补齐，再给最终完整结论。",
      },
    ],
  },
  {
    id: "resume",
    name: "简历",
    role: "项目经历与亮点",
    title: "简历生成与预答",
    messages: [
      {
        user: true,
        text: "实习的时候做了一个 EVA 项目，帮我写一份简历看看，主要实现了两条链路：一个是知识库问答链路，另一个是智能任务发布链路。",
      },
      { text: "我会先向你确认项目经历所需的资料，再根据你提供的内容写。请补充你在两条链路上分别负责哪些环节、用了什么关键方案，以及可量化的效果。" },
      {
        user: true,
        text: "知识库的完整链路都是我做的，用了 RRF 融合和 rerank，recall@5 达到 96%，MRR@10 达到 0.87。",
      },
      {
        user: true,
        text: "任务发布链路也是我实现的：理解发布者的自然语言输入并匹配对应 skill 做任务拆解，拆解后按员工 description 匹配执行者，发布者二次确认后发布；员工执行并反馈结果后触发 AI 辅助评分，最后由人工终审。",
      },
      {
        text: "**EVA 企业智能助手 · 初稿**\n\n**项目简介**：面向企业内部的任务与知识协同平台，解决内部文档分散难查、任务从发布到验收依赖人工中转的问题。\n\n- **知识库问答检索链路**：独立承担知识库问答全链路（文档入库、召回、融合排序到答案生成）。针对单路召回覆盖不足与排序精度偏低问题，采用多路召回 + RRF 融合 + Rerank 精排，在评测集上达到 **Recall@5 96%、MRR@10 0.87**。\n- **自然语言解析与 Skill 匹配拆解**：解析发布者自然语言意图并匹配对应 Skill，将一句话需求拆解为可执行子任务。\n- **员工匹配与二次确认发布**：依据员工职责描述匹配执行者，回显方案经发布者二次确认后下发，形成「发布—执行—反馈」闭环。\n- **AI 辅助评分与人工终审**：结果回传后自动触发 AI 辅助评分，结合任务目标与反馈内容给出参考分，最终交由人工把关。",
        details: {
          label: "查看草稿依据",
          text: "- 检索指标（Recall@5 96%、MRR@10 0.87）及两条链路职责均来自用户本轮确认陈述。\n- 技术栈与团队规模待补充，未做凭空补全。",
        },
      },
      { user: true, text: "Skill 里一般含有多少层信息？感觉一般得有 skill.md、template 之类的？" },
      {
        text: "你提到的 `skill.md`、`template` 这些，我不确定是 EVA 里真实存在的结构，还是你的推测。**简历里不能写推测出来的东西，面试官一问就露馅。**\n\n所以我需要你先确认：EVA 的 Skill 定义里，实际有没有说明文档、模板、参数 schema、步骤定义这些内容？\n\n另外提醒一句，即便确认了，简历里也不宜罗列文件名堆术语。写成「按 Skill 的元信息、参数 schema、拆解模板三层定义匹配并拆解任务」更有分量。",
      },
      { user: true, text: "可以先不管 EVA，单独讨论一下，可能还有 scripts。" },
      {
        text: "脱离 EVA 单独聊，一个成熟的 Skill 包通常是 **声明 + 资源 + 脚本** 三块：\n\n- **声明部分**：`SKILL.md`（入口说明）与元信息（名称、触发条件、意图标签）。\n- **资源部分**：`template`（输出模板）、参考知识与参数 schema。\n- **脚本部分**：`scripts/` 将确定性逻辑代码化（格式转换、外部 API 调用、校验），比让模型现场算更稳、更省 Token。\n\n一个关键设计判断点：**凡是规则明确、要求可复现的固化成脚本；凡是需要语义理解的交给模型。** 回到简历里，这个边界判断如果确有事实支撑，会比单纯罗列目录结构更有说服力。",
      },
      {
        user: true,
        text: "基于我整理好的简历（EVA 企业智能助手：Pi Agent SDK + MinerU 多实例父子 Chunk + ES Vector/BM25/RRF/Qwen3-Reranker、Skill 渐进式披露、带版本与内容哈希的 Action Card），帮我做面试预答。",
      },
      {
        text: "根据你的简历，我挑出最可能被深挖的 **5 个追问点**，每题标明参考答法与面试前必须补齐的事实：\n\n**1. Recall@5 96%、MRR@10 0.87 是怎么测出来的？**\n- **答法**：说明 100 条业务问题评测集、父 Chunk 命中口径、纯向量 vs 纯 BM25 vs RRF 融合 + Qwen3-Reranker 的消融对比。\n- **待补**：问题来源、标注方式（单人/交叉）以及分路消融具体数值。\n\n**2. 父子 Chunk 怎么切？为什么这么切？**\n- **答法**：按标题层级切父块保证语义完整，父块内按粒度切子块用于检索；命中子块返回父块上下文，并用 `asyncio` 调度多实例 MinerU 解决解析串行瓶颈。\n- **待补**：子块长度与 overlap 策略、父块过长时的兜底处理。\n\n**3. RRF 融合参数怎么定？为什么不直接加权求和？**\n- **答法**：向量分和 BM25 分量纲不同、难归一化，RRF 只依赖排名可规避分数对齐问题。\n- **待补**：实际使用的 `k` 值和两路 Top-K 配置。\n\n**4. Skill 的渐进式披露怎么判断该加载哪个？**\n- **答法**：先判任务类型再按需加载对应 Skill 的拆解规则与约束，控制上下文占用并避免规则互相干扰。\n- **待补**：EVA 里 Skill 的真实目录结构与误判兜底机制。\n\n**5. Action Card 里的版本和内容哈希有什么用？**\n- **答法**：解决用户确认到真正发布之间的时间差问题；提交时校验版本与哈希，若底层任务或人员信息已变化则拦截并提示重新确认，防止按过期方案发布。",
        details: {
          label: "展开进一步可追问方向",
          text: "- Evaluation-Agent 的「附原文证据引用」如何防止模型编造行号或片段。\n- 两段实习分别使用 LangGraph 与 Pi Agent SDK 的选型差异与取舍。",
        },
      },
    ],
  },
  {
    id: "review",
    name: "复盘",
    role: "面试复盘与复练",
    title: "面经沉淀与复盘",
    messages: [
      {
        user: true,
        text: "我给你一段真实技术一面的语音转写，帮我拆解成问题组：\n\n「面试官：我看一下你自己负责哪一块，在 EVA 里面哪些是你自己做的？\n候选人：这个项目整体都是我做的，当时项目部只给了一个模糊需求——一个是整理知识库，第二个是任务发布链路。我对需求做了拆解，一天内出了需求文档，第二天对齐功能和实现方式，后面写技术文档开发上线，目前公司内部 20 到 30 人在用。\n面试官：技术选型为什么用 PaitAgent 和 ES？你是跑了一个 Multi-Agent 模式吗？\n候选人：那段时间比较火，主管也觉得原生、没太多繁杂东西，我调研确认有会话层管理、工具调用、加载等现成能力就选了它；文档量不大且熟悉 ES 所以用 ES 做向量检索；是的，跑了 Multi-Agent。」",
      },
      {
        text: "这份转写已拆解为 **5 个问题组**，并标出了容易被深挖的追问点：\n\n1. **项目归属与角色界定**：一人负责 + 内部 20–30 人上线 → 易追问架构决策与部署边界，建议用具体交付物锚定。\n2. **模糊需求到落地**：一天出需求文档、第二天对齐、再出技术文档 → 偏流程概述，建议补具体拆解颗粒度。\n3. **技术选型（PaitAgent）**：同时出现「主管认可」和「自己调研」两个来源，易被追问对比过哪些框架。\n4. **知识库检索（ES）**：「文档量不大 + 熟悉」依据偏弱，建议补上 kNN 能力够用、栈一致与扩容方案。\n5. **Multi-Agent 确认**：只答「是的」太短，建议顺带说清拆了几个 Agent、各自职责与编排方式。\n\n你可以接着发下半场转写，或者直接让我整理成可落盘的面经。",
      },
      {
        user: true,
        text: "这是下半场转写：\n\n「面试官：做项目过程中碰到过什么问题？\n候选人：知识库处理文档时，公司文档比较繁杂。\n面试官：问个常见场景，Agent 流式输出到一半，刷新页面会怎样？\n候选人：会话上下文存数据库，刷新后读回历史、按 task id 恢复任务状态。\n面试官：我收一下题，三选一：继续沿着会话输出 / 重新输出 / 直接断掉，你选哪个？\n候选人：会根据任务断点继续重新生成输出。\n面试官：确定吗？怎么做到的？\n候选人：这么说确实没有针对这个专门做考量。」",
      },
      {
        text: "这段下半场踩到了一个**核心失分点**：你把「刷新后读回历史、恢复 task id 状态」包装成了「流式输出断点续传」，被追问后才收口——这比直接说没做过更失分。\n\n**正确答法结构**：\n1. 先划清边界：「刷新断的是进行中的流，不是已落库的历史」；\n2. 讲清续传三要素：**任务 ID + 事件序号/offset + 前端重连**，对应三种分支（仍在跑则订阅续收 / 有检查点则续写 / 都没有则重跑并做幂等）；\n3. 诚实落地：「我项目里实现的是刷新读回历史与任务状态恢复；如果要补流式断点续传，我会按上面的方案落地。」",
      },
      { user: true, text: "转写里的 PaitAgent 其实是 Pi Agent。针对上面的面经，整理一份可以落盘的面试经验吧。" },
      {
        text: "收到，已将全文 `PaitAgent` 更正为 **Pi Agent**。\n\n落盘前先和你确认两点范围，避免写入多余内容：\n1. **收录范围**：\n   - **A**：第一段（项目归属、需求拆解、Pi Agent 选型、ES 检索、Multi-Agent）\n   - **B**：第二段（项目难点 + Pi Agent 输出中刷新页面）\n   - **C**：A + B 合并为一份完整的技术一面面经\n2. **记录格式**：保留原始回答原样，还是采用「**历史回答 + 复盘建议**」分列结构？",
      },
      { user: true, text: "选 C，用「历史回答 + 复盘建议」分列。另外还有后半段转写一起补进去：我们把 Pi Agent 包装成 MCP 接入 Hermes 给员工在企微/微信里用，面试官质疑两套框架是不是重复；还问了知识库底座（3 实例 MinerU + OSS + ES + PG）、自研还是拼接、BM25 + 向量融合重排，以及描述很准确却没召回的排查原因。" },
      {
        text: "我先检索了工作区记忆，确认暂无同主题记录，避免重复建档。已将新增的 **第八～十二组** 合并进完整落盘稿：\n\n- **Pi Agent + MCP + Hermes 架构质疑**：下次主动讲清两层边界——Pi Agent 负责 Agent 编排与工具能力，Hermes 负责企微/微信渠道接入（MCP 调用层）。\n- **底座自研还是拼接**：别谦虚成「只是拼接」，应改为「组件没造轮子，但链路编排、选型、调优与排障是我主导的」。\n- **向量未召回排查（必考题）**：补齐分块切坏、领域语义不适配、相似度归一化、TopK 截断与数字/编号精确匹配 5 类原因。\n\n落盘前最后确认：拟保存为标题「**Python 开发技术一面（实习）**」，共 **12 个问题组**，回复「确认」即可写入工作区记忆。",
        details: {
          label: "预览待落盘的 12 个问题组目录",
          text: "1. 项目归属与角色界定\n2. 模糊需求到落地拆解\n3. 技术选型：为什么用 Pi Agent\n4. 知识库检索：为什么用 ES\n5. Multi-Agent 模式确认\n6. 复杂文档处理的难点\n7. Pi Agent 输出中刷新页面（关键失分点）\n8. Pi Agent 与 Hermes 的架构关系\n9. 知识库构建的底座（MinerU / OSS / ES / PG）\n10. 底座是自研还是拼接（关键失分点）\n11. 检索召回、精筛链路与向量未召回排查\n12. 动态记忆、上下文治理与反问总结",
        },
      },
      { user: true, text: "确认" },
      {
        text: "已将「**Python 开发技术一面（实习）**」保存到工作区记忆。\n\n[在工作区记忆中查看完整 12 组面经](#memory/review)",
      },
    ],
  },
];
