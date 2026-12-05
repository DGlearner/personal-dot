import {
  createAssistantMessageEventStream,
  getCurrentTools,
  type Api,
  type AssistantMessage,
  type Model,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { streamSimple as streamCompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as streamResponses } from "@earendil-works/pi-ai/api/openai-responses";
import type { StreamFn, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Task } from "./types.js";

export type PiModel = {
  model: Model<Api>;
  streamFn: StreamFn;
  thinkingLevel?: ThinkingLevel;
};

export function fixtureModel(task: Task): PiModel {
  const model = makeModel("personal-dot-fixture", "https://fixture.invalid");
  let turn = 0;
  const streamFn: StreamFn = (_model, context) => {
    const stream = createAssistantMessageEventStream();
    const tools = new Set(
      getCurrentTools(context.messages).map((tool) => tool.name),
    );
    const outputs = context.messages.filter(
      (message) => message.role === "toolResult",
    );
    const latest = outputs.at(-1)?.content;
    const text =
      Array.isArray(latest) && latest[0]?.type === "text" ? latest[0].text : "";
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    turn += 1;
    const call = (
      name: string,
      args: ToolCall["arguments"],
    ): AssistantMessage["content"] => [
      { type: "toolCall", id: "fixture-" + turn, name, arguments: args },
    ];
    let content: AssistantMessage["content"];
    if (turn === 1 && task.dotID === "review") {
      content = call("record_review", {
        quote: task.prompt.split(/\r?\n/)[0]!.slice(0, 300),
        feedback: "先直接回答问题，再给出一条可检查的依据。",
        practice: "如果面试官追问边界条件，你会怎么解释？",
      });
    } else if (turn === 1 && tools.has("read_worktree_file")) {
      content = call("read_worktree_file", { path: task.allowedPaths[0] });
    } else if (
      turn === 2 &&
      tools.has("apply_patch") &&
      typeof data?.content === "string" &&
      data.content.includes("TODO personal-dot fixture")
    ) {
      content = call("apply_patch", {
        path: data.path,
        expectedDigest: data.fileDigest,
        content: data.content.replace(
          "TODO personal-dot fixture",
          "Verified personal-dot fixture",
        ),
      });
    } else if (turn === 3 && tools.has("run_command") && data?.after) {
      content = call("run_command", { command: "test" });
    } else if (turn === 1 && tools.has("list_repo_files")) {
      content = call("list_repo_files", {});
    } else if (turn === 2 && data?.files?.length) {
      content = call("read_repo_lines", {
        path: data.files[0],
        startLine: 1,
        endLine: 8,
      });
    } else if (turn === 3 && data?.evidenceID) {
      content = call("record_evidence", {
        claims: [
          {
            conclusion: "演示模式已读取所列文件片段。",
            evidenceIDs: [data.evidenceID],
          },
        ],
        gaps: ["演示模型没有对用户问题做语义分析。"],
      });
    } else {
      content = [
        {
          type: "text",
          text: "演示流程结束。请查看工具回执。真实问题分析需配置模型 Provider。",
        },
      ];
    }
    const reason = content.some((item) => item.type === "toolCall")
      ? "toolUse"
      : "stop";
    const message: AssistantMessage = {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      content,
      stopReason: reason,
      timestamp: Date.now(),
      usage: {
        input: 10,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 20,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    stream.push({ type: "done", reason, message });
    return stream;
  };
  return { model, streamFn };
}

function makeModel(
  modelID: string,
  baseUrl: string,
): Model<"openai-completions"> {
  return {
    id: modelID,
    name: modelID,
    api: "openai-completions",
    provider: "personal-dot",
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_768,
    maxTokens: 2_048,
  };
}

const thinkingLevels: readonly ThinkingLevel[] = [
  "off", "minimal", "low", "medium", "high", "xhigh", "max",
];

export function configuredModel(env = process.env): PiModel | undefined {
  const modelID = env.PERSONAL_DOT_MODEL?.trim();
  const endpoint = env.PERSONAL_DOT_MODEL_URL?.trim();
  const apiKey = env.PERSONAL_DOT_API_KEY?.trim();
  if (!endpoint && !apiKey) return;
  if (!modelID || !endpoint || !apiKey)
    throw new Error("MODEL_CONFIG_INCOMPLETE");
  const api = env.PERSONAL_DOT_MODEL_API?.trim() || "openai-completions";
  if (api !== "openai-completions" && api !== "openai-responses")
    throw new Error("MODEL_API_INVALID");
  const requestedEffort = env.PERSONAL_DOT_REASONING_EFFORT?.trim() || "off";
  const thinkingLevel = thinkingLevels.find((level) => level === requestedEffort);
  if (!thinkingLevel) throw new Error("MODEL_REASONING_EFFORT_INVALID");
  const url = URL.parse(endpoint);
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    )
  )
    throw new Error("MODEL_URL_INVALID");
  const baseModel = {
    ...makeModel(modelID, url.href.replace(/\/$/, "")),
    reasoning: thinkingLevel !== "off",
  };
  const streamFn: StreamFn = (_model, context, options) => {
    const streamOptions = {
      ...options,
      apiKey,
      reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
      maxTokens: Math.min(options?.maxTokens ?? 2048, 2048),
    };
    if (api === "openai-responses")
      return streamResponses({ ...baseModel, api }, context, streamOptions);
    return streamCompletions(baseModel, context, streamOptions);
  };
  return {
    model: { ...baseModel, api },
    thinkingLevel,
    streamFn,
  };
}
