export const failed = (item) =>
  item.level === "ERROR" || item.status === "failed" || item.status === "unavailable";

const usageTotals = () => ({
  tokens: 0, cached: 0, input: 0, measured: false, reported: 0, missing: 0,
});
const cacheTotals = () => ({ cached: 0, input: 0, count: 0, missing: 0 });

export function summarizeRuns(runs, observations, truncated = false) {
  const board = new Map(runs.map((run) => [run.traceId, { run, items: new Map([[run.id, run]]) }]));
  for (const item of observations) board.get(item.traceId)?.items.set(item.id, item);
  const totals = usageTotals();
  const cacheStages = { first: cacheTotals(), followUp: cacheTotals(), additional: cacheTotals() };
  const dots = new Map();
  const groups = new Map();
  const rows = [];
  const requests = new Set();

  for (const { run, items } of board.values()) {
    const touchedDots = new Set();
    const main = run.turnID && [...items.values()].find((item) =>
      item.turnID === run.turnID && item.runID && item.rootRunID === item.runID && item.type?.toUpperCase() === "AGENT");
    const dotID = main?.dotID ?? run.dotID ?? run.routeOwnerID ?? (run.name ?? "").split(".")[1] ?? "unknown";
    function touch(map, key) {
      if (!map.has(key)) map.set(key, { ...usageTotals(), traces: new Set() });
      const summary = map.get(key);
      summary.traces.add(run.traceId);
      return summary;
    }
    touch(dots, dotID);
    touchedDots.add(dotID);
    const group = run.groupID ? touch(groups, run.groupID) : undefined;
    const broken = [...items.values()].some(failed);

    for (const item of items.values()) {
      if (item.type?.toUpperCase() === "AGENT" && item.dotID) {
        touchedDots.add(item.dotID);
        touch(dots, item.dotID);
      }
      if (item.type?.toUpperCase() !== "GENERATION") continue;
      let owner = items.get(item.parentObservationId);
      const ancestors = new Set();
      while (owner && !owner.dotID && !ancestors.has(owner.id)) {
        ancestors.add(owner.id);
        owner = items.get(owner.parentObservationId);
      }
      if ((owner?.source ?? run.source) === "fixture") continue;
      const id = owner?.dotID ?? dotID;
      const dot = touch(dots, id);
      touchedDots.add(id);
      const request = item.modelRequestID ? "request:" + item.modelRequestID : run.traceId + ":" + item.id;
      if (requests.has(request)) continue;
      requests.add(request);
      if (item.evalTurn > 0 && item.evalRequest > 0) {
        const stage = item.evalRequest > 1 ? cacheStages.additional
          : item.evalTurn === 1 ? cacheStages.first : cacheStages.followUp;
        if (item.inputTokens > 0 && Number.isFinite(item.cachedTokens) &&
            item.cachedTokens >= 0 && item.cachedTokens <= item.inputTokens) {
          stage.input += item.inputTokens;
          stage.cached += item.cachedTokens;
          stage.count++;
        } else stage.missing++;
      }
      for (const stats of [totals, dot, group].filter(Boolean)) {
        if (typeof item.tokens === "number") {
          stats.tokens += item.tokens;
          stats.reported++;
        } else {
          stats.missing++;
        }
        if (typeof item.inputTokens === "number" && typeof item.cachedTokens === "number") {
          stats.cached += item.cachedTokens;
          stats.input += item.inputTokens;
          stats.measured = true;
        }
      }
    }
    rows.push({
      run: main ? { ...main, startTime: run.startTime, groupID: run.groupID ?? main.groupID } : run,
      observations: [...items.values()], truncated, broken, touchedDots,
    });
  }
  return { totals, cacheStages, dots, groups, rows };
}
