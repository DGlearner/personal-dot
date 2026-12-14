import { createHash } from "node:crypto";

type Mode = "chat" | "review";

export function cacheProtocol(args: string[]) {
  const long = args.length > 0;
  const mode = args[1];
  if (long && (args.length !== 2 || args[0] !== "--long" || (mode !== "chat" && mode !== "review")))
    throw new Error("INVALID_CACHE_PROTOCOL: use --long chat or --long review");
  const modes: Mode[] = mode === "chat" || mode === "review" ? [mode] : ["chat", "review"];
  // Keep the original short control. Long questions cannot be solved by extrapolating previous answers.
  const id = (n: number) => "STAR-" + (long
    ? createHash("sha256").update("cache-v3-" + n).digest("hex").slice(0, 6).toUpperCase()
    : String(309 + n));
  const rows = Array.from({ length: 48 }, (_, i) =>
    "服务 " + (i + 1) + "，项目编号 " + id(i + 1) + "，分区 " + (i % 7 + 1)).join("\n");
  const targets = long ? [17, 38, 6, 26, 35, 21, 4, 31, 45] : [17, 38];
  const questions = [
    "下面是模拟服务清单，稍后按编号查询。现在只回复收到。\n" + rows,
    ...targets.map((n, index) => "只输出" + (index ? "同一份" : "") + "清单中服务 " + n + " 的项目编号，不要解释。" +
      (long ? "若查不到只输出未知，不调用工具。" : "")),
  ];
  return { long, modes, questions, expected: ["收到", ...targets.map(id)], requestLimit: modes.length * questions.length };
}

type Turn = { turn: number; input: number; hit: number; passed: boolean; sourceVisible?: boolean };
export function summarizeCache(rows: Turn[]) {
  const summarize = (items: Turn[]) => {
    const input = items.reduce((sum, row) => sum + row.input, 0);
    const hit = items.reduce((sum, row) => sum + row.hit, 0);
    return { count: items.length, input, hit, uncached: input - hit,
      cacheHitRate: input ? hit / input : undefined, passed: items.filter(row => row.passed).length };
  };
  const followUps = rows.filter(row => row.turn > 1);
  return {
    all: summarize(rows),
    first: summarize(rows.filter(row => row.turn === 1)),
    followUps: summarize(followUps),
    sourceVisible: summarize(followUps.filter(row => row.sourceVisible === true)),
    sourceMissing: summarize(followUps.filter(row => row.sourceVisible === false)),
  };
}
