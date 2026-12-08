import { Type } from "typebox";
import type { Store } from "../../../infra/db.js";
import { object, string, tool } from "../../../tools/tool.js";
import type { ReviewMemory } from "../../../types.js";
import { saveReviewMemory } from "../memory.js";

function requestsSave(text: string) {
  const intent = text.trim().split(/\r?\n/, 1)[0] ?? "";
  if (/(?:不要|不用|别|无需|先不|暂不|能否|能不能|是否|要不要|如何|怎么|了[吗么]|[？?])/.test(intent))
    return false;
  const command = intent.replace(/^(?:(?:好|好的|可以|确认)[，、,。\s]+)?(?:(?:请|帮我|直接)\s*)*/, "");
  const imperative = /^(?:保存|收录|落盘|存到|存进|存入|记到|记进|写入)/.test(command) ||
    /^(?:把|将|就把)[^。！？!?]{0,65}(?:保存|收录|落盘|存到|存进|存入|记到|记进|写入)/.test(command);
  return imperative && /面经|复盘|这轮|这份|这一版|工作区记忆/.test(intent);
}

export function saveInterviewMemoryTool(
  store: Store,
  taskID: string,
  userInput: string,
  onSaved: (saved: ReviewMemory) => void,
) {
  return tool(
    "save_interview_memory",
    "按用户本轮明确的保存指令，将本会话的面经草稿写入工作区记忆。默认保存最近的草稿，可指定其运行 ID。标题仅在用户指定时填写。",
    object({ draftRunID: Type.Optional(string(64)), title: Type.Optional(string(160)) }),
    async ({ draftRunID, title }, signal) => {
      signal?.throwIfAborted();
      if (!requestsSave(userInput)) return { saved: false, reason: "需要用户明确要求保存面经。" };
      const requestedTitle = title?.trim();
      if (requestedTitle && !userInput.includes(requestedTitle))
        return { saved: false, reason: "标题需与用户指定的名称一致。" };

      const draft = store.currentReviewDrafts(taskID)
        .find((entry) => draftRunID === undefined || entry.id === draftRunID);
      const existing = draftRunID ? store.get<ReviewMemory>("workspace_review", draftRunID) : undefined;
      if (!draft && existing?.taskID !== taskID)
        return { saved: false, reason: "本会话没有匹配的待收录面经。" };

      const saved = draft ? saveReviewMemory(store, draft, requestedTitle || draft.title) : existing!;
      onSaved(saved);
      return { saved: true, memoryID: saved.id, title: saved.title };
    },
  );
}
