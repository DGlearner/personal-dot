# Personal Dot

本地个人 Agent 工作台。筑码和复盘共享 Pi Agent SDK、SQLite 任务状态、记忆和事件回放。筑码能查证固定提交，也能在独立 Worktree 里修改文件、运行容器测试，供用户审核后提交。

## 启动

需要 Node 24 和 Git。查证、复盘和记忆可以独立使用。修改任务的测试需要 Docker Desktop（Linux 容器）或 rootless Docker。

```powershell
npm ci
npm run dev
```

访问 [本地工作台](http://127.0.0.1:4316)。也可以用 `npm run build` 后执行 `npm start`。可通过 `PERSONAL_DOT_PORT` 切换端口。

## 跑通示例

预先准备固定 Node 镜像。运行中只使用本机已有镜像。

```powershell
docker pull node@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
npm run demo:repo
```

登记命令输出的仓库路径。选择「受控修改」，把允许路径设为 `answer.mjs`，输入“更新演示常量”。授权后，演示模型会通过 Pi 发出结构化工具调用。测试通过后打开「审核差异并提交」。提交在任务分支上，可以用 Git 查看。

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

也可以在工作台左侧打开「运行观测」，分页查看 Langfuse 保留的全部运行并展开调用详情。该页面使用同一组密钥读取 Langfuse Observations v2 API，密钥仅保存在服务端。

如果本机已在 `.runtime/langfuse-local` 准备好两个 Compose 文件，从项目根目录执行以下命令启动本地 Langfuse。Compose 和 Personal Dot 都读取根目录的 `.env`。

```powershell
docker compose --env-file .env -p personal-dot-langfuse -f .runtime/langfuse-local/compose.upstream.yaml -f .runtime/langfuse-local/compose.local.yaml up -d langfuse-web langfuse-worker
```

追踪只上传运行指标和关联 ID。提示词、对话、源码、面试转写、工具参数及结果和测试日志保存在本机。Langfuse 会在后台批量接收数据。

`npm test` 默认用测试替身验证流程。将 `PERSONAL_DOT_TEST_IMAGE` 设为上述镜像摘要后执行同一命令，即通过真实 Docker 验证测试、隔离和提交。

- [架构与运行边界](./docs/architecture.md)
- [MVP 技术契约](./docs/mvp-contracts.md)
- [实施与验收](./docs/implementation-plan.md)
