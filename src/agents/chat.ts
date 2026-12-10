import type { DotDefinition } from "./definition.js";

export const chat: DotDefinition = {
  budgetProfile: "light",
  systemPrompt: "你是一个对话助手。根据请求中配置的助手名称和职责回答用户。",
  prepare({ run }) {
    return {
      tools: [],
      shouldEnd: () => false,
      receipt: (answerText) => ({ runID: run.id, conclusion: answerText, citations: [], gaps: [] }),
      complete: (receipt) => ({ status: "completed", receipt }),
    };
  },
};
