import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { propagation, ROOT_CONTEXT, SpanStatusCode, trace, type Span, type SpanContext } from "@opentelemetry/api";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { createAssistantMessageEventStream, type AssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Run, Task, TaskStatus } from "../types.js";
import type { PiModel } from "./model.js";
import { estimateDeepSeekCost } from "./deepseek-pricing.js";
import { deepSeekUsage } from "./deepseek-usage.js";
import type { GroupTurn, SerializedSpanContext } from "./group-turn.js";

type Metadata = Record<string, string | number | boolean | null | undefined>;
const prefix = "langfuse.observation.";
export const tracerName = "personal-dot";

export function observeFirstText(original: AssistantMessageEventStream, onFirstText: () => void) {
  const stream = createAssistantMessageEventStream();
  const forward = async () => {
    let seenText = false;
    for await (const event of original) {
      if (!seenText && event.type === "text_delta" && event.delta.trim()) {
        seenText = true;
        onFirstText();
      }
      stream.push(event);
      if (event.type === "done" || event.type === "error") return;
    }
    stream.end(await original.result());
  };
  const result = forward().then(() => original.result()).catch((error: unknown) => {
    stream.end();
    throw error;
  });
  // Observe early failures while preserving the rejection for result() callers.
  void result.catch(() => {});
  stream.result = () => result;
  return stream;
}

function metadata(span: Span, data: Metadata) {
  for (const [key, value] of Object.entries(data)) {
    if (value != null) span.setAttribute(prefix + "metadata." + key, value);
  }
}

function errorStatus(span: Span, code: string) {
  span.setStatus({ code: SpanStatusCode.ERROR });
  span.setAttribute(prefix + "level", "ERROR");
  span.setAttribute(prefix + "status_message", code);
}

export class RunTracing {
  private readonly tracer;
  private readonly scope = new AsyncLocalStorage<Span>();
  private readonly runs = new AsyncLocalStorage<{ runID?: string; rootRunID?: string; turnID?: string }>();

  constructor(private readonly provider: NodeTracerProvider,
    private readonly outer?: { span: Span; metadata: (type: string) => Metadata }) {
    this.tracer = provider.getTracer(tracerName);
  }

  private start(name: string, type: "agent" | "generation" | "tool" | "span", link?: SpanContext) {
    // Explicit links (a completed group route) take precedence over the enclosing trace.
    const parent = this.scope.getStore() ?? (link ? undefined : this.outer?.span);
    let context = parent ? trace.setSpan(ROOT_CONTEXT, parent) : ROOT_CONTEXT;
    if (!parent && link) {
      // The route span has ended. Tell the Langfuse processor that this trace already has a root.
      context = propagation.setBaggage(trace.setSpanContext(context, link),
        propagation.createBaggage({ langfuse_trace_id: { value: link.traceId } }));
    }
    const span = this.tracer.startSpan(name, { attributes: { [prefix + "type"]: type } }, context);
    if (this.outer) metadata(span, this.outer.metadata(type));
    return span;
  }

  private async observe<T>(
    name: string,
    type: "agent" | "tool" | "span",
    work: (span: Span) => Promise<T>,
    link?: SpanContext,
    failureCode?: (error: unknown) => string,
  ): Promise<T> {
    const span = this.start(name, type, link);
    try {
      return await this.scope.run(span, () => work(span));
    } catch (error) {
      errorStatus(span, failureCode?.(error) ?? "EXCEPTION");
      throw error;
    } finally {
      span.end();
    }
  }

  async route(turnID: string, groupID: string, model: PiModel | undefined, decide: (model?: PiModel) => Promise<GroupTurn["route"]>) {
    return this.observe("personal-dot.group.route", "span", (span) => this.runs.run({ turnID }, async () => {
      if (!this.outer) span.setAttribute("session.id", groupID);
      metadata(span, { turn_id: turnID, group_id: groupID });
      const provider = model && this.model(model, undefined, () => ({ phase: "group_route" }));
      const route = await decide(provider);
      metadata(span, { status: route.action, owner_dot_id: "ownerId" in route ? route.ownerId : undefined });
      const { traceId, spanId, traceFlags, isRemote } = span.spanContext();
      const parent: SerializedSpanContext = { traceId, spanId, traceFlags, isRemote };
      return { route, parent };
    }));
  }

  run(task: Task, run: Run, model: PiModel, live: boolean, work: (span: Span) => Promise<void>, turn?: GroupTurn) {
    const root = !this.outer && !this.scope.getStore() && !turn?.parent;
    const parent = this.runs.getStore();
    const rootRunID = parent?.rootRunID ?? run.id;
    const turnID = turn?.id ?? parent?.turnID;
    const name = "personal-dot." + task.dotID + "." + task.mode;
    return this.observe(name, "agent", (span) => {
      if (root) {
        span.setAttribute("langfuse.trace.name", name);
        span.setAttribute("session.id", task.id);
        span.setAttribute("langfuse.trace.tags", [task.dotID, task.mode, live ? "live" : "fixture"]);
      }
      metadata(span, {
        task_id: task.id,
        run_id: run.id,
        root_run_id: rootRunID,
        parent_run_id: parent?.runID,
        turn_id: turnID,
        delegation_id: task.collaboration?.requestID,
        group_id: task.groupID,
        mode: task.mode,
        dot: task.dotID,
        dot_id: task.customDotID ?? task.dotID,
        model: model.model.id,
        thinking_level: model.thinkingLevel ?? "off",
        source: live ? "provider" : "fixture",
      });
      return this.runs.run({ runID: run.id, rootRunID, turnID }, () => work(span));
    }, turn?.parent);
  }

  finish(span: Span | undefined, status: TaskStatus, reason: string | undefined, counts: Metadata) {
    if (!span) return;
    metadata(span, { status, reason, ...counts });
    if (status === "failed") errorStatus(span, reason ?? "RUN_FAILED");
    else if (reason) {
      span.setAttribute(prefix + "level", "WARNING");
      span.setAttribute(prefix + "status_message", reason);
    }
  }

  step<T>(name: string, work: () => Promise<T>) {
    return this.observe(name, "span", work);
  }

  resumePdf<T>(provider: PiModel, signal: AbortSignal, work: (provider: PiModel) => Promise<T>,
    failureCode: (error: unknown) => string) {
    return this.observe("personal-dot.resume.pdf", "span", async (span) => {
      metadata(span, { dot_id: "resume", source: "provider" });
      const result = await work(this.model(provider, signal, () => ({ phase: "resume_pdf_cleanup" })));
      metadata(span, { status: "completed" });
      return result;
    }, undefined, failureCode);
  }

  model(provider: PiModel, signal: AbortSignal | undefined, requestInfo: () => Metadata): PiModel {
    return {
      ...provider,
      streamFn: async (model, context, options) => {
        const effectiveSignal = signal && options?.signal
          ? AbortSignal.any([signal, options.signal])
          : signal ?? options?.signal;
        effectiveSignal?.throwIfAborted();
        const startedAt = new Date();
        const span = this.start("model.generate", "generation");
        span.setAttribute(prefix + "model.name", model.id);
        metadata(span, {
          ...requestInfo(),
          api: model.api,
          model_request_id: randomUUID(),
          run_id: this.runs.getStore()?.runID,
          root_run_id: this.runs.getStore()?.rootRunID,
          turn_id: this.runs.getStore()?.turnID,
        });
        if (options?.maxTokens !== undefined)
          span.setAttribute(prefix + "model.parameters", JSON.stringify({ maxTokens: options.maxTokens }));

        let ended = false;
        const end = () => {
          if (ended) return;
          ended = true;
          effectiveSignal?.removeEventListener("abort", abort);
          span.end();
        };
        const abort = () => {
          span.setAttribute(prefix + "status_message", "ABORTED");
          span.setAttribute(prefix + "level", "WARNING");
          end();
        };
        effectiveSignal?.addEventListener("abort", abort, { once: true });
        if (effectiveSignal?.aborted) {
          abort();
          effectiveSignal.throwIfAborted();
        }

        try {
          const original = await provider.streamFn(model, context, options);
          const stream = observeFirstText(original, () => {
            if (!ended) span.setAttribute(prefix + "completion_start_time", new Date(Date.now()).toISOString());
          });
          void stream.result().then((message) => {
            if (ended) return;
            const { input, output, cacheRead, cacheWrite, cost } = message.usage;
            const raw = deepSeekUsage(message.usage);
            if (raw !== undefined) metadata(span, { usage_reported: raw !== null });
            if (raw !== null) span.setAttribute(prefix + "usage_details", JSON.stringify(raw ? {
              input: raw.input,
              output: raw.output,
              input_cached_tokens: raw.hit ?? (raw.miss !== undefined ? raw.input - raw.miss : undefined),
              total: raw.total,
            } : {
              input: input + cacheRead + cacheWrite, output, input_cached_tokens: cacheRead,
              input_cache_write_tokens: cacheWrite, total: message.usage.totalTokens || input + cacheRead + cacheWrite + output,
            }));
            if (raw === undefined && cost.total > 0) {
              span.setAttribute(prefix + "cost_details", JSON.stringify({ total: cost.total }));
            } else if (raw && (raw.hit !== undefined || raw.miss !== undefined || raw.input === 0)) {
              const miss = raw.miss ?? raw.input - (raw.hit ?? 0);
              const estimate = estimateDeepSeekCost(model, {
                input: miss, output: raw.output, cacheRead: raw.hit ?? raw.input - miss, cacheWrite: 0,
              }, startedAt);
              if (estimate) {
                span.setAttribute(prefix + "cost_details", JSON.stringify(estimate.cost));
                metadata(span, { cost_source: "deepseek_public_rates", pricing_tier: estimate.tier });
              }
            }
            metadata(span, { stop_reason: message.stopReason });
            if (message.stopReason === "error") errorStatus(span, "MODEL_ERROR");
            else if (message.stopReason === "aborted" || message.stopReason === "length")
              span.setAttribute(prefix + "level", "WARNING");
            end();
          }).catch(() => {
            if (!ended) errorStatus(span, "MODEL_ERROR");
            end();
          });
          return stream;
        } catch (error) {
          if (!ended) errorStatus(span, "MODEL_ERROR");
          end();
          throw error;
        }
      },
    };
  }

  tool(tool: AgentTool<any>): AgentTool<any> {
    return {
      ...tool,
      execute: (callID, params, signal, onUpdate) => this.observe(tool.name, "tool", (span) => {
        metadata(span, { call_id: callID });
        return tool.execute(callID, params, signal, onUpdate);
      }),
    };
  }

  close() {
    return this.provider.shutdown();
  }
}

export function langfuseConfiguration(env = process.env) {
  const publicKey = env.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = env.LANGFUSE_SECRET_KEY?.trim();
  if (!publicKey && !secretKey) return;
  if (!publicKey || !secretKey) throw new Error("LANGFUSE_CONFIG_INCOMPLETE");
  const url = URL.parse(env.LANGFUSE_BASE_URL?.trim() || "https://cloud.langfuse.com");
  if (!url || url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))))
    throw new Error("LANGFUSE_BASE_URL_INVALID");
  return { publicKey, secretKey, baseUrl: url.href.replace(/\/+$/, "") };
}

export function configuredTraceProvider(env = process.env, environment?: string) {
  const config = langfuseConfiguration(env);
  if (!config) return;
  const processor = new LangfuseSpanProcessor({
    ...config,
    environment,
    mediaUploadEnabled: false,
    shouldExportSpan: ({ otelSpan }) => otelSpan.instrumentationScope.name === tracerName,
  });
  return new NodeTracerProvider({ spanProcessors: [processor] });
}

export function configuredTracing(env = process.env) {
  const provider = configuredTraceProvider(env);
  if (provider) return new RunTracing(provider);
}
