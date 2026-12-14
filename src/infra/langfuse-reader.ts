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
  completionStartTime?: string;
  endTime?: string;
  model?: string;
  totalCost?: number;
  usageDetails?: Record<string, number>;
  costDetails?: Record<string, number>;
  metadata?: Record<string, unknown>;
};

export type DashboardScope = "daily" | "evaluation";
const prefixes = { daily: "personal-dot.", evaluation: "personal-dot-eval." };
const rootName = /^personal-dot(?:-eval)?\.[\w-]+\.[\w-]+$/;
function inScope(name: string | undefined, scope: DashboardScope) {
  return name?.startsWith(prefixes[scope]) && rootName.test(name);
}
const fields = "core,basic,time,metadata,model,usage,metrics";
const rootFilter = (scope: DashboardScope) => JSON.stringify([
  { column: "name", type: "string", operator: "starts with", value: prefixes[scope] },
]);
export const dashboardWindows = [1, 7, 30] as const;
export type DashboardWindow = typeof dashboardWindows[number];
const dashboardTTL = 10_000;
const rootLimits = { rows: 200, pages: 8 };
const childLimits = { rows: 2_000, pages: 12 };
const traceBatchSize = 30;

export class LangfuseRateLimit extends Error {
  readonly statusCode = 429;

  constructor(readonly retryAfter: number) {
    super("LANGFUSE_RATE_LIMITED");
  }
}

function summary(observation: Observation) {
  const { id, traceId, parentObservationId, name, type, level, statusMessage, startTime, endTime,
    model, totalCost, usageDetails, costDetails, metadata } = observation;
  const duration = Date.parse(endTime ?? "") - Date.parse(startTime);
  const firstTextMs = Date.parse(observation.completionStartTime ?? "") - Date.parse(startTime);
  const usageReported = typeof metadata?.usage_reported === "boolean" ? metadata.usage_reported
    : typeof metadata?.reported_model_requests === "number" && typeof metadata?.model_requests === "number" &&
        metadata.model_requests > 0
      ? metadata.reported_model_requests > 0
      : undefined;
  return {
    id, traceId, parentObservationId, name, type, level, startTime, model,
    isRoot: observation.isRootObservation ?? !parentObservationId,
    durationMs: Number.isFinite(duration) ? Math.max(0, duration) : null,
    firstTextMs: type === "GENERATION" && firstTextMs >= 0 ? firstTextMs : undefined,
    status: metadata?.status,
    reason: metadata?.reason ?? statusMessage,
    stopReason: metadata?.stop_reason,
    phase: metadata?.phase,
    source: metadata?.source,
    evalBatch: typeof metadata?.eval_batch === "string" ? metadata.eval_batch : undefined,
    evalCase: typeof metadata?.eval_case === "string" ? metadata.eval_case : undefined,
    evalTurn: typeof metadata?.eval_turn === "number" ? metadata.eval_turn : undefined,
    evalRequest: typeof metadata?.eval_request === "number" ? metadata.eval_request : undefined,
    matched: typeof metadata?.matched === "number" ? metadata.matched : undefined,
    goals: typeof metadata?.goals === "number" ? metadata.goals : undefined,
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
  private readonly dashboardCache = new Map<string, {
    expires: number;
    value: Awaited<ReturnType<LangfuseReader["loadDashboard"]>>;
  }>();
  private readonly dashboardRequests = new Map<string, ReturnType<LangfuseReader["loadDashboard"]>>();
  private retryAt = 0;

  constructor(private readonly settings: Settings) {
    this.settings = { ...settings, baseUrl: settings.baseUrl.replace(/\/+$/, "") };
  }

  private async page(params: Record<string, string>, cursor?: string, deadline?: AbortSignal) {
    const retryAfter = Math.ceil((this.retryAt - Date.now()) / 1000);
    if (retryAfter > 0) throw new LangfuseRateLimit(retryAfter);
    const query = new URLSearchParams({ fields, ...params });
    if (cursor) query.set("cursor", cursor);
    const { baseUrl, publicKey, secretKey } = this.settings;
    try {
      const timeout = AbortSignal.timeout(8_000);
      const response = await fetch(baseUrl + "/api/public/v2/observations?" + query, {
        headers: { Authorization: "Basic " + Buffer.from(publicKey + ":" + secretKey).toString("base64") },
        redirect: "error",
        signal: deadline ? AbortSignal.any([timeout, deadline]) : timeout,
      });
      if (response.status === 429) {
        await response.body?.cancel().catch(() => {});
        const retry = response.headers.get("Retry-After");
        const delay = retry === null ? 5 : /^\d+$/.test(retry) ? Number(retry)
          : (Date.parse(retry) - Date.now()) / 1000;
        const seconds = Number.isFinite(delay) ? Math.max(1, Math.min(60, Math.ceil(delay))) : 5;
        this.retryAt = Math.max(this.retryAt, Date.now() + seconds * 1000);
        throw new LangfuseRateLimit(seconds);
      }
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => {});
        throw new Error("LANGFUSE_AUTH_FAILED");
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error("LANGFUSE_READ_FAILED");
      }
      const data = await response.json() as { data: Observation[]; meta?: { cursor?: string } };
      if (!Array.isArray(data.data)) throw new Error("LANGFUSE_READ_FAILED");
      return data;
    } catch (error) {
      if (error instanceof LangfuseRateLimit || (error instanceof Error && error.message === "LANGFUSE_AUTH_FAILED")) throw error;
      throw new Error("LANGFUSE_READ_FAILED", { cause: error });
    }
  }

  async recent(scope: DashboardScope = "daily") {
    const data = await this.page({
      limit: "30", isRootObservation: "true", filter: rootFilter(scope),
    });
    return data.data.filter(({ name, traceId }) => !!traceId && inScope(name, scope)).map(summary);
  }

  async detail(traceId: string) {
    const byId = new Map<string, Observation>();
    const seenCursors = new Set<string>();
    const deadline = AbortSignal.timeout(20_000);
    let cursor: string | undefined;
    for (let index = 0; index < 5; index++) {
      const page = await this.page({ traceId, limit: "100" }, cursor, deadline);
      for (const item of page.data) {
        if (item.traceId === traceId && !byId.has(item.id)) byId.set(item.id, item);
      }
      cursor = page.meta?.cursor || undefined;
      if (!cursor) break;
      if (seenCursors.has(cursor)) break;
      seenCursors.add(cursor);
    }
    const hasRoot = (items: Observation[]) =>
      items.some((item) => (item.isRootObservation ?? !item.parentObservationId) && rootName.test(item.name ?? ""));
    let observations = [...byId.values()];
    if (cursor && !hasRoot(observations)) {
      const rootPage = await this.page({ traceId, isRootObservation: "true", limit: "10" }, undefined, deadline);
      for (const item of rootPage.data) {
        if (item.traceId === traceId && !byId.has(item.id)) byId.set(item.id, item);
      }
      observations = [...byId.values()];
    }
    if (!hasRoot(observations)) throw new Error("NOT_FOUND");
    return { observations: observations.map(summary), truncated: !!cursor };
  }

  dashboard(days: DashboardWindow = 7, scope: DashboardScope = "daily") {
    const key = scope + "-" + days;
    const cached = this.dashboardCache.get(key);
    if (cached && cached.expires > Date.now()) return Promise.resolve(cached.value);
    const active = this.dashboardRequests.get(key);
    if (active) return active;
    const request = this.loadDashboard(days, scope).then((value) => {
      this.dashboardCache.set(key, { value, expires: Date.now() + dashboardTTL });
      return value;
    }).finally(() => this.dashboardRequests.delete(key));
    this.dashboardRequests.set(key, request);
    return request;
  }

  private async loadDashboard(days: DashboardWindow, scope: DashboardScope) {
    const end = Date.now();
    const window = { days, from: new Date(end - days * 86_400_000).toISOString(), to: new Date(end).toISOString() };
    const deadline = AbortSignal.timeout(20_000);
    const roots = new Map<string, Observation>();
    const rootScan = await this.scan({
      isRootObservation: "true", filter: rootFilter(scope), fromStartTime: window.from, toStartTime: window.to,
    }, rootLimits, deadline, (item) => {
      if (!item.traceId || !inScope(item.name, scope) || roots.has(item.traceId)) return false;
      roots.set(item.traceId, item);
      return true;
    });

    const traceIDs = [...roots.keys()];
    const rootIDs = new Set([...roots.values()].map(({ id }) => id));
    const children = new Map<string, Observation>();
    let childPages = 0;
    let childrenTruncated = false;
    for (let index = 0; index < traceIDs.length; index += traceBatchSize) {
      if (childPages >= childLimits.pages || children.size >= childLimits.rows) {
        childrenTruncated = true;
        break;
      }
      const batch = new Set(traceIDs.slice(index, index + traceBatchSize));
      const filter = JSON.stringify([
        { column: "traceId", type: "stringOptions", operator: "any of", value: [...batch] },
      ]);
      try {
        const scan = await this.scan({ filter }, {
          pages: childLimits.pages - childPages, rows: childLimits.rows - children.size,
        }, deadline, (item) => {
          if (!item.traceId || !batch.has(item.traceId) || rootIDs.has(item.id)) return false;
          const key = item.traceId + ":" + item.id;
          if (children.has(key)) return false;
          children.set(key, item);
          return true;
        });
        childPages += scan.pages;
        childrenTruncated ||= scan.truncated;
      } catch (error) {
        if (deadline.aborted && !(error instanceof LangfuseRateLimit)) {
          childrenTruncated = true;
          break;
        }
        throw error;
      }
    }
    const runs = [...roots.values()].map(summary).sort((a, b) => Date.parse(b.startTime) - Date.parse(a.startTime));
    return {
      window, runs, observations: [...children.values()].map(summary),
      truncated: rootScan.truncated || childrenTruncated,
      rootsTruncated: rootScan.truncated, childrenTruncated,
    };
  }

  private async scan(
    params: Record<string, string>, limits: { rows: number; pages: number }, deadline: AbortSignal,
    accept: (item: Observation) => boolean,
  ) {
    const seen = new Set<string>();
    let cursor: string | undefined;
    let rows = 0;
    for (let pages = 1; pages <= limits.pages; pages++) {
      const limit = Math.min(200, limits.rows - rows);
      const page = await this.page({ ...params, limit: String(limit) }, cursor, deadline);
      for (const item of page.data) {
        if (rows === limits.rows) return { pages, truncated: true };
        if (accept(item)) rows++;
      }
      cursor = page.meta?.cursor || undefined;
      if (!cursor) return { pages, truncated: false };
      if (seen.has(cursor) || rows === limits.rows) return { pages, truncated: true };
      seen.add(cursor);
    }
    return { pages: limits.pages, truncated: true };
  }
}
