# MVP 技术契约

## 核心实体

```ts
type TaskStatus =
  | "created"
  | "planning"
  | "executing"
  | "verifying"
  | "awaiting_user"
  | "ready_for_review"
  | "completed"
  | "failed"
  | "cancelled";

type Task = {
  id: string;
  dotID: "zhuma" | string;
  repositoryID: string;
  baseCommitSha: string;
  allowedPaths: string[];
  worktreePath: string;
  prompt: string;
  status: TaskStatus;
  writeAuthorized: boolean;
  createdAt: string;
  updatedAt: string;
};

type MemoryEntry = {
  id: string;
  kind: "task_fact" | "user_preference" | "code_fact";
  content: string;
  scope: "task" | "project" | "repository" | "user";
  sourceRefs: string[];
  status: "candidate" | "active" | "superseded" | "revoked";
  version: number;
  contentDigest: string;
};

type Receipt = {
  taskID: string;
  runID: string;
  status: "complete" | "blocked" | "failed";
  conclusion: string;
  citations: Array<{
    path: string;
    startLine: number;
    endLine: number;
    commitSha: string;
    contentDigest: string;
  }>;
  gaps: string[];
};
```

## 工具

`search_repo` 接收仓库相对路径、查询字符串和结果数量，返回匹配路径、行号和上下文。

`read_repo_lines` 接收仓库相对路径、起止行号和期望 commit，返回文本和摘要。

`apply_patch` 接收仓库相对路径、完整新内容和旧文件摘要。后端校验任务授权、允许路径和旧摘要后写入 Worktree。

`run_command` 只接受 `test` profile 允许的命令名称。MVP 允许 `typecheck` 和 `test` 两个命令，返回退出码、日志和产物清单。

`search_memory` 接收作用域和关键词，只返回 active 且有来源的记忆。

## API

```text
GET  /api/bootstrap
POST /api/repositories
GET  /api/repositories
POST /api/tasks
GET  /api/tasks
GET  /api/tasks/:taskID
POST /api/tasks/:taskID/runs
POST /api/tasks/:taskID/authorize
POST /api/tasks/:taskID/commit
POST /api/tasks/:taskID/cancel
GET  /api/tasks/:taskID/events
GET  /api/tasks/:taskID/stream
GET  /api/tasks/:taskID/diff
```

所有写请求使用 `operationID`。重试先查询已有操作回执，再决定是否执行。
