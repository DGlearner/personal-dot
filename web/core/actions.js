import { api } from "./api.js";

const storageKey = "personal-dot.pending-actions";
const lifetime = 24 * 60 * 60 * 1000;
let records;

function journal() {
  if (records) return records;
  try {
    records = JSON.parse(sessionStorage.getItem(storageKey) ?? "[]")
      .filter(({ time }) => Date.now() - time <= lifetime);
  } catch {
    records = [];
  }
  return records;
}

function saveJournal() {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(records));
  } catch {
    // Keep retrying with the original key in this page even if storage is unavailable.
  }
}

async function fingerprint(key, path, body) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(
    JSON.stringify([key, path, body]),
  ));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const active = new Map();
const resumableRunFields = new Set(["mentions", "mentionRepositoryID", "autoClaim", "turnID"]);

export function pendingActions() {
  return journal().slice();
}

export function acknowledgeAction(key) {
  journal();
  records = records.filter((record) => record.key !== key);
  saveJournal();
  if (typeof window !== "undefined") window.dispatchEvent(new Event("pending-action"));
}

export async function checkAction(key) {
  try {
    return await api("/api/operations/" + encodeURIComponent(key));
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

function uncertain(error) {
  return !error.status || error.status >= 500 || ["OPERATION_BUSY", "OPERATION_UNKNOWN"].includes(error.code);
}

export async function submitAction(path, payload, { retain = false } = {}) {
  const body = JSON.stringify(payload);
  const identity = JSON.stringify([path, body]);
  if (active.has(identity)) return active.get(identity);
  const submitting = (async () => {
    let record;
    for (const candidate of journal().filter((entry) => entry.path === path)) {
      if (candidate.hash === await fingerprint(candidate.key, path, body)) {
        record = candidate;
        break;
      }
    }
    if (!record) {
      const key = crypto.randomUUID();
      record = { key, path, hash: await fingerprint(key, path, body), time: Date.now() };
      const serialized = JSON.parse(body);
      if (/^\/api\/tasks\/[^/]+\/runs$/.test(path) &&
          Object.keys(serialized).every((field) => resumableRunFields.has(field))) {
        record.runOptions = serialized;
      }
      journal().push(record);
      saveJournal();
    }

    const post = () => api(path, JSON.parse(body), record.key);
    let result;
    try {
      result = await post();
    } catch (error) {
      if (!uncertain(error)) {
        acknowledgeAction(record.key);
        throw error;
      }
      let operation;
      try { operation = await checkAction(record.key); } catch {}
      if (operation?.state === "done") {
        result = operation.response;
      } else if (operation?.state === "retryable" || (operation === null && !error.status)) {
        try {
          result = await post();
        } catch (retryError) {
          if (!uncertain(retryError)) acknowledgeAction(record.key);
          if (!uncertain(retryError)) throw retryError;
        }
      }
      if (result === undefined) {
        if (typeof window !== "undefined") window.dispatchEvent(new Event("pending-action"));
        throw new Error("操作结果待核对。可用原内容重试，或点击「核对结果」。");
      }
    }
    if (!retain) acknowledgeAction(record.key);
    return retain ? { result, key: record.key } : result;
  })();
  active.set(identity, submitting);
  try {
    return await submitting;
  } finally {
    active.delete(identity);
  }
}
