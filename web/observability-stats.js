export const failed = (item) =>
  item.level === "ERROR" || item.status === "failed" || item.status === "unavailable";

const usageTotals = () => ({
  tokens: 0, cached: 0, input: 0, measured: false, reported: 0, missing: 0, cost: 0, priced: 0,
});

export function summarizeRuns(runs, observations, truncated = false) {
  const board = new Map(runs.map((run) => [run.traceId, { run, items: new Map([[run.id, run]]) }]));
  for (const item of observations) board.get(item.traceId)?.items.set(item.id, item);
  const totals = usageTotals();
  const dots = new Map();
  const groups = new Map();
  const rows = [];
  const requests = new Set();

  for (const { run, items } of board.values()) {
    const touchedDots = new Set();
    const main = run.turnID && [...items.values()].find((item) =>
      item.turnID === run.turnID && item.runID && item.rootRunID === item.runID && item.type?.toUpperCase() === "AGENT");
    const dotID = main?.dotID ?? run.dotID ?? run.routeOwnerID ?? run.name.split(".")[1];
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
      for (const stats of [totals, dot, group].filter(Boolean)) {
        if (typeof item.cost === "number") {
          stats.cost += item.cost;
          stats.priced++;
        }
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
  return { totals, dots, groups, rows };
}
