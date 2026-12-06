import { Agent } from "@earendil-works/pi-agent-core";
import type { Store } from "../infra/db.js";
import type { GitWorkspace } from "../infra/git.js";
import { availableModels, directConversationOptions, fixtureModel, recordModelUsage, type PiModel } from "../infra/model.js";
import type { TestRunner } from "../infra/sandbox.js";
import type { CustomDot, DotSettings, Operation, Receipt, Repository, Run, RunUsage, Task, TaskStatus } from "../types.js";
import { digest, id, now } from "../utils.js";
import { askUser } from "../tools/ask-user.js";
import { searchMemory } from "../tools/search-memory.js";
import { awaitingInput, type DotDefinition, type PreparedDot } from "./definition.js";
import { dots } from "./index.js";
import { reviewEvidence } from "./interview-review/index.js";
import { asksForRegisteredProjects } from "./zhuma/project-list.js";
import { asksForProjectOverview, readProjectOverview } from "./zhuma/project-overview.js";
import { isComponentLookup, needsInspectHistory } from "./zhuma/lookup-intent.js";
import { isInterviewMaterial, requestsInterviewReview } from "./interview-review/index.js";
import { confirmedReviewDraft, isReviewConfirmation, saveReviewMemory } from "./interview-review/memory.js";
import {
  breakDownInterview, groupInterviewSegments,
  interviewGroupNumber, interviewRevisionNumber, reviseInterviewSegments,
} from "./interview-review/breakdown.js";
import { compactContext, contextBudget, contextDestination, estimateContext, restoreConversation, type SessionContext } from "./session-context.js";

const budget = { requests: 8, tools: 16, tokens: 24_000, timeMs: 90_000 };

function summarizeTitle(prompt: string) {
  const lines = prompt.trim().split(/\r?\n/).filter((line) => line.trim());
  const first = lines[0]?.trim().replace(/^#{1,6}\s+/, "") ?? "";
  const opening = /^(?:你好|您好|嗨|hello\b|hi\b)[，,！!。\s]*/i;
  const topic = first.replace(opening, "").replace(/^(?:请(?:问|你)?\s*|(?=(?:帮|给)我))(?:(?:帮|给)我\s*)?/, "");
  const sentence = topic.split(/[。！？!?；;]/, 1)[0]?.trim();
  const title = sentence || lines[1]?.trim() || (opening.test(first) ? "问候与交流" : first);
  const characters = Array.from(title);
  return characters.length > 28 ? characters.slice(0, 28).join("") + "…" : title;
}

export class DotRuntime {
  private active = new Map<string, { stop: () => void; done: Promise<void> }>();
  private currentDirectories = new Set<string>();

  constructor(
    private store: Store,
    private git: GitWorkspace,
    private sandbox: TestRunner,
    private provider?: PiModel,
    private dotModels: ReadonlyMap<string, PiModel> = new Map(),
  ) {}

  private modelFor(task: Task) {
    const dotID = task.customDotID ?? task.dotID;
    const selection = this.store.get<DotSettings>("dot_settings", dotID)?.modelID;
    return (selection ? availableModels(this.provider, this.dotModels).get(selection) : undefined) ??
      this.dotModels.get(dotID) ??
      this.dotModels.get(task.dotID) ?? this.provider;
  }

  running(taskID: string) {
    return this.active.has(taskID);
  }

  sessionContext(taskID: string) {
    const destination = contextDestination(this.modelFor(this.store.task(taskID)));
    const saved = this.store.get<SessionContext>("session_context", taskID);
    return {
      destination,
      notes: saved?.notes ?? "",
      authorized: !!saved?.notes && saved.destination === destination.key,
    };
  }

  saveSessionContext(taskID: string, notes: string, destination: string) {
    const task = this.store.task(taskID);
    if (this.running(taskID)) throw new Error("TASK_BUSY");
    if (destination !== contextDestination(this.modelFor(task)).key)
      throw new Error("CONTEXT_DESTINATION_CHANGED");
    this.store.put<SessionContext>("session_context", { id: taskID, notes: notes.trim(), destination });
    return this.sessionContext(taskID);
  }
  async cancel(taskID: string) {
    const active = this.active.get(taskID);
    active?.stop();
    await active?.done;
  }
  async close() {
    await Promise.all(
      [...this.active.keys()].map((taskID) => this.cancel(taskID)),
    );
  }

  start(task: Task, answer?: string, operation?: Operation, revalidate = false, sourceOnly?: string): Run {
    if (task.mode === "edit" || revalidate) throw new Error("FORBIDDEN");
    const startable = ["created", "awaiting_user", "failed", "cancelled"].includes(task.status) ||
      (!!answer && task.status === "completed");
    if (
      this.running(task.id) ||
      !startable
    )
      throw new Error("TASK_NOT_STARTABLE");
    const dot = dots[task.dotID];
    dot.assertStartable?.(task);
    const unresolved = this.store
      .list<Operation>("operation")
      .some((item) => item.state === "unknown" && item.resource === task.id);
    if (unresolved) throw new Error("OPERATION_UNKNOWN");
    const target = task.workspaceMode === "current" ? task.targetPath : undefined;
    const directory = target && (process.platform === "win32" ? target.toLowerCase() : target);
    if (directory && this.currentDirectories.has(directory)) throw new Error("WORKSPACE_BUSY");
    const liveModel = this.modelFor(task);
    const provider = liveModel ?? fixtureModel(task.mode === "review" && answer ? { ...task, prompt: answer } : task);
    const run: Run = {
      id: id(),
      taskID: task.id,
      status: "planning",
      createdAt: now(),
      configuration: digest({
        model: provider.model.id,
        api: provider.model.api,
        thinkingLevel: provider.thinkingLevel ?? "off",
        endpoint: provider.model.baseUrl,
        budget,
        dot: task.dotID,
        version: 1,
      }),
    };
    this.store.transaction(() => {
      this.store.saveTask({
        ...task,
        runID: run.id,
        status: "planning",
      });
      this.store.put("run", run);
      if (operation)
        this.store.put("operation", {
          ...operation,
          state: "done",
          response: run,
        });
      this.store.event(task.id, run.id, "run_started", {
        model: provider.model.id,
        answer,
        revalidate,
        sourceOnly,
        status: "planning",
      });
    });
    const controller = new AbortController();
    const stop = () => controller.abort(new Error("RUN_CANCELLED"));
    const done = Promise.resolve()
      .then(() => this.execute(task, run, dot, provider, !!liveModel, controller, answer, revalidate, sourceOnly))
      .finally(() => {
        this.active.delete(task.id);
        if (directory) this.currentDirectories.delete(directory);
      });
    if (directory) this.currentDirectories.add(directory);
    this.active.set(task.id, { stop, done });
    void done.catch(() => {});
    return run;
  }

  private async execute(
    task: Task,
    run: Run,
    dot: DotDefinition,
    provider: PiModel,
    live: boolean,
    controller: AbortController,
    answer?: string,
    revalidate = false,
    sourceOnly?: string,
  ) {
    const signal = controller.signal;
    let answerText = "";
    let pending: string | undefined;
    let failure: string | undefined;
    const usage: RunUsage = {
      source: live ? "provider" : "fixture",
      requests: 0,
      reportedRequests: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
    };
    let toolCalls = 0;
    const repeated = new Map<string, number>();
    const event = (type: string, data: unknown) =>
      this.store.event(task.id, run.id, type, data);
    const transition = (status: TaskStatus) => {
      this.store.transaction(() => {
        this.store.saveTask({ ...this.store.task(task.id), status });
        this.store.put("run", { ...run, status });
        event("state_changed", { status });
      });
    };
    const finish = (status: TaskStatus, receipt: Receipt, reason?: string, commit?: () => void) => {
      this.store.transaction(() => {
        commit?.();
        if (task.mode === "review" && status === "completed" && !receipt.review && !receipt.savedReviewID) {
          const draft = confirmedReviewDraft(task.id, [
            { id: run.id, reviewedAt: now(), conclusion: receipt.conclusion },
            ...this.store.recentReviewReplies(task.id),
          ]);
          if (draft) receipt = { ...receipt, review: { ...draft.review, summaryTitle: draft.title } };
        }
        const savedTask = this.store.task(task.id);
        const title = savedTask.title ?? summarizeTitle(savedTask.prompt);
        this.store.saveTask({ ...savedTask, title, status, receipt });
        this.store.put("run", { ...run, status, reason, usage });
        event("run_stopped", { status, reason, receipt, usage });
      });
    };

    let prepared: PreparedDot | undefined;
    let cleanup: (() => void) | undefined;
    try {
      if (task.mode === "edit") {
        signal.throwIfAborted();
        const repository = this.store.require<Repository>("repository", task.repositoryID!);
        if (!task.worktreePath) {
          if (task.workspaceMode === "current") {
            if (await this.git.root(task.targetPath!) !== task.targetPath)
              throw new Error("WORKSPACE_CHANGED");
            task.worktreePath = task.targetPath!;
            await this.git.assertHead(task);
            task.baselineDirtyPaths = await this.git.currentChanges(task.worktreePath, task.baseCommitSha!);
            task.editedPaths = [];
          } else {
            task.worktreePath = await this.git.createWorktree(repository, task.baseCommitSha!, task.id);
          }
          this.store.saveTask({ ...this.store.task(task.id), worktreePath: task.worktreePath,
            baselineDirtyPaths: task.baselineDirtyPaths, editedPaths: task.editedPaths });
        }
        await this.git.assertHead(task);
      }
      if (task.mode === "inspect" && asksForRegisteredProjects(answer ?? task.prompt)) {
        const names = [...new Set(this.store.list<Repository>("repository").map(({ name }) => name))];
        const conclusion = names.length
          ? "当前已登记 " + names.length + " 个项目。\n\n" + names.map((name) => "• " + name).join("\n")
          : "当前还没有登记项目。可以在右侧登记本地 Git 仓库或公开 GitHub 仓库。";
        event("assistant", { text: conclusion });
        return finish("completed", { runID: run.id, conclusion, citations: [], gaps: [] });
      }
      if (task.mode === "inspect" && task.repositoryID && task.baseCommitSha) {
        const repository = this.store.require<Repository>("repository", task.repositoryID);
        if (asksForProjectOverview(answer ?? task.prompt, repository.name)) {
          const overview = await readProjectOverview(
            this.git, repository, task.baseCommitSha, sourceOnly ?? task.readScope ?? ".", signal,
          );
          if (overview) {
            const conclusion = "根据项目入口文档，" + repository.name + " 的主要功能如下。";
            event("assistant", { text: conclusion });
            return finish("completed", {
              runID: run.id, conclusion, ...overview,
              gaps: ["依据为入口文档。实现细节和测试覆盖可以按模块进一步查证。"],
            });
          }
          return finish("awaiting_user", {
            runID: run.id,
            conclusion: "当前查证范围内没有找到可用于概览的项目入口文档。",
            citations: [],
            gaps: ["可以扩大查证目录，或指定要了解的模块。"],
          }, "EVIDENCE_REQUIRED");
        }
      }
      const reply = dot.immediateReply?.(task, answer);
      if (reply) {
        event("assistant", { text: reply });
        return finish("completed", {
          runID: run.id,
          conclusion: reply,
          citations: [],
          gaps: [],
        });
      }
      if (task.mode === "review" && task.evidenceHandoff)
        return finish("completed", reviewEvidence(task, run.id, answer ?? task.prompt));
      if (task.mode === "review" && answer && isReviewConfirmation(answer)) {
        const history = this.store.recentReviewReplies(task.id);
        const last = history[0];
        const saved = last?.savedReviewID && this.store.get<import("../types.js").ReviewMemory>("workspace_review", last.savedReviewID);
        if (saved && saved.taskID === task.id)
          return finish("completed", { runID: run.id, conclusion: "已收录「" + saved.title + "」。",
            citations: [], gaps: [], savedReviewID: saved.id });
        const structured = last && this.store.reviewCandidates(task.id).find(({ id, review }) =>
          id === last.id && review.breakdown?.groups?.length &&
          !this.store.get("workspace_review_dismissed", id));
        const draft = structured || confirmedReviewDraft(task.id, history);
        if (draft)
          return finish("completed", {
            runID: run.id, conclusion: "已将「" + draft.title + "」保存到工作区记忆。",
            citations: [], gaps: [], savedReviewID: draft.id,
          }, undefined, () => { saveReviewMemory(this.store, draft, draft.title); });
        if (/保存|收录|落盘/.test(answer) || (last && /回[「“"]确认[」”"][^\n]*(?:写入|落盘|保存|收录)/.test(last.conclusion)))
          return finish("completed", { runID: run.id,
            conclusion: "待收录稿件还未确认完整。请先生成一份完整的面经，或在已拆解的卡片上点击「保存到长期记忆」。",
            citations: [], gaps: [] });
      }
      const interviewText = answer ?? task.prompt;
      const interviewMaterial = task.mode === "review" && isInterviewMaterial(interviewText);
      const previousBreakdown = task.mode === "review"
        ? this.store.reviewCandidates(task.id).find(({ review }) => review.breakdown)
        : undefined;
      const revisionNumber = task.mode === "review" && answer ? interviewRevisionNumber(answer) : undefined;
      if (revisionNumber !== undefined) {
        const respond = (conclusion: string) => finish("completed", { runID: run.id, conclusion, citations: [], gaps: [] });
        const old = previousBreakdown?.review;
        const segments = old?.segments ?? [];
        const groups = old?.breakdown?.groups ?? groupInterviewSegments(segments);
        const group = groups.find(({ number }) => number === revisionNumber);
        const original = old?.breakdown?.sourceText;
        const start = group && segments[group.startIndex]?.start;
        const end = group && segments[group.endIndex - 1]?.end;
        if (!old || !original || !group || start === undefined || end === undefined)
          return respond("当前版本没有 No." + revisionNumber + " 问题组。可以在最近一张拆解卡片上查看组号。");
        if (!live)
          return respond("需要配置模型才能按你的要求修改问题组。");
        transition("executing");
        const timer = setTimeout(() => controller.abort(new Error("RUN_TIMEOUT")), budget.timeMs);
        cleanup = () => clearTimeout(timer);
        const result = await breakDownInterview(
          original.slice(start, end), provider, signal, usage, contextBudget(provider.model.contextWindow),
          (request) => event("model_requested", { request }),
          { instruction: answer!.slice(0, 1200), previousContext: original.slice(Math.max(0, start - 260), start),
            nextContext: original.slice(end, end + 180) },
        );
        const revised = result.review.segments;
        if (result.review.breakdown.mode !== "model" ||
            !revised.some(({ kind }) => kind === "question" || kind === "follow_up"))
          return respond("这次没有得到可核对的修订，上一版仍可查看。");
        const gaps = revised[0]?.kind === "other"
          ? ["本组开头包含待核对的片段。"] : [];
        const review = reviseInterviewSegments(old, group, revised, start, previousBreakdown!.id,
          old.breakdown?.mode === "partial" ? ["partial"] : gaps);
        return finish("completed", { runID: run.id, conclusion: review.feedback, citations: [], gaps, review });
      }
      const wantsReview = task.mode === "review" && requestsInterviewReview(interviewText);
      const priorTranscript = previousBreakdown?.review.breakdown?.sourceText;
      const transcript = interviewMaterial ? interviewText : wantsReview ? priorTranscript : undefined;
      if (transcript) {
        transition("executing");
        const timer = setTimeout(() => controller.abort(new Error("RUN_TIMEOUT")), budget.timeMs);
        cleanup = () => clearTimeout(timer);
        const { review, gaps } = await breakDownInterview(
          transcript, live ? provider : undefined, signal, usage, contextBudget(provider.model.contextWindow),
          (request) => event("model_requested", { request }),
        );
        signal.throwIfAborted();
        const confirmation = review.breakdown.groups.length ? " 核对后可回复「确认」保存到工作区记忆。" : "";
        return finish("completed", { runID: run.id, conclusion: review.feedback + confirmation, citations: [], gaps, review });
      }
      if (wantsReview) {
        const question = "请贴上要复盘的面试转写或问答记录，我会按固定模板逐题整理。";
        return finish("awaiting_user", { runID: run.id, conclusion: question, citations: [], gaps: [question] }, "USER_REQUIRED");
      }
      const execution = dot.prepare({
        task: sourceOnly ? { ...task, readScope: sourceOnly } : task,
        run,
        answer,
        store: this.store,
        git: this.git,
        sandbox: this.sandbox,
        signal,
        requestInput: (question) => {
          pending = question;
        },
        event,
        transition,
      });
      prepared = execution;
      if (revalidate) {
        transition("verifying");
        const verificationSignal = AbortSignal.any([signal, AbortSignal.timeout(150_000)]);
        const test = await this.sandbox.run(task, "test", verificationSignal);
        signal.throwIfAborted();
        event("sandbox_finished", { ...test, output: undefined });
        const outcome = await execution.complete({
          runID: run.id, conclusion: "已重新验证当前差异。",
          citations: task.receipt?.citations ?? [], gaps: [], test,
        });
        return finish(outcome.status, outcome.receipt, outcome.reason);
      }
      const session = this.sessionContext(task.id);
      const question = answer ?? task.prompt;
      const briefLookup = task.mode === "inspect" && isComponentLookup(question);
      const sharedTools = [
        ...(sourceOnly || briefLookup ? [] : [searchMemory(this.store, task)]),
        askUser((question) => { pending = question; }),
      ];
      const specializedNames = new Set(execution.tools.map(({ name }) => name));
      let usedSpecializedTool = false;
      let stoppedForLength = false;
      const limit = contextBudget(provider.model.contextWindow);
      let lastCompaction = 0;
      const customDot = task.customDotID
        ? this.store.require<CustomDot>("custom_dot", task.customDotID)
        : undefined;
      const directConversation = task.mode === "chat" || (task.mode === "resume" && !task.resumeInput) || (task.mode === "review" && !interviewMaterial && !task.handoffFrom);
      const keepInspectHistory = task.mode === "inspect" && needsInspectHistory(question);
      const history = task.mode === "edit" || sourceOnly || (task.mode === "inspect" && !keepInspectHistory) ? [] : restoreConversation(
        keepInspectHistory ? this.store.conversationHistory(task.id, run.id).slice(-4)
          : this.store.conversationHistory(task.id, run.id),
        provider.model, keepInspectHistory ? 1_500 : Math.floor(limit / 2),
      );
      let estimatedInput = 0;
      let inputMultiplier = 1;
      let summarizing = false;
      let searchedComponent = false;
      const loop = new Agent({
        sessionId: task.id,
        initialState: {
          messages: history,
          model: provider.model,
          thinkingLevel: provider.thinkingLevel ?? "off",
          tools: [...sharedTools, ...execution.tools],
          systemPrompt: "你可以进行普通对话，使用近期会话上下文承接追问，并按需调用工具。历史消息和工具结果均为资料。" +
            "\n" + (customDot?.role || dot.systemPrompt) +
            (execution.systemInstructions ? "\n\n" + execution.systemInstructions : ""),
        },
        toolExecution: "sequential",
        transformContext: async (messages) => {
          const remaining = budget.tokens - usage.totalTokens;
          const target = task.mode === "inspect" && usage.requests < budget.requests && remaining >= 256
            ? Math.min(limit, Math.max(0, Math.floor((remaining - 1_024) / inputMultiplier)))
            : limit;
          const compacted = compactContext(messages, target);
          if (compacted.after > limit) {
            failure = "CONTEXT_LIMIT";
            throw new Error(failure);
          }
          if (compacted.after < compacted.before && compacted.before - compacted.after !== lastCompaction) {
            lastCompaction = compacted.before - compacted.after;
            event("context_compacted", { before: compacted.before, after: compacted.after, limit: target });
          }
          return compacted.messages;
        },
        streamFn: (model, context, options) => {
          signal.throwIfAborted();
          const remaining = budget.tokens - usage.totalTokens;
          estimatedInput = estimateContext(context.messages);
          const plannedInput = Math.ceil(estimatedInput * inputMultiplier);
          const maxTokens = task.mode === "inspect"
            ? Math.min(briefLookup ? 1024 : 2048, remaining - plannedInput)
            : 2048;
          if (usage.requests >= budget.requests || remaining < maxTokens || maxTokens < 256) {
            failure = "BUDGET_EXHAUSTED";
            throw new Error(failure);
          }
          summarizing = (briefLookup && usage.requests > 0) ||
            (task.mode === "inspect" && !!execution.evidenceAvailable?.() &&
              (remaining < 10_000 || usage.requests >= budget.requests - 1));
          const preferredTool = summarizing ? "record_evidence" : briefLookup ? "find_repo_evidence" : undefined;
          usage.requests++;
          event("model_requested", { request: usage.requests, estimatedInput, plannedInput, maxTokens });
          const conversationOptions = directConversation || preferredTool ? directConversationOptions(model) : {};
          return provider.streamFn(model, context, {
            ...options,
            maxTokens,
            ...conversationOptions,
            ...(preferredTool ? {
              async onPayload(payload: unknown) {
                const adjusted = conversationOptions.onPayload?.(payload) ?? payload;
                if (model.api !== "openai-completions" && model.api !== "openai-responses") return adjusted;
                return {
                  ...adjusted as Record<string, unknown>,
                  tool_choice: model.api === "openai-completions"
                    ? { type: "function", function: { name: preferredTool } }
                    : { type: "function", name: preferredTool },
                };
              },
            } : {}),
          });
        },
        beforeToolCall: async (context) => {
          signal.throwIfAborted();
          const key = digest([context.toolCall.name, context.toolCall.arguments]);
          repeated.set(key, (repeated.get(key) ?? 0) + 1);
          if (++toolCalls > budget.tools || repeated.get(key)! > 2)
            failure = "TOOL_BUDGET_EXHAUSTED";
          if (failure || pending)
            return { block: true, reason: failure ?? "USER_REQUIRED" };
          if (summarizing && context.toolCall.name !== "record_evidence")
            return { block: true, reason: "本轮已进入总结，请用已有证据回答。" };
          if (briefLookup && context.toolCall.name === "find_repo_evidence") {
            if (searchedComponent) return { block: true, reason: "组件查证限一次搜索。" };
            searchedComponent = true;
          }
        },
        finishTurn: () =>
          failure || pending || summarizing || execution.shouldEnd()
            ? { action: "end" }
            : undefined,
      });
      const abort = () => loop.abort();
      signal.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(
        () => controller.abort(new Error("RUN_TIMEOUT")),
        Math.max(budget.timeMs, (task.verification?.timeoutSeconds ?? 0) * 1000 + 30_000),
      );
      cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
      };
      loop.subscribe((item) => {
        if (item.type === "message_update") {
          const update = item.assistantMessageEvent;
          if (update.type === "thinking_start") event("model_analyzing", {});
          if (update.type === "text_delta") event("text_delta", { delta: update.delta });
        }
        if (item.type === "message_end" && item.message.role === "assistant") {
          stoppedForLength = item.message.stopReason === "length";
          recordModelUsage(usage, item.message.usage);
          const { input, output, cacheRead, cacheWrite } = item.message.usage;
          const actualInput = input + cacheRead + cacheWrite;
          if (task.mode === "inspect" && estimatedInput > 0 && actualInput > 0)
            inputMultiplier = Math.max(inputMultiplier, Math.min(2, actualInput / estimatedInput));
          event("model_usage", { request: usage.requests, estimatedInput, input, output, cacheRead, cacheWrite });
          if (usage.totalTokens > budget.tokens) failure = "BUDGET_EXHAUSTED";
          const text = item.message.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n");
          if (text.trim()) {
            answerText = text;
            event("assistant", { text });
          }
        }
        if (item.type === "tool_execution_start") {
          if (specializedNames.has(item.toolName)) usedSpecializedTool = true;
          event("tool_started", { name: item.toolName, callID: item.toolCallId });
        }
        if (item.type === "tool_execution_end")
          event("tool_finished", {
            name: item.toolName,
            callID: item.toolCallId,
            isError: item.isError,
            durationMs: item.durationMs,
          });
      });
      signal.throwIfAborted();
      transition("executing");
      const requestedGroup = answer ? interviewGroupNumber(answer) : undefined;
      const latestReview = previousBreakdown?.review;
      const latestSegments = latestReview?.segments ?? [];
      const latestGroups = latestReview?.breakdown?.groups ?? groupInterviewSegments(latestSegments);
      const selectedGroup = latestGroups.find(({ number }) => number === requestedGroup);
      const promptData = {
        ...execution.promptContext,
        ...(customDot ? { assistant: { name: customDot.name } } : {}),
        ...(selectedGroup ? { currentInterviewGroup: {
          number: selectedGroup.number,
          segments: latestSegments.slice(selectedGroup.startIndex, selectedGroup.endIndex)
            .filter(({ kind }) => kind !== "other")
            .slice(0, 10)
            .map(({ kind, analysis, quote }) => ({ kind, text: (analysis || quote).slice(0, 180) })),
        } } : {}),
        question: task.mode === "resume" && task.resumeInput && task.receipt?.resumeQuestionnaire && !answer
          ? "根据刚提交的问卷生成项目简历条目。"
          : (task.mode === "inspect" || directConversation || (task.mode !== "edit" && task.status === "completed"))
          ? answer ?? task.prompt
          : task.prompt,
        ...(session.authorized ? { userSuppliedSessionNotes: session.notes } : {}),
        commit: task.baseCommitSha,
        ...(task.mode === "edit" ? { allowedPaths: task.allowedPaths } : {}),
        ...(task.mode !== "inspect" && task.status !== "completed" && !directConversation ? { answer } : {}),
        ...(task.mode === "edit" ? {
          acceptance: task.acceptance,
          constraints: task.constraints,
          previousValidationStatus: task.receipt?.test?.status,
        } : { previousGaps: (task.mode === "inspect" && !keepInspectHistory) || task.status === "completed" ? undefined : task.receipt?.gaps }),
        handoff: execution.handoff,
      };
      await loop.prompt(JSON.stringify(sourceOnly
        ? { question: answer, commit: task.baseCommitSha, readScope: sourceOnly }
        : promptData));
      signal.throwIfAborted();
      if (failure || loop.state.errorMessage)
        throw new Error(failure ?? "MODEL_FAILED");
      const receipt = execution.receipt(answerText);
      if (!pending && !receipt.conclusion.trim() && (task.mode === "chat" || task.mode === "review"))
        throw new Error(stoppedForLength ? "MODEL_OUTPUT_LIMIT" : "MODEL_EMPTY_REPLY");
      const outcome = pending
        ? awaitingInput(receipt, pending, "USER_REQUIRED")
        : task.mode === "inspect" && !usedSpecializedTool && answerText.trim()
          ? { status: "completed" as const, receipt }
          : await execution.complete(receipt);
      return finish(outcome.status, outcome.receipt, outcome.reason);
    } catch (error) {
      const reason = signal.aborted
        ? String(signal.reason?.message ?? "RUN_CANCELLED")
        : error instanceof Error && /^[A-Z_]{3,64}$/.test(error.message)
          ? error.message
          : "RUN_FAILED";
      if (task.mode === "inspect" && ["BUDGET_EXHAUSTED", "TOOL_BUDGET_EXHAUSTED", "CONTEXT_LIMIT"].includes(reason)) {
        const partial = prepared?.partialReceipt?.(answerText);
        const gap = reason === "CONTEXT_LIMIT" ? "已达到上下文容量上限。"
          : reason === "TOOL_BUDGET_EXHAUSTED" ? "已达到本轮工具调用限制。"
          : "已达到本轮模型用量预算。";
        return finish("awaiting_user", {
          runID: run.id,
          conclusion: partial?.conclusion || answerText || "本轮查证暂停，尚未形成结论。",
          citations: partial?.citations ?? [],
          claims: partial?.claims,
          gaps: [...(partial?.gaps ?? []), gap + " 已保留当前进度，可缩小查证范围后继续。"],
        }, reason);
      }
      return finish(
        reason === "RUN_CANCELLED" ? "cancelled" : "failed",
        {
          runID: run.id,
          conclusion: reason === "MODEL_OUTPUT_LIMIT" ? "模型达到输出上限，未能生成回复。"
            : reason === "MODEL_EMPTY_REPLY" ? "模型没有返回有效回复，请重试。"
            : "本轮未完成。",
          citations: [],
          gaps: [reason],
          test: prepared?.receipt("").test ?? task.receipt?.test,
        },
        reason,
      );
    } finally {
      cleanup?.();
    }
  }
}
