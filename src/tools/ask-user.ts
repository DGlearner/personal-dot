import { object, string, tool } from "./tool.js";

export function askUser(requestInput: (question: string) => void) {
  return tool(
    "ask_user",
    "证据、授权或输入不足时暂停并提出一个具体问题。",
    object({ question: string() }),
    async ({ question }) => {
      requestInput(question);
      return { waiting: true };
    },
  );
}
