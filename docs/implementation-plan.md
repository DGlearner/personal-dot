# 实施与验收

- 初始化独立 Git 仓库和 Node 24 TypeScript 工具链。
- 增加 SQLite 记录、固定版本的 Git 读取和任务分支。
- 接入 Pi Agent Core，完成筑码与复盘共享运行协议、记忆、事件和审核。
- 完成参考 OpenDot 三栏布局的本地工作台。
- 用独立 Git 夹具覆盖固定提交查证、交接、写授权、补丁、容器测试和用户审核提交。

`npm test` 在每次运行时生成独立仓库，通过 API 驱动两类 Dot。验收检查重复创建与运行、证据提交绑定、事件续读、记忆审核与撤销、越界路径、过期审核、重复 commit，以及原分支不被推进。

设置 `PERSONAL_DOT_TEST_IMAGE` 后，同一个测试使用真实 Docker。夹具检查修改后的行为，并检查容器未获得 Git 元数据、宿主 Docker Socket 或外部网络接口。上线真实 Provider 前需再用自己的模型连接做语义检查。

后续按实际使用需求增加多文件事务补丁、通用项目测试配置、异常崩溃后对账和清理、会话压缩、团队和分布式任务。

## 本机验收记录

- TypeScript 构建及前端 JavaScript 语法检查通过。
- 筑码与复盘的 API 回归在测试替身和真实 Docker 下均通过。真实容器执行两项夹具测试，确认常量更新与隔离边界。审核后创建任务分支上的提交。
- 浏览器中完成仓库登记、源码查证、刷新恢复和从筑码向复盘交接。真实模型的语义质量需要用实际 Provider 单独验收。

## 筑码工作流的改动范围

设计见[筑码任务工作流](./architecture.md#筑码任务工作流)。以下是各阶段的实现入口和验收场景。

| 阶段 | 预计修改的源码入口 | 验收 |
| --- | --- | --- |
| 1. 项目验证、续跑和重验 | [任务与回执类型](../src/types.ts)、[任务 API](../src/http/tasks.ts)、[审核 API](../src/http/task-changes.ts)、[筑码工具注册和完成判定](../src/agents/zhuma/index.ts)、[Pi 运行时的续跑输入](../src/agents/runtime.ts)、[验证工具](../src/agents/zhuma/tools/run-command.ts)、[容器执行](../src/infra/sandbox.ts)、[工作台交互](../web/app.js)、[任务表单](../web/index.html)、[集成测试](../tests/workbench.test.ts) | 原有 Node 验证继续可用。指定验证配置后，测试失败可带着当前差异和失败结果续跑。环境不可用时报告阻塞。审核期间差异变动后可请求重验，旧回执不能提交。 |
| 2. 工作目录选择与生命周期 | [任务与回执类型](../src/types.ts)、[任务 API](../src/http/tasks.ts)、[审核 API](../src/http/task-changes.ts)、[Git 工作区管理](../src/infra/git.ts)、[容器验证快照](../src/infra/sandbox.ts)、[筑码工具注册](../src/agents/zhuma/index.ts)、[可编辑文件读取](../src/agents/zhuma/tools/read-worktree-file.ts)、[补丁工具](../src/agents/zhuma/tools/apply-patch.ts)、[差异工具](../src/agents/zhuma/tools/get-diff.ts)、[工作台交互](../web/app.js)、[任务表单](../web/index.html)、[集成测试](../tests/workbench.test.ts) | 当前目录保留用户原有改动，发生摘要冲突时暂停。Worktree 任务授权后首次运行才创建目录，续跑复用，提交后释放干净目录仍可查分支与回执。已有 Worktree 任务可继续使用。 |

实现时同步更新 [MVP 技术契约](./mvp-contracts.md) 中对应的状态转移、HTTP 请求、工具参数和验证回执。完整 Docker Agent Runner、复盘 Dot、记忆模块和仓库结构重构不在这两阶段的范围内。
