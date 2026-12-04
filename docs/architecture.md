# Personal Dot 架构

## 运行边界

Personal Dot 由 Web 工作台、Fastify API、SQLite 状态库、Pi Agent SDK 会话和任务级执行资源组成。每个 Dot 使用独立的提示词、Skill 和工具集合，所有 Dot 共用任务、记忆、事件、审核和回执协议。

筑码 Dot 的读写链路如下：

```text
用户问题
  → 固定仓库版本
  → 任务 Worktree
  → Pi Agent Session
  → search_repo / read_repo_lines
  → 用户授权
  → apply_patch
  → Sandbox run_command
  → diff + receipt
  → 用户确认 local commit
```

Worktree 保存跨轮修改。Sandbox 只运行进程，按 Run 创建和清理。MVP 使用无网络的本地受限进程适配器，执行适配器接口为后续 rootless 容器保留边界。

## Agent Loop

Run 状态为 `created`、`planning`、`executing`、`verifying`、`awaiting_user`、`ready_for_review`、`completed`、`failed` 和 `cancelled`。后端持久化状态，模型只能通过授权工具产生进度。

每个 Run 使用固定工具集合、请求预算、工具调用预算、Token 预算和时限。工具事件、文本增量、补丁摘要和测试结果写入事件表，前端通过 SSE 按序读取。

## 记忆

MVP 持久化任务事实、任务产物和用户确认的长期记忆。长期记忆通过 `search_memory` 显式检索，返回作用域、来源和版本。Dot 之间通过任务交接和产物共享信息，不共享隐式会话历史。

## 安全

仓库文件、模型输出、测试输出和记忆均属于不可信数据。后端控制工具、路径、命令、环境变量、网络和资源预算。提交和推送属于用户确认动作。
