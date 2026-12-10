import { api } from "../core/api.js";
import { state } from "../core/state.js";

export function closeTaskStream() {
  const generation = ++state.generation;
  state.stream?.close();
  state.stream = null;
  return generation;
}

export async function loadTaskHistory(taskID, generation) {
  const history = [];
  let after = 0;
  while (generation === state.generation) {
    const page = await api("/api/tasks/" + encodeURIComponent(taskID) + "/events?after=" + after);
    if (!page.length) break;
    history.push(...page);
    after = page.at(-1).sequence;
  }
  return history;
}

function taskEventConsumer(onEvent) {
  const partial = new Map();

  return (event, replaying) => {
    const { runID, data, type } = event;
    let reply;
    if (type === "text_delta") {
      if (!data.delta) return;
      reply = (partial.get(runID) ?? "") + data.delta;
      partial.set(runID, reply);
    } else if (type === "assistant") {
      reply = data.text;
      partial.delete(runID);
    } else if (type === "run_stopped") {
      partial.delete(runID);
    }
    onEvent(event, reply, replaying);
  };
}

export function replayTaskEvents(history, onEvent) {
  const consume = taskEventConsumer(onEvent);
  for (const event of history) consume(event, true);
}

export function openTaskStream(taskID, generation, onEvent, history = []) {
  if (state.generation !== generation) return;
  state.stream?.close();
  state.stream = null;
  state.cursor = 0;
  const consume = taskEventConsumer(onEvent);
  for (const event of history) {
    state.cursor = event.sequence;
    consume(event, true);
  }
  const streamUrl = "/api/tasks/" + encodeURIComponent(taskID) + "/stream";
  const stream = new EventSource(state.cursor ? streamUrl + "?after=" + state.cursor : streamUrl);
  state.stream = stream;
  stream.onmessage = (message) => {
    const cursor = Number(message.lastEventId);
    if (state.generation !== generation || !Number.isSafeInteger(cursor) || cursor <= state.cursor) return;
    let parsed;
    try {
      parsed = JSON.parse(message.data);
    } catch {
      return;
    }
    state.cursor = cursor;
    consume(parsed, false);
  };
  stream.onerror = () => {
    if (state.generation !== generation) return;
    const closedState = typeof EventSource !== "undefined" && EventSource.CLOSED !== undefined ? EventSource.CLOSED : 2;
    if (stream.readyState === closedState && typeof document !== "undefined") {
      const err = document.getElementById("error");
      if (err) {
        err.textContent = "实时事件流连接已断开，请刷新页面或重新打开任务。";
        err.hidden = false;
      }
    }
  };
}
