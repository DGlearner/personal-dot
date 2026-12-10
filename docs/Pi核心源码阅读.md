# 跟着一次筑码查证读 Pi SDK

阅读版本为项目安装的 `@earendil-works/pi-agent-core@1.4.0`。第一课的目标是解释为什么一次 `loop.prompt()` 能触发多次模型请求，以及工具结果怎样回到下一次请求。

在 personal-dot 根目录运行这个使用测试模型的用例。

```powershell
node --test --import tsx --test-name-pattern "筑码预算 · 简写组件题" tests/zhuma-budget.test.ts
```

1. 打开 `tests/zhuma-budget.test.ts` 的 `streamFn`。找到它返回的 `toolCall`，记下工具名、参数和调用 ID。这是模型回复的数据。
2. 打开 `src/agents/runtime.ts` 的 `new Agent`，找出本次提供给 Pi 的工具、模型调用函数和停止策略。再找到同一文件的 `await loop.prompt(...)`。
3. 打开 `node_modules/@earendil-works/pi-agent-core/dist/agent.js` 的 `prompt`，跟到同目录 `agent-loop.js` 的 `runLoop`。重点看 `streamAssistantResponse`、`executeToolCalls`、工具结果加入上下文、`finishTurn` 四处。
4. 调试时在测试模型的工具请求分支和 SDK 的 `finishTurn` 调用处打断点。展开 `currentContext.messages`，观察 assistant 的工具请求和对应的 toolResult。再看下一轮模型能读到哪些新增消息。
5. 回到 Runtime 的 `loop.subscribe`，看模型用量和工具事件如何记录。对照测试里直接返回路由标签的分支，把查证前的路由请求和循环内的模型请求分别标出来。

第二课沿 `transformContext` 阅读 `src/agents/session-context.ts`，观察预算收紧时哪些工具输出会被缩短。第三课从 `src/agents/zhuma/execution-policy.ts` 的请求规划和收尾策略出发，比较已有引用、证据不足两条路径。最后回到 task/run 接口，检查补充一条用户消息后哪些信息从数据库恢复、哪些状态在新的 Agent 中重新建立。
