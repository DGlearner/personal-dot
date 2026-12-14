import type { Span } from "@opentelemetry/api";
import type { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { configuredTraceProvider, RunTracing, tracerName } from "../../src/infra/langfuse.js";

type Case = {
  name: string; code: string; revision: string; runner: "flash" | "live" | "cache";
  id: string; dot: string;
};
type Score = { passed: boolean; goals: number; matched: number; requests: number; tools: number };

/** A batch is one session. Each synthetic case owns one root, including all of its turns. */
class EvaluationTracing extends RunTracing {
  private readonly root: Span;
  readonly traceID: string;
  private scored = false;
  private currentTurn = 1;
  private request = 0;
  set turn(value: number) {
    this.currentTurn = value;
    this.request = 0;
  }

  constructor(provider: NodeTracerProvider, spec: Case) {
    const name = "personal-dot-eval." + spec.dot + "." + spec.id;
    const root = provider.getTracer(tracerName).startSpan(name, { attributes: {
      "langfuse.observation.type": "span",
      "langfuse.trace.name": name,
      "langfuse.trace.tags": ["evaluation", spec.runner, spec.dot],
      "session.id": spec.name,
      "langfuse.observation.metadata.eval_batch": spec.name,
      "langfuse.observation.metadata.eval_case": spec.id,
      "langfuse.observation.metadata.eval_runner": spec.runner,
      "langfuse.observation.metadata.eval_revision": spec.revision,
      "langfuse.observation.metadata.eval_code": spec.code.slice(0, 12),
      "langfuse.observation.metadata.dot_id": spec.dot,
      "langfuse.observation.metadata.source": "provider",
    } });
    super(provider, { span: root, metadata: (type) => ({
      eval_batch: spec.name, eval_case: spec.id, eval_turn: this.currentTurn,
      eval_request: type === "generation" ? ++this.request : undefined,
    }) });
    this.root = root;
    this.traceID = root.spanContext().traceId;
  }

  score({ passed, goals, matched, requests, tools }: Score) {
    this.scored = true;
    this.finish(this.root, passed ? "completed" : "failed", passed ? undefined : "EVAL_CHECK_FAILED", {
      passed, goals, matched, goal_coverage: goals ? matched / goals : undefined,
      model_requests: requests, tool_calls: tools, eval_turns: this.currentTurn,
    });
  }

  override close() {
    if (!this.scored) this.finish(this.root, "failed", "EVAL_INCOMPLETE", {});
    this.root.end();
    return super.close();
  }
}

export function evaluationTracing(spec: Case, env = process.env) {
  if (env.PERSONAL_DOT_EVAL_TRACING === "0") return;
  const provider = configuredTraceProvider(env, "evaluation");
  if (provider) return new EvaluationTracing(provider, spec);
}
