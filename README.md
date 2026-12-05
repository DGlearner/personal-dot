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

使用本机 Codex 的 Responses Provider 时，在 `.env` 中设置以下两项并重启服务。工作台读取 Codex 当前 Provider 的地址和 API Key，将该密钥用于对应接口的认证，并以 `medium` 运行。

```dotenv
PERSONAL_DOT_MODEL_SOURCE=codex
PERSONAL_DOT_MODEL=gpt-6.1-sol
```

默认的演示 Provider 用固定逻辑跑通工具和任务流程。要让筑码实际分析你提出的问题，在项目根目录的 `.env` 中设置 `PERSONAL_DOT_MODEL_URL`、`PERSONAL_DOT_MODEL` 和 `PERSONAL_DOT_API_KEY`，然后重启服务。Provider 需兼容 OpenAI Chat Completions 的流式工具调用。模型通过工具读取的授权片段会发送给配置的 Provider。

```dotenv
PERSONAL_DOT_MODEL_URL=https://your-provider.example/v1
PERSONAL_DOT_MODEL=your-model
PERSONAL_DOT_API_KEY=your-key
```

`npm test` 默认用测试替身验证流程。将 `PERSONAL_DOT_TEST_IMAGE` 设为上述镜像摘要后执行同一命令，即通过真实 Docker 验证测试、隔离和提交。

- [架构与运行边界](./docs/architecture.md)
- [MVP 技术契约](./docs/mvp-contracts.md)
- [实施与验收](./docs/implementation-plan.md)
