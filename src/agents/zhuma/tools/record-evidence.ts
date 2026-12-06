import { Type } from "typebox";
import type { Citation, Receipt } from "../../../types.js";
import { object, string, tool } from "../../../tools/tool.js";
import { id } from "../../../utils.js";

export function recordEvidence(
  observed: Map<string, Citation>,
  save: (findings: Pick<Receipt, "conclusion" | "citations" | "gaps" | "claims">) => void,
) {
  return tool(
    "record_evidence",
    "提交逐条查证结论。标明 supported（支持）、partial（部分支持）或 insufficient（证据不足）。支持或部分支持必须引用本轮读取的证据。",
    object({
      claims: Type.Array(
        object({
          conclusion: string(2000),
          support: Type.Optional(Type.Union([
            Type.Literal("supported"), Type.Literal("partial"), Type.Literal("insufficient"),
          ])),
          evidenceIDs: Type.Array(string(64), {
            maxItems: 8,
          }),
        }),
        { minItems: 1, maxItems: 8 },
      ),
      gaps: Type.Array(string(), { maxItems: 10 }),
    }),
    async ({ claims, gaps }) => {
      const entries = claims.map((claim) => ({
        ...claim,
        id: id(),
        support: claim.support ?? (claim.evidenceIDs.length ? "supported" : "insufficient") as NonNullable<typeof claim.support>,
      }));
      if (entries.some((claim) => claim.support !== "insufficient" && !claim.evidenceIDs.length))
        throw new Error("EVIDENCE_REQUIRED");
      const ids = [
        ...new Set(claims.flatMap((claim) => claim.evidenceIDs)),
      ];
      if (ids.some((key) => !observed.has(key)))
        throw new Error("EVIDENCE_UNKNOWN");
      save({
        claims: entries,
        conclusion: claims
          .map(
            (claim) =>
              claim.conclusion +
              " [" +
              claim.evidenceIDs.join(", ") +
              "]",
          )
          .join("\n"),
        citations: ids.map((key) => observed.get(key)!),
        gaps,
      });
      return { saved: true };
    },
  );
}
