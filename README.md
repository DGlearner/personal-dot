# Personal Dot

本地多 Dot 协作工作台。筑码按固定 Git 提交只读查证源码，面试 Dot 整理转写和问答，简历 Dot 支持 PDF 导入、资料结构化和条目修订。用户可以在群里指定成员，也可以由群聊路由选择负责人、向同伴取证。各 Dot 共享 Pi Agent SDK、SQLite 任务状态和事件回放。另附[静态回放 Showcase](./showcase/index.html)。

## 启动

需要 Node 24 和 Git。

```powershell
npm ci
npm run dev
```

访问 [本地工作台](http://127.0.0.1:4316)。也可以用 `npm run build` 后执行 `npm start`。可通过 `PERSONAL_DOT_PORT` 切换端口。

执行 `npm run build:showcase` 生成静态回放资源，然后打开 `showcase/index.html`。也可以把整个 `showcase/` 目录交给静态服务器。

## 跑通示例

1. 在工作台登记一个含有 README 的本地 Git 仓库，例如当前项目。
2. 打开筑码，在任务配置中选择该仓库，发送“读取一下内容看看”。
3. 打开回复里的源码引用，核对文件、行号和提交。再问“当前是哪个提交？”，确认本轮读取的版本。

受控修改、Worktree、Docker 测试与审核提交属于冻结的实验流程。当前服务拒绝创建和授权 edit 任务，也拒绝重验、确认和提交。

## 本地备份与恢复

运行 `npm run backup` 可在服务运行时创建一致的 SQLite 快照，默认保存在 `.runtime/backups/`。命令会打印备份路径。快照包含已提交的对话、记忆、挂起动作和存入数据库的 PDF，可能包含个人隐私，请存放在受保护的目录中。快照未加密，不包含 `.env`、Git 仓库或外部观测数据。

迁移到新的工作目录时，先执行 `npm ci`，在首次启动服务之前执行 `npm run restore -- "备份文件的完整路径"`。恢复会校验快照，并拒绝覆盖现有数据库及日志。恢复后请检查仓库登记路径和模型配置。备份和恢复目标所在文件系统需支持硬链接。

如果服务在筑码单聊查证中意外退出，重启后可在原会话回复「继续」。有可用检查点时，系统会核对仓库、提交和读取范围并重新验证引用。服务重启不会自动发起模型请求。

面试 Dot 单聊在模型分段整理完整转写时也会保存进度。服务意外退出后，保持原模型配置，在原任务的下一条消息回复「继续复盘」。系统从未处理的原文位置继续，已完成的点评会保留。恢复只生成草稿，保存仍由用户确认。追加、修订、群聊、手动取消和预算耗尽暂不支持这种续接。

## 使用模型

在项目根目录将 `.env.example` 复制为 `.env`，填入接口的 Base URL 和 API Key，再重启服务。Base URL 通常以 `/v1` 结尾。接口类型可选 `openai-responses` 或 `openai-completions`，并需支持流式工具调用。模型通过工具读取的授权片段会发送给所配置的服务。

```dotenv
PERSONAL_DOT_MODEL_API=openai-responses
PERSONAL_DOT_MODEL_URL=https://your-provider.example/v1
PERSONAL_DOT_API_KEY=your-key
PERSONAL_DOT_MODEL=gpt-6.1-sol
PERSONAL_DOT_REASONING_EFFORT=medium
```

接口地址和 API Key 均为空时，工作台进入演示模式。推理等级留空时默认为 `off`。

## Langfuse 运行追踪

在 Langfuse 项目的设置中创建 API Key，将下面三项填入本地 `.env`，然后重启 Personal Dot。Cloud 用户填写项目所在区域的 Base URL。自托管用户填写实例地址，例如 `http://localhost:3000`。两项 Key 均留空时关闭追踪。

```dotenv
LANGFUSE_BASE_URL=https://cloud.langfuse.com
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_SECRET_KEY=sk-lf-...
```

在 Personal Dot 发一条消息或运行一次查证，等待几秒后打开 Langfuse 项目的 **Tracing**。每次 Run 对应一条 Trace，同一任务的多轮 Run 按 Task ID 归入同一个 Session，协作 Dot 作为同一 Trace 的子节点。展开可查看各次模型请求的耗时、Token 用量和可用的成本数据，也能查看工具调用、复盘拆解、仓库概览及实际执行的测试步骤。演示模式的用量来自测试数据。

也可以在工作台左侧打开「运行观测」，查看最近 24 小时、7 天或 30 天的统计并展开调用详情，默认选择 7 天。读取达到上限时页面会提示统计不完整。该页面使用同一组密钥读取 Langfuse Observations v2 API，密钥仅保存在服务端。

如果本机已在 `.runtime/langfuse-local` 准备好两个 Compose 文件，从项目根目录执行以下命令启动本地 Langfuse。Compose 和 Personal Dot 都读取根目录的 `.env`。

```powershell
docker compose --env-file .env -p personal-dot-langfuse -f .runtime/langfuse-local/compose.upstream.yaml -f .runtime/langfuse-local/compose.local.yaml up -d langfuse-web langfuse-worker
```

追踪只上传运行指标和关联 ID。提示词、对话、源码、面试转写、工具参数及结果和测试日志保存在本机。Langfuse 会在后台批量接收数据。

`npm test` 运行项目回归测试，`npm run typecheck` 检查 TypeScript 类型。

- [架构与运行边界](./docs/architecture.md)
- [MVP 技术契约](./docs/mvp-contracts.md)
- [实施与验收](./docs/implementation-plan.md)
