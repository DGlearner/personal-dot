# MVP 技术契约

下列协议同时记录历史实验。当前服务拒绝创建 edit 任务，authorize、revalidate、confirm 和 commit 写入入口返回 FORBIDDEN。涉及修改授权、测试和提交的状态转移及工具表只描述冻结的设计。当前可用的只读流程见 [README](../README.md)。

## 数据与版本

| 实体       | 标识与约束                                                                                    |
| ---------- | --------------------------------------------------------------------------------------------- |
| Repository | UUID、规范仓库路径、显示名、默认引用                                                          |
| Task       | UUID、Dot、`inspect/edit/review`、输入、仓库、固定 commit、写入范围、可选 Worktree 和交接来源 |
| Run        | UUID、任务、配置摘要、状态、启动时间和停止原因                                                |
| Receipt    | Run、结论、证据、缺口、可选复盘反馈、当前 diff 摘要与 Sandbox 回执                            |
| Memory     | UUID、作用域、来源、内容摘要、状态、版本、可选替代目标                                        |
| Operation  | 幂等键、请求摘要、资源 ID、`running/done/unknown` 与回执                                      |

SQLite `user_version=1`。任务保存当前回执，事件流保留此前各轮结束时的回执。同一提交内源码证据使用 `evidenceID/path/startLine/endLine/commitSha/contentDigest`。程序验证证据来自本轮工具读取，结论是否得到片段支持仍由用户判断。

## 状态转移

| 当前状态                                     | 条件                                   | 下一状态           |
| -------------------------------------------- | -------------------------------------- | ------------------ |
| created / awaiting_user / failed / cancelled | 用户启动，修改任务已有授权             | planning           |
| planning                                     | Pi 配置与工具准备                      | executing          |
| executing                                    | 调用固定测试                           | verifying          |
| verifying                                    | 获得容器回执                           | executing          |
| executing                                    | 查证或复盘产物已验证                   | completed          |
| executing                                    | 有修改且当前 diff 的容器测试通过       | ready_for_review   |
| executing                                    | 缺证据、授权、结果或测试不通过         | awaiting_user      |
| planning / executing / verifying             | 运行出错、预算耗尽或取消               | failed / cancelled |
| ready_for_review                             | 实时 diff 与测试回执仍对应用户审核内容 | completed          |

单任务同时运行一个 Run。服务重启把未结束 Run 标记为中断，并让任务等待用户处理。单 Run 最多 8 次模型调用、16 次工具调用、约 24,000 计量 Token、90 秒和 3 次片段替换。累计用量按 Provider 返回数据计费式统计。当前轮按限制中止，用户继续会创建新的 Run。

## 工具协议

| 工具               | 参数                                       | 返回                                        |
| ------------------ | ------------------------------------------ | ------------------------------------------- |
| list_repo_files    | `prefix?, offset?`                         | 文件页、总数量、下一页游标                  |
| search_repo        | `query, path?`                             | 固定版本中的路径、行号与匹配文字            |
| read_repo_lines    | `path, startLine, endLine`                 | 片段、证据 ID、所在提交和摘要               |
| record_evidence    | `claims[{conclusion,evidenceIDs}], gaps[]` | 通过当前读取集校验后接收结论                |
| record_review      | `quote, feedback, practice`                | 校验引用位于任务原文后接收结果              |
| read_worktree_file | `path`                                     | 当前内容和文件摘要                          |
| apply_patch        | `path, expectedDigest, anchorLine, expectedOld, replacement` | 单次替换已有文件中从指定行首开始的非空片段。摘要冲突则暂停，锚点不匹配可修正后重试。 |
| get_diff           | 空对象                                     | 有界 diff                                   |
| run_command        | `command: "test"`                          | 测试 ID、结果、输出、镜像、时间和 diff 摘要 |
| search_memory      | `query`                                    | 当前任务可用的已确认记忆，最多 5 条         |
| ask_user           | `question`                                 | 等待补充输入                                |

## HTTP 与事件

| 请求                                     | 用途                                             |
| ---------------------------------------- | ------------------------------------------------ |
| GET /api/bootstrap                       | 当前模型、仓库与任务                             |
| POST /api/repositories                   | 登记本机仓库并解析引用                           |
| POST /api/tasks                          | 创建指定模式的任务，可关联已完成的互补 Dot 任务  |
| GET /api/tasks/:id                       | 任务、当前 Run 和回执                            |
| POST /api/tasks/:id/authorize            | 对当前新建的修改任务授权                         |
| POST /api/tasks/:id/runs                 | 启动，或携带可选的 `answer` 继续                 |
| POST /api/tasks/:id/cancel               | 取消活跃运行                                     |
| GET /api/tasks/:id/diff                  | 获取审核用 diff 和摘要                           |
| POST /api/tasks/:id/commit               | `message/diffDigest/testRunID`，创建本地任务提交 |
| GET /api/tasks/:id/events                | 用 `after` 读取已落库事件                        |
| GET /api/tasks/:id/stream                | SSE，支持 `Last-Event-ID`                        |
| GET /api/operations/:id                  | 查操作状态或原回执                               |
| GET /api/memories                        | 查看记忆                                         |
| POST /api/memories                       | 建立记忆候选，可指定被替代版本                   |
| POST /api/memories/:id/approve 或 revoke | 审核、替代或撤销                                 |

POST 使用 JSON 和 `Idempotency-Key`。同键同请求复用结果。同键不同请求返回 409。中断后未知写操作停在 `unknown` 供本机核对。

## 沙箱配置

`test` 档使用镜像摘要、固定命令、无网络，限制 1 CPU、512 MiB 内存、64 个进程、256 个文件描述符和 60 秒。只读挂载临时输入，日志保留为有界文本。当前执行代码的范围是每次任务的测试副本。Git 登记用于用户自己信任的本地仓库。

## 筑码修改与项目验证

`POST /api/tasks` 的修改模式支持可选的 `workspaceMode`、`acceptance` 和 `verification`。`workspaceMode` 默认为 `worktree`，首次授权后运行才创建目录。`current` 使用登记仓库的当前检出目录和创建任务时的 HEAD，禁止改写任务开始前已有变更的文件。当前目录的差异只包含任务写过的文件。

`verification` 接收本机已有的镜像摘要 `image`、容器内程序 `executable`、参数数组 `args`、可选的仓库相对 `inputs` 和 `timeoutSeconds`（1–120）。`inputs` 省略时使用全部可导出的已跟踪文件，指定时必须覆盖修改文件。模型仍调用 `run_command({command: "test"})`。缺省配置继续执行 `node --test`。测试回执保存所用配置、差异摘要与实际输入快照摘要。

| 请求 | 行为 |
| --- | --- |
| `POST /api/tasks/:id/revalidate` | 以 `{}` 启动验证 Run。已进入审核或等待处理的编辑任务可对当前差异重验。验证 Run 直接执行容器配置。 |
| `POST /api/tasks/:id/confirm` | 当前目录使用 `diffDigest` 和 `testRunID` 确认审核，后端校验当前差异及快照后完成任务。Git 提交由用户自行处理。 |
| `POST /api/tasks/:id/commit` | 独立 Worktree 按原契约审核提交，同时核对验证快照。旧回执缺少快照摘要时可以重验。 |
| `POST /api/tasks/:id/release` | 用 `{}` 释放已提交且干净的任务 Worktree，保留任务分支、差异和回执。 |

编辑任务续跑保留用户补充的约束，并自动带入上一轮验证状态。差异和测试日志留在本地回执和审核界面。
