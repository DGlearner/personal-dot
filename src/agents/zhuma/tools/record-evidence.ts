import { Type } from "typebox";
import type { Citation, Receipt } from "../../../types.js";
import { object, string, tool } from "../../../tools/tool.js";
import { id } from "../../../utils.js";

export function recordEvidence(
  observed: Map<string, Citation>,
  save: (findings: Pick<Receipt, "conclusion" | "citations" | "gaps" | "claims" | "guideSummary">, nextChecks: string[],
    claimTargets: number[], blockedTargets: { target: number; reason: string }[]) =>
      void | { acceptedTargets: number[]; pendingTargets: { target: number; label: string; missingEvidence?: string }[] },
  guide = false,
  progress = false,
  verifyLead?: (citation: Citation, symbol: string) => Promise<boolean>,
  targetCount = 0,
) {
  const targetNumber = Type.Integer({ minimum: 1, maximum: Math.max(1, targetCount) });
  const support = Type.Union([Type.Literal("supported"), Type.Literal("partial"), Type.Literal("insufficient")]);
  return tool(
    "record_evidence",
    "提交逐条查证结论。支持或部分支持必须引用本轮读取的证据。" +
      (progress ? "仅在用户要求的环节仍未核实且已发现具体线索时，填 nextChecks 保存阶段进度。最终结论省略 nextChecks，仍未核实的环节放入 gaps。" : "") +
      (targetCount ? "每条主张填写对应的目标编号。字符串原文值用引号标明。可以分批提交，按 missingEvidence 补证。若下一步无法在当前范围内继续，填写 blockedTargets 并说明具体障碍。" : ""),
    object({
      ...(guide ? { guideSummary: string(500) } : {}),
      ...(targetCount ? { blockedTargets: Type.Optional(Type.Array(object({ target: targetNumber, reason: string(300) }),
        { maxItems: targetCount })) } : {}),
      ...(progress ? { nextChecks: Type.Optional(Type.Array(object({
        gap: string(300), symbol: string(100), evidenceID: string(64),
      }), { maxItems: 4 })) } : {}),
      claims: Type.Array(
        object({
          ...(guide ? { title: string(80) } : {}),
          ...(targetCount ? { target: targetNumber } : {}),
          conclusion: string(2000),
          support: targetCount ? support : Type.Optional(support),
          evidenceIDs: Type.Array(string(64), {
            maxItems: 8,
          }),
        }),
        { minItems: 1, maxItems: 8 },
      ),
      gaps: Type.Array(string(), { maxItems: 10 }),
    }),
    async (args) => {
      const { claims, gaps } = args;
      const claimTargets = targetCount ? claims.map(claim => claim.target) as number[] : [];
      const blockedTargets = (Array.isArray(args.blockedTargets) ? args.blockedTargets : []) as { target: number; reason: string }[];
      if (targetCount && [...claimTargets, ...blockedTargets.map(item => item.target)]
          .some(target => !Number.isInteger(target) || target < 1 || target > targetCount))
        throw new Error("INVESTIGATION_TARGET_INVALID");
      if (blockedTargets.some(({ reason }) => typeof reason !== "string" || !reason.trim()))
        throw new Error("INVESTIGATION_TARGET_INVALID");
      const guideSummary = "guideSummary" in args && typeof args.guideSummary === "string" ? args.guideSummary : undefined;
      const entries = claims.map((claim) => {
        const evidenceIDs = [...new Set(claim.evidenceIDs)];
        return {
          conclusion: claim.conclusion,
          evidenceIDs,
          title: typeof claim.title === "string" ? claim.title : undefined,
          id: id(),
          support: claim.support ?? (evidenceIDs.length ? "supported" : "insufficient") as NonNullable<typeof claim.support>,
        };
      });
      if (entries.some((claim) => claim.support !== "insufficient" && !claim.evidenceIDs.length))
        throw new Error("EVIDENCE_REQUIRED");
      const ids = [
        ...new Set(entries.flatMap((claim) => claim.evidenceIDs)),
      ];
      if (ids.some((key) => !observed.has(key)))
        throw new Error("EVIDENCE_UNKNOWN");
      const checks = (Array.isArray(args.nextChecks) ? args.nextChecks : []) as
        { gap: string; symbol: string; evidenceID: string }[];
      if (checks.some(({ evidenceID, symbol }) => !observed.has(evidenceID) || !symbol.trim()))
        throw new Error("EVIDENCE_UNKNOWN");
      if (checks.length && !entries.some(({ evidenceIDs }) => evidenceIDs.length))
        throw new Error("EVIDENCE_REQUIRED");
      for (const { evidenceID, symbol } of checks) {
        if (verifyLead && !await verifyLead(observed.get(evidenceID)!, symbol.trim()))
          throw new Error("NEXT_CHECK_NOT_SUPPORTED");
      }
      const progressStatus = save({
        guideSummary,
        claims: entries,
        conclusion: [guideSummary, ...entries
          .map(
            (claim) =>
              claim.conclusion +
              (claim.evidenceIDs.length ? " [" + claim.evidenceIDs.join(", ") + "]" : ""),
          )].filter(Boolean).join("\n"),
        citations: ids.map((key) => observed.get(key)!),
        gaps,
      }, checks.map(({ gap, symbol, evidenceID }) => gap + "。下一步查 " + symbol + "（" + observed.get(evidenceID)!.path + "）。"),
      claimTargets, blockedTargets);
      return progressStatus ? { saved: progressStatus.acceptedTargets.length > 0, ...progressStatus } : { saved: true };
    },
  );
}
