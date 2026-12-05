const $ = (id) => document.getElementById(id);
const state = {
  dot: "zhuma",
  task: null,
  cursor: 0,
  stream: null,
  handoff: null,
  generation: 0,
  pending: false,
};
const labels = {
  created: "待启动",
  planning: "准备中",
  executing: "执行中",
  verifying: "测试中",
  awaiting_user: "等待处理",
  ready_for_review: "待审核",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};
const eventLabels = {
  run_started: "开始运行",
  state_changed: "状态更新",
  tool_finished: "工具返回",
  patch_applied: "应用补丁",
  sandbox_finished: "测试结束",
  run_stopped: "运行结束",
  commit_created: "已创建提交",
  edit_authorized: "已授权修改",
};
const errors = {
  REVIEW_STALE: "差异或测试回执已改变，请重新核对。",
  REQUEST_FAILED: "请求失败，请检查仓库路径或服务。",
  OPERATION_UNKNOWN: "上次操作结果待核对。",
  PATH_FORBIDDEN: "请选择仓库内允许的相对路径。",
};
async function api(path, payload) {
  const response = await fetch(
    path,
    payload === undefined
      ? undefined
      : {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify(payload),
        },
  );
  const data = await response.json();
  if (!response.ok)
    throw new Error(errors[data.error] ?? data.error ?? "请求失败");
  return data;
}
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(text, action, className = "action") {
  const node = element("button", text, className);
  node.type = "button";
  node.onclick = () => perform(action);
  return node;
}
async function perform(action) {
  $("error").hidden = true;
  try {
    await action();
  } catch (error) {
    $("error").textContent = error.message;
    $("error").hidden = false;
  }
}
function section(label, text) {
  const article = element("article", undefined, "message");
  article.append(element("div", label, "role"), element("div", text, "bubble"));
  $("conversation").append(article);
  return article;
}
function dot(id) {
  state.dot = id;
  document
    .querySelectorAll("[data-dot]")
    .forEach((button) =>
      button.classList.toggle("active", button.dataset.dot === id),
    );
  $("title").textContent =
    id === "review" ? "复盘 · 面试复练" : "筑码 · 全栈开发";
  $("code-fields").hidden = id === "review";
  $("prompt").placeholder =
    id === "review"
      ? "粘贴面试问答或补充要复练的问题"
      : "描述你要核对的代码行为";
  $("paths-label").hidden = id === "review" || $("mode").value !== "edit";
}
function draft(id = state.dot) {
  state.task = null;
  state.handoff = null;
  dot(id);
  $("handoff-note").textContent = "";
  state.generation++;
  state.stream?.close();
  history.replaceState(null, "", "/");
  $("status").textContent = "暂无任务";
  $("commit").textContent = "—";
  $("events").replaceChildren();
  $("task-actions").replaceChildren();
  const empty = element("div", undefined, "empty-state");
  empty.append(
    element("div", "✦", "empty-mark"),
    element(
      "h2",
      id === "review" ? "从一次面试开始复练" : "让筑码帮你核对代码",
    ),
  );
  empty.append(
    element(
      "p",
      id === "review"
        ? "粘贴问答原文，获取点评和复练题。"
        : "选择本地仓库和版本，提交要查证的问题。",
    ),
  );
  $("conversation").replaceChildren(empty);
}
async function bootstrap() {
  const data = await api("/api/bootstrap");
  $("model").textContent = data.model
    ? ["Pi", data.model, data.thinkingLevel === "off" ? null : data.thinkingLevel]
        .filter(Boolean)
        .join(" · ")
    : "演示模式";
  const chosen = $("repo").value;
  $("repo").replaceChildren(
    new Option("选择仓库", ""),
    ...data.repositories.map((repo) => new Option(repo.name, repo.id)),
  );
  $("repo").value = chosen || data.repositories[0]?.id || "";
  $("tasks").replaceChildren(
    ...data.tasks.map((task) =>
      button(
        (task.dotID === "review" ? "复盘 · " : "筑码 · ") +
          task.prompt.slice(0, 24),
        () => openTask(task.id),
        "nav task-link",
      ),
    ),
  );
}
function applyTask(task) {
  state.task = task;
  $("status").textContent = labels[task.status] ?? task.status;
  $("commit").textContent = task.commitSha || task.baseCommitSha || "—";
  const container = $("task-actions");
  container.replaceChildren();
  if (["planning", "executing", "verifying"].includes(task.status))
    container.append(
      button("取消当前运行", () =>
        api("/api/tasks/" + task.id + "/cancel", {}),
      ),
    );
  if (
    ["created", "awaiting_user", "failed", "cancelled"].includes(task.status)
  ) {
    if (task.mode === "edit" && !task.writeAuthorized) {
      container.append(
        button("授权修改", () => {
          showDialog(
            "授权修改",
            element("p", task.allowedPaths.join("、")),
            async () => {
              await api("/api/tasks/" + task.id + "/authorize", {});
              await start(task.id);
            },
          );
        }),
      );
    } else if (task.status === "created") {
      container.append(button("启动任务", () => start(task.id)));
    } else {
      container.append(
        button("继续任务", () => {
          const input = element("textarea");
          input.placeholder = "补充信息（可选）";
          input.setAttribute("aria-label", "补充信息");
          showDialog("继续任务", input, () =>
            start(task.id, input.value.trim()),
          );
        }),
      );
    }
  }
  if (task.worktreePath)
    container.append(
      button(
        task.status === "ready_for_review" ? "审核差异并提交" : "查看差异",
        () => openDiff(task),
      ),
    );
  if (task.status === "completed" && task.mode !== "edit") {
    container.append(
      button(task.mode === "review" ? "交给筑码查证" : "交给复盘整理", () => {
        draft(task.mode === "review" ? "zhuma" : "review");
        state.handoff = task.id;
        $("handoff-note").textContent = "已关联来源任务";
        $("prompt").focus();
      }),
    );
  }
}
async function start(taskID, answer) {
  await api("/api/tasks/" + taskID + "/runs", answer ? { answer } : {});
  await openTask(taskID);
}
async function openTask(taskID) {
  const generation = ++state.generation;
  state.stream?.close();
  const { task } = await api("/api/tasks/" + taskID);
  if (generation !== state.generation) return;
  history.replaceState(null, "", "#task/" + taskID);
  dot(task.dotID);
  state.handoff = null;
  $("handoff-note").textContent = "";
  applyTask(task);
  $("conversation").replaceChildren();
  $("events").replaceChildren();
  section("你", task.prompt);
  state.cursor = 0;
  const stream = new EventSource("/api/tasks/" + taskID + "/stream");
  state.stream = stream;
  const partial = new Map();
  const assistantText = new Map();
  let waiting;
  function clearWaiting(runID) {
    if (waiting?.runID !== runID) return;
    waiting.node.remove();
    waiting = undefined;
  }
  stream.onmessage = (message) => {
    if (
      state.generation !== generation ||
      Number(message.lastEventId) <= state.cursor
    )
      return;
    state.cursor = Number(message.lastEventId);
    const event = JSON.parse(message.data);
    if (eventLabels[event.type]) {
      const extra = event.data.name ?? labels[event.data.status] ?? "";
      $("events").prepend(
        element(
          "div",
          [eventLabels[event.type], extra].filter(Boolean).join(" · "),
          "event",
        ),
      );
      if ($("events").children.length > 30)
        $("events").lastElementChild.remove();
    }
    if (event.type === "run_started") {
      if (event.data.answer) section("你", event.data.answer);
      if (
        event.runID === state.task.runID &&
        ["planning", "executing", "verifying"].includes(state.task.status)
      ) {
        const node = section(
          state.dot === "review" ? "复盘" : "筑码",
          "正在等待模型回复…",
        );
        node.classList.add("message-waiting");
        node.setAttribute("role", "status");
        waiting = { node, runID: event.runID };
      }
    }
    if (event.type === "text_delta") {
      clearWaiting(event.runID);
      if (!partial.has(event.runID))
        partial.set(
          event.runID,
          section(state.dot === "review" ? "复盘" : "筑码", "")
            .lastElementChild,
        );
      partial.get(event.runID).textContent += event.data.delta;
    }
    if (event.type === "assistant") {
      clearWaiting(event.runID);
      const node =
        partial.get(event.runID) ??
        section(state.dot === "review" ? "复盘" : "筑码", "").lastElementChild;
      node.textContent = event.data.text;
      assistantText.set(event.runID, event.data.text);
      partial.delete(event.runID);
    }
    if (event.type === "run_stopped") {
      clearWaiting(event.runID);
      const receipt = event.data.receipt;
      if (
        event.data.status !== "completed" ||
        receipt?.conclusion !== assistantText.get(event.runID) ||
        receipt?.review ||
        receipt?.test ||
        receipt?.citations?.length ||
        receipt?.gaps?.length
      )
        renderReceipt(receipt);
      assistantText.delete(event.runID);
      api("/api/tasks/" + taskID)
        .then(({ task }) => {
          if (state.generation === generation) applyTask(task);
        })
        .catch(() => {});
    } else if (event.type === "state_changed") {
      if (["executing", "verifying", "planning"].includes(state.task.status))
        $("status").textContent = labels[event.data.status];
    }
  };
}
function renderReceipt(receipt) {
  if (!receipt) return;
  const body = section("任务回执", receipt.conclusion);
  if (receipt.review) {
    body.append(element("div", "原文  " + receipt.review.quote, "tool-card"));
    body.append(
      element("div", "复练  " + receipt.review.practice, "tool-card"),
    );
  }
  for (const cite of receipt.citations ?? [])
    body.append(
      element(
        "div",
        cite.path +
          ":" +
          cite.startLine +
          "–" +
          cite.endLine +
          " · " +
          cite.commitSha.slice(0, 12) +
          " · " +
          cite.evidenceID,
        "tool-card",
      ),
    );
  for (const gap of receipt.gaps ?? [])
    body.append(element("div", gap, "tool-card"));
  if (receipt.test)
    body.append(
      element(
        "div",
        "容器测试 · " + receipt.test.status + "\n" + receipt.test.output,
        "tool-card log",
      ),
    );
}
async function openDiff(task) {
  const data = await api("/api/tasks/" + task.id + "/diff");
  const panel = element("div");
  const test = task.receipt?.test;
  if (test)
    panel.append(element("p", "测试 " + test.status + " · " + test.runID));
  panel.append(element("pre", data.diff || "当前没有差异。"));
  const ready =
    task.status === "ready_for_review" &&
    task.receipt.diffDigest === data.diffDigest &&
    test?.status === "passed";
  let confirmation;
  if (ready) {
    confirmation = element("input");
    confirmation.value = "fix: " + task.prompt.slice(0, 65);
    confirmation.setAttribute("aria-label", "提交说明");
    panel.append(confirmation);
  }
  showDialog(
    "审阅差异",
    panel,
    ready
      ? async () => {
          await api("/api/tasks/" + task.id + "/commit", {
            message: confirmation.value,
            diffDigest: data.diffDigest,
            testRunID: test.runID,
          });
          await openTask(task.id);
        }
      : undefined,
    "创建本地 commit",
  );
}
function showDialog(title, node, submit, label = "确认") {
  $("dialog-title").textContent = title;
  $("dialog-body").replaceChildren(node);
  $("dialog-submit").hidden = !submit;
  $("dialog-submit").textContent = label;
  $("dialog-form").onsubmit = (event) => {
    event.preventDefault();
    if (!submit) return;
    perform(async () => {
      $("dialog-submit").disabled = true;
      try {
        await submit();
        $("dialog").close();
      } finally {
        $("dialog-submit").disabled = false;
      }
    });
  };
  if (!$("dialog").open) $("dialog").showModal();
}
async function memories() {
  const list = await api("/api/memories");
  const panel = element("div");
  const content = element("textarea");
  content.placeholder = "输入要保存为候选的内容";
  content.setAttribute("aria-label", "记忆候选");
  panel.append(
    content,
    button("添加候选", async () => {
      await api("/api/memories", { content: content.value, scope: "user" });
      await memories();
    }),
  );
  for (const item of list) {
    const card = element(
      "div",
      item.content + " · " + item.status,
      "tool-card",
    );
    for (const action of item.status === "candidate"
      ? ["approve", "revoke"]
      : item.status === "active"
        ? ["revoke"]
        : []) {
      card.append(
        button(action === "approve" ? "确认记忆" : "撤销", async () => {
          await api("/api/memories/" + item.id + "/" + action, {});
          await memories();
        }),
      );
    }
    panel.append(card);
  }
  showDialog("记忆库", panel);
}
$("compose").onsubmit = (event) => {
  event.preventDefault();
  if (state.pending) return;
  perform(async () => {
    const mode = state.dot === "review" ? "review" : $("mode").value;
    const prompt = $("prompt").value.trim();
    const repositoryID = $("repo").value;
    if (mode !== "review" && !repositoryID)
      throw new Error("请先登记并选择仓库。");
    state.pending = true;
    try {
      const task = await api("/api/tasks", {
        mode,
        prompt,
        repositoryID: repositoryID || undefined,
        ref: $("ref").value.trim() || undefined,
        handoffFrom: state.handoff || undefined,
        allowedPaths:
          mode === "edit"
            ? $("paths")
                .value.split(",")
                .map((part) => part.trim())
                .filter(Boolean)
            : undefined,
      });
      $("prompt").value = "";
      await bootstrap();
      if (mode === "edit") await openTask(task.id);
      else await start(task.id);
    } finally {
      state.pending = false;
    }
  });
};
document
  .querySelectorAll("[data-dot]")
  .forEach((node) => (node.onclick = () => draft(node.dataset.dot)));
$("mode").onchange = () => dot(state.dot);
$("new-task").onclick = () => {
  draft();
  $("prompt").focus();
};
$("memories").onclick = () => perform(memories);
$("close-dialog").onclick = () => $("dialog").close();
$("register").onclick = () => {
  const input = element("input");
  input.placeholder = "本地 Git 仓库绝对路径";
  input.setAttribute("aria-label", "仓库路径");
  showDialog(
    "登记本地仓库",
    input,
    async () => {
      const { repository } = await api("/api/repositories", {
        path: input.value.trim(),
      });
      await bootstrap();
      $("repo").value = repository.id;
    },
    "登记",
  );
};
perform(async () => {
  await bootstrap();
  const taskID = location.hash.match(/^#task\/([a-f\d-]+)$/)?.[1];
  if (taskID) await openTask(taskID);
  else draft();
});
