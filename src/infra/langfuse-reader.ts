type Settings = { baseUrl: string; publicKey: string; secretKey: string };
type Observation = {
  id: string;
  traceId: string | null;
  parentObservationId: string | null;
  isRootObservation?: boolean;
  name?: string;
  type: string;
  level?: string;
  statusMessage?: string;
  startTime: string;
  endTime?: string;
  model?: string;
  totalCost?: number;
  usageDetails?: Record<string, number>;
  costDetails?: Record<string, number>;
  metadata?: Record<string, unknown>;
};

const rootName = /^personal-dot\.[\w-]+\.[\w-]+$/;
const fields = "core,basic,time,metadata,model,usage,metrics";
const rootFilter = JSON.stringify([
  { column: "name", type: "string", operator: "starts with", value: "personal-dot." },
]);

function summary(observation: Observation) {
  const { id, traceId, parentObservationId, name, type, level, statusMessage, startTime, endTime,
    model, totalCost, usageDetails, costDetails, metadata } = observation;
  const duration = Date.parse(endTime ?? "") - Date.parse(startTime);
  const usageReported = typeof metadata?.usage_reported === "boolean" ? metadata.usage_reported
    : typeof metadata?.reported_model_requests === "number" && typeof metadata?.model_requests === "number" &&
        metadata.model_requests > 0
      ? metadata.reported_model_requests > 0
      : undefined;
  return {
    id, traceId, parentObservationId, name, type, level, startTime, model,
    isRoot: observation.isRootObservation ?? !parentObservationId,
    durationMs: Number.isFinite(duration) ? Math.max(0, duration) : null,
    status: metadata?.status,
    reason: metadata?.reason ?? statusMessage,
    stopReason: metadata?.stop_reason,
    phase: metadata?.phase,
    source: metadata?.source,
    taskID: typeof metadata?.task_id === "string" ? metadata.task_id : undefined,
    runID: typeof metadata?.run_id === "string" ? metadata.run_id : undefined,
    turnID: typeof metadata?.turn_id === "string" ? metadata.turn_id : undefined,
    routeOwnerID: typeof metadata?.owner_dot_id === "string" ? metadata.owner_dot_id : undefined,
    parentRunID: typeof metadata?.parent_run_id === "string" ? metadata.parent_run_id : undefined,
    rootRunID: typeof metadata?.root_run_id === "string" ? metadata.root_run_id : undefined,
    delegationID: typeof metadata?.delegation_id === "string" ? metadata.delegation_id : undefined,
    modelRequestID: typeof metadata?.model_request_id === "string" ? metadata.model_request_id : undefined,
    dotID: typeof metadata?.dot_id === "string" ? metadata.dot_id
      : typeof metadata?.dot === "string" ? metadata.dot : undefined,
    groupID: typeof metadata?.group_id === "string" ? metadata.group_id : undefined,
    usageReported,
    partialUsage: typeof metadata?.reported_model_requests === "number" && typeof metadata?.model_requests === "number" &&
      metadata.reported_model_requests > 0 && metadata.reported_model_requests < metadata.model_requests,
    tokens: usageReported === false ? undefined : usageDetails?.total ?? metadata?.total_tokens,
    inputTokens: usageReported === false ? undefined : usageDetails?.input,
    outputTokens: usageReported === false ? undefined : usageDetails?.output,
    cachedTokens: usageReported === false ? undefined : usageDetails?.input_cached_tokens,
    cost: totalCost ?? costDetails?.total,
    estimatedCost: metadata?.cost_source === "deepseek_public_rates",
    modelRequests: metadata?.model_requests,
    toolCalls: metadata?.tool_calls,
  };
}

export class LangfuseReader {
  constructor(private readonly settings: Settings) {}

  private async page(params: Record<string, string>, cursor?: string) {
    const query = new URLSearchParams({ fields, ...params });
    if (cursor) query.set("cursor", cursor);
    const { baseUrl, publicKey, secretKey } = this.settings;
    try {
      const response = await fetch(baseUrl + "/api/public/v2/observations?" + query, {
        headers: { Authorization: "Basic " + Buffer.from(publicKey + ":" + secretKey).toString("base64") },
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      });
      if (response.status === 401 || response.status === 403) throw new Error("LANGFUSE_AUTH_FAILED");
      if (!response.ok) throw new Error("LANGFUSE_READ_FAILED");
      const data = await response.json() as { data: Observation[]; meta?: { cursor?: string } };
      if (!Array.isArray(data.data)) throw new Error("LANGFUSE_READ_FAILED");
      return data;
    } catch (error) {
      if (error instanceof Error && error.message === "LANGFUSE_AUTH_FAILED") throw error;
      throw new Error("LANGFUSE_READ_FAILED");
    }
  }

  async recent() {
    const data = await this.page({
      limit: "30", isRootObservation: "true", filter: rootFilter,
    });
    return data.data.filter(({ name, traceId }) => !!traceId && rootName.test(name ?? "")).map(summary);
  }

  async detail(traceId: string) {
    const observations: Observation[] = [];
    let cursor: string | undefined;
    for (let index = 0; index < 5; index++) {
      const page = await this.page({ traceId, limit: "100" }, cursor);
      observations.push(...page.data.filter((item) => item.traceId === traceId));
      cursor = page.meta?.cursor || undefined;
      if (!cursor) break;
    }
    if (!observations.some((item) =>
      (item.isRootObservation ?? !item.parentObservationId) && rootName.test(item.name ?? "")))
      throw new Error("NOT_FOUND");
    return { observations: observations.map(summary), truncated: !!cursor };
  }

  async dashboard() {
    const runs = new Map<string, ReturnType<typeof summary>>();
    const observations: ReturnType<typeof summary>[] = [];
    for await (const roots of this.pages({ limit: "30", isRootObservation: "true", filter: rootFilter })) {
      const traceIDs = new Set<string>();
      for (const root of roots) {
        if (!root.traceId || !rootName.test(root.name ?? "") || runs.has(root.traceId)) continue;
        runs.set(root.traceId, summary(root));
        traceIDs.add(root.traceId);
      }
      if (!traceIDs.size) continue;
      const filter = JSON.stringify([
        { column: "traceId", type: "stringOptions", operator: "any of", value: [...traceIDs] },
      ]);
      for await (const items of this.pages({ filter, limit: "200" })) {
        observations.push(...items.filter(({ traceId }) => traceId && traceIDs.has(traceId)).map(summary));
      }
    }
    return { runs: [...runs.values()].sort((a, b) => b.startTime.localeCompare(a.startTime)), observations, truncated: false };
  }

  private async *pages(params: Record<string, string>) {
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.page(params, cursor);
      yield page.data;
      cursor = page.meta?.cursor || undefined;
      if (cursor) {
        if (seen.has(cursor)) throw new Error("LANGFUSE_READ_FAILED");
        seen.add(cursor);
      }
    } while (cursor);
  }
}
