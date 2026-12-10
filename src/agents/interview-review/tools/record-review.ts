import { Type } from "typebox";
import type { Receipt } from "../../../types.js";
import { object, string, tool } from "../../../tools/tool.js";

export function recordReview(
  transcript: string,
  save: (review: NonNullable<Receipt["review"]>) => void,
) {
  return tool(
    "record_review",
    "记录带转录原话的复盘反馈与一道复练题。",
    object({
      quote: string(),
      feedback: string(2000),
      practice: string(1000),
      segments: Type.Optional(Type.Array(object({
        kind: Type.Union([
          Type.Literal("question"), Type.Literal("answer"), Type.Literal("follow_up"),
          Type.Literal("feedback"), Type.Literal("other"),
        ]),
        quote: string(1200),
        analysis: string(600),
      }), { minItems: 1, maxItems: 12 })),
    }),
    async (candidate) => {
      if (!candidate.quote.trim() || !transcript.includes(candidate.quote) ||
          candidate.segments?.some(({ quote }) => !quote.trim() || !transcript.includes(quote)))
        throw new Error("QUOTE_NOT_FOUND");
      save(candidate);
      return { saved: true };
    },
  );
}
