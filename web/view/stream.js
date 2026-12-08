import { api } from "../core/api.js";
import { state } from "../core/state.js";

export function closeTaskStream() {
  const generation = ++state.generation;
  state.stream?.close();
  return generation;
}

export async function loadTaskHistory(taskID, generation) {
  const history = [];
  let after = 0;
  while (generation === state.generation) {
    const page = await api("/api/tasks/" + taskID + "/events?after=" + after);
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
  state.cursor = 0;
  const consume = taskEventConsumer(onEvent);
  for (const event of history) {
    state.cursor = event.sequence;
    consume(event, true);
  }
  const streamUrl = "/api/tasks/" + taskID + "/stream";
  const stream = new EventSource(state.cursor ? streamUrl + "?after=" + state.cursor : streamUrl);
  state.stream = stream;
  stream.onmessage = (message) => {
    const cursor = Number(message.lastEventId);
    if (state.generation !== generation || cursor <= state.cursor) return;
    state.cursor = cursor;
    consume(JSON.parse(message.data), false);
  };
}
