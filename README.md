# Personal Dot

Personal Dot 是一个以 Pi Agent SDK 为运行底座的个人 Agent 工作台 MVP。

当前闭环以筑码 Dot 为首个示范能力，覆盖本地仓库、固定 commit、任务 Worktree、源码搜索、源码读取、补丁授权、受限测试、结构化回执和本地 commit。复盘 Dot 与后续 Dot 共用任务、记忆、运行和事件协议。

## 开发

```powershell
npm install
npm run typecheck
npm test
npm run dev
```

默认使用 Pi SDK 的确定性 fixture provider，便于无凭据启动和验证工具循环。后续可以在模型适配器中接入真实 Provider。

打开 `http://127.0.0.1:4310`，登记本地 Git 仓库，创建任务并启动筑码 Run。

## 文档

- [架构设计](./docs/architecture.md)
- [MVP 技术契约](./docs/mvp-contracts.md)
- [开发计划](./docs/implementation-plan.md)
