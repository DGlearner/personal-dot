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

`npm test` 默认用测试替身验证流程。将 `PERSONAL_DOT_TEST_IMAGE` 设为上述镜像摘要后执行同一命令，即通过真实 Docker 验证测试、隔离和提交。

- [架构与运行边界](./docs/architecture.md)
- [MVP 技术契约](./docs/mvp-contracts.md)
- [实施与验收](./docs/implementation-plan.md)
