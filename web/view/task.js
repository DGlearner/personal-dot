import { api } from "../core/api.js";
import { submitAction } from "../core/actions.js";
import { $, button, element, setPage, showDialog, showStatus } from "../core/dom.js";
import { dotPath } from "../core/routes.js";
import { focusComposer, setComposerText } from "./composer.js";
import { getDot, state, taskDot } from "../core/state.js";
import { section } from "./messages.js";
import { createRunRenderer } from "./run-messages.js";
import { dot, draft, renderDotSessions, renderSessionHeading } from "./sessions.js";
import { closeTaskStream, loadTaskHistory, openTaskStream, replayTaskEvents } from "./stream.js";

function applyTask(task) {
  state.task = task;
  const saved = state.tasks.findIndex(({ id }) => id === task.id);
  if (saved !== -1) state.tasks[saved] = { ...state.tasks[saved], ...task };
  dot(taskDot(task));
  showStatus(task.status);
  const container = $("task-actions");
  container.replaceChildren();
  if (!task || task.mode !== "review") {
    const bar = $("review-draft-bar");
    if (bar) { bar.replaceChildren(); bar.hidden = true; }
  }
  if (task.mode === "edit") {
    if (task.worktreePath || task.status === "completed")
      container.append(button("查看历史差异", () => openDiff(task)));
    return;
  }
  container.append(button("会话上下文", async () => {
    const url = "/api/tasks/" + encodeURIComponent(task.id) + "/context";
    const session = await api(url);
    if (state.task?.id !== task.id) return;
    const panel = element("div");
    const notes = element("textarea");
    notes.value = session.notes;
    notes.maxLength = 4000;
    notes.setAttribute("aria-label", "用于续聊的会话要点");
    notes.placeholder = "例如已选方案、验收条件、还未解决的问题";
    panel.append(
      element("p", "保存后，这些要点会在本会话的后续请求中发给 " + session.destination.label + "。清空后保存可撤回。"),
      notes,
      button("从本会话提取要点", async () => {
        const { draft } = await api(url + "/draft");
        const current = notes.value.trim();
        if (!current.includes(draft))
          notes.value = [current, draft].filter(Boolean).join("\n\n").slice(0, notes.maxLength);
        notes.focus();
      }),
    );
    if (session.notes && !session.authorized)
      panel.append(element("p", "模型服务已切换，请重新确认这些要点。"));
    showDialog("会话上下文", panel, async () => {
      await api(url, { notes: notes.value, destination: session.destination.key });
    }, "保存并用于续聊");
  }));
  if (["planning", "executing", "verifying"].includes(task.status))
    container.append(
      button("取消当前运行", () =>
        api("/api/tasks/" + encodeURIComponent(task.id) + "/cancel", {}),
      ),
    );
  if (
    ["created", "awaiting_user", "failed", "cancelled"].includes(task.status)
  ) {
    if (task.status === "created") {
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
}
let draftRequest = 0;
async function refreshReviewDraftBar(task, generation) {
  if (generation !== state.generation || task?.id !== state.task?.id) return;
  const request = ++draftRequest;
  const bar = $("review-draft-bar");
  if (!bar) return;
  if (!task || task.mode !== "review") {
    bar.replaceChildren();
    bar.hidden = true;
    return;
  }
  try {
    const { candidates: pending } = await api("/api/tasks/" + encodeURIComponent(task.id) + "/review-drafts");
    if (generation !== state.generation || state.task?.id !== task.id) return;
    if (request !== draftRequest) return;
    if (!pending.length) {
      bar.replaceChildren();
      bar.hidden = true;
      return;
    }
    bar.replaceChildren(...pending.map((entry) => {
      const row = element("div", undefined, "review-draft-bar-item");
      const meta = element("div", undefined, "review-draft-bar-meta");
      const groups = entry.groups;
      meta.append(
        element("strong", entry.title),
        element("span", groups ? `待落盘 · ${groups} 组问答` : "待落盘草稿"),
      );
      const actions = element("div", undefined, "review-draft-bar-actions");
      actions.append(
        button("立即落盘", async () => {
          await submitAction("/api/workspace-memory/review/" + encodeURIComponent(entry.id), {
            taskID: task.id,
            title: entry.title,
          });
          await refreshReviewDraftBar(task, generation);
        }, "primary"),
        button("忽略", async () => {
          await submitAction("/api/workspace-memory/review/" + encodeURIComponent(entry.id) + "/dismiss", {
            taskID: task.id,
          });
          await refreshReviewDraftBar(task, generation);
        }, "icon-button"),
      );
      row.append(meta, actions);
      return row;
    }));
    bar.hidden = false;
  } catch {
    // Keep existing composer state if review draft polling fails.
  }
}

function conversationNearBottom(conversation) {
  return conversation.getClientRects().length > 0 &&
    conversation.scrollHeight - conversation.clientHeight - conversation.scrollTop <= 2;
}

function scrollConversationToBottom(conversation) {
  if (conversation.getClientRects().length) conversation.scrollTop = conversation.scrollHeight;
}


export async function start(taskID, answer, resumeQuestionnaire, mentionOptions) {
  const generation = state.generation;
  const run = await submitAction("/api/tasks/" + encodeURIComponent(taskID) + "/runs", { answer, resumeQuestionnaire, ...mentionOptions });
  if (generation !== state.generation) return;
  const closedState = typeof EventSource !== "undefined" && EventSource.CLOSED !== undefined ? EventSource.CLOSED : 2;
  if (state.task?.id !== taskID || !state.stream || state.stream.readyState === closedState) {
    await openTask(taskID);
    return;
  }
  if (state.task.runID !== run.id) {
    applyTask({ ...state.task, runID: run.id, status: run.status });
  }
  scrollConversationToBottom($("conversation"));
}

export function openGroup(groupID, recipient = state.dot) {
  const latest = state.tasks.find((task) => task.groupID === groupID);
  return latest ? openTask(latest.id) : draft(recipient, { room: true, groupID });
}

export function renderGroupConversation(groupID, generation, activeTask) {
  const conversation = $("conversation");
  const group = state.groups.find(({ id }) => id === groupID);
  const tasks = state.tasks.filter((task) => task.groupID === groupID);
  if (activeTask && !tasks.some(({ id }) => id === activeTask.id)) tasks.push(activeTask);
  tasks.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const header = element("div", undefined, "group-members");
  header.append(element("span", group?.memberIDs.map((id) => getDot(id)?.name ?? id).join(" · ") ?? ""));
  if (group?.goal) header.append(element("p", group.goal));
  conversation.replaceChildren(header);
  if (!tasks.length) conversation.append(element("p", "直接发消息即可，也可以用 @ 指定 Dot。", "group-members"));
  let activeTimeline;
  for (const task of tasks) {
    const active = task.id === activeTask?.id;
    const timeline = element("section", undefined, "group-thread");
    const controls = element("div", undefined, "group-thread-controls");
    controls.append(element("span", "发给 " + (getDot(taskDot(task))?.name ?? "Dot")),
      active ? element("span", "当前话题") : button("回复此任务", async () => {
        await openTask(task.id);
        if (state.task?.id === task.id) focusComposer();
      }, "prompt-suggestion"));
    conversation.append(timeline);
    timeline.append(controls);
    section("你", task.prompt, task.createdAt, undefined, timeline);
    if (active) {
      activeTimeline = timeline;
      continue;
    }
    const pending = element("p", "正在加载消息…", "group-members");
    timeline.append(pending);
    void loadTaskHistory(task.id, generation).then((events) => {
      if (state.generation !== generation) return;
      const follow = conversationNearBottom(conversation);
      pending.remove();
      const render = createRunRenderer(task, (update) => update(), undefined, undefined, undefined, timeline);
      replayTaskEvents(events, render);
      if (follow) scrollConversationToBottom(conversation);
    }).catch(() => { pending.textContent = "加载消息失败，请重新进入群聊。"; });
  }
  scrollConversationToBottom(conversation);
  return activeTimeline;
}

export async function openTask(taskID) {
  const previousURL = location.href;
  const generation = closeTaskStream();
  const events = await loadTaskHistory(taskID, generation);
  if (generation !== state.generation || location.href !== previousURL) return;
  const { task } = await api("/api/tasks/" + encodeURIComponent(taskID));
  if (generation !== state.generation || location.href !== previousURL) return;
  setPage("conversation");
  history.replaceState(null, "", task.groupID ? "/#group/" + encodeURIComponent(task.groupID) + "/" + encodeURIComponent(task.id) : dotPath(taskDot(task), task.id));
  state.room = !!task.groupID;
  state.groupDirectory = false;
  state.groupID = task.groupID ?? null;
  if (state.task?.id !== task.id) {
    setComposerText("");
    if (task.mode === "inspect" && !task.groupID && !task.repositoryID) {
      $("repo").value = "";
      $("ref").value = "";
      $("read-scope").value = "";
    }
  }
  state.evidenceFrom = null;
  state.resumeSource = null;
  state.sessionStats = {
    rounds: 0,
    tokens: 0,
    reported: false,
    incomplete: false,
    models: new Set(),
    runs: new Map(),
  };
  const stats = state.sessionStats;
  $("handoff-note").textContent = "";
  applyTask(task);
  const conversation = $("conversation");
  const timeline = task.groupID ? renderGroupConversation(task.groupID, generation, task) : conversation;
  if (!task.groupID) {
    conversation.replaceChildren();
    section("你", task.prompt, task.createdAt);
  }
  // Streaming Markdown is rendered in an animation frame, after the SSE handler returns.
  const renderRunEvent = createRunRenderer(task, (render) => {
    if (generation !== state.generation) return;
    const followReply = conversationNearBottom(conversation);
    render();
    if (followReply) scrollConversationToBottom(conversation);
  }, (receipt, claim) => {
    draft("review", { room: true, groupID: task.groupID });
    state.evidenceFrom = { taskID: task.id, runID: receipt.runID, claimID: claim.id };
    $("handoff-note").textContent = "已选查证结论 · " + claim.conclusion.slice(0, 60);
    setComposerText("请根据这条查证结论给我一道面试追问。");
    focusComposer();
  }, (receipt) => {
    draft("resume", { room: true, groupID: task.groupID });
    state.resumeSource = {
      sourceTaskID: task.id,
      sourceRunID: receipt.runID,
      projectName: [...$("repo").options].find((option) => option.value === task.repositoryID)?.text ?? "",
    };
    $("handoff-note").textContent = "已关联本次筑码查证";
    setComposerText("根据查证回执生成项目简历条目");
    $("compose").requestSubmit();
  }, (runID, fields) => start(taskID, undefined, { runID, fields }), timeline);
  openTaskStream(taskID, generation, (event, replyText, replaying) => {
    const followReply = !replaying && conversationNearBottom(conversation);
    if (event.type === "run_started" || event.type === "run_stopped") {
      const conversation = state.tasks.find(({ id }) => id === taskID);
      if (conversation && event.createdAt > (conversation.lastActiveAt ?? conversation.createdAt)) {
        conversation.lastActiveAt = event.createdAt;
        state.tasks.sort((left, right) =>
          (right.lastActiveAt ?? right.createdAt).localeCompare(left.lastActiveAt ?? left.createdAt),
        );
        if (!replaying) renderDotSessions();
      }
    }
    if (event.type === "run_started") {
      stats.runs.set(event.runID, event.data);
      if (!event.data.revalidate && (stats.rounds === 0 || event.data.answer)) stats.rounds++;
      if (!replaying) renderSessionHeading();
    }
    renderRunEvent(event, replyText);
    if (event.type === "run_stopped") {
      const usage = event.data.usage;
      const started = stats.runs.get(event.runID);
      stats.runs.delete(event.runID);
      if (!usage || usage.requests > usage.reportedRequests) stats.incomplete = true;
      if (usage) {
        stats.tokens += usage.totalTokens;
        if (usage.reportedRequests > 0) stats.reported = true;
      }
      if (started?.model && (usage?.requests > 0 || (!usage && !started.revalidate))) {
        stats.models.add(usage?.source === "fixture" ? started.model + "（演示）" : started.model);
      }
      if (!replaying) {
        renderSessionHeading();
        void refreshReviewDraftBar(task, generation);
        api("/api/tasks/" + encodeURIComponent(taskID))
          .then(({ task }) => {
            if (state.generation === generation) applyTask(task);
          })
          .catch(() => {});
      }
    } else if (!replaying && event.type === "state_changed") {
      if (state.task && event.data?.status) {
        state.task.status = event.data.status;
        showStatus(event.data.status);
      }
    }
    if (followReply) scrollConversationToBottom(conversation);
  }, events);
  renderSessionHeading();
  renderDotSessions();
  void refreshReviewDraftBar(task, generation);
  if (task.groupID && timeline !== conversation.lastElementChild) timeline.scrollIntoView({ block: "start" });
  else scrollConversationToBottom(conversation);
}

async function openDiff(task) {
  const data = await api("/api/tasks/" + encodeURIComponent(task.id) + "/diff");
  const panel = element("div");
  const test = task.receipt?.test;
  if (test) panel.append(element("p", "测试 " + test.status + " · " + test.runID));
  panel.append(element("pre", data.diff || "当前没有差异。"));
  showDialog("历史差异", panel);
}
