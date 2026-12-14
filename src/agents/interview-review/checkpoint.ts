import type { CheckpointSpec } from "../checkpoint.js";
import { digest } from "../../utils.js";
import type { BreakdownProgress } from "./breakdown.js";

type TranscriptProgress = BreakdownProgress & {
  source: string;
  sourceDigest: string;
  configuration: string;
  draftID: string;
};

export const transcriptSpec: CheckpointSpec<TranscriptProgress> = {
  kind: "interview_transcript_checkpoint", version: 1, dotID: "review",
  valid(data) {
    if (typeof data.source !== "string" || !data.source || digest(data.source) !== data.sourceDigest ||
        !Number.isInteger(data.offset) || data.offset < 0 || data.offset > data.source.length ||
        !Array.isArray(data.gaps) || !data.gaps.every(gap => typeof gap === "string") ||
        typeof data.draftID !== "string" || !Array.isArray(data.segments)) return false;
    let cursor = 0;
    for (const segment of data.segments) {
      const { start, end } = segment ?? {};
      if (start == null || end == null || !Number.isInteger(start) || !Number.isInteger(end) ||
          start < cursor || end <= start || end > data.offset ||
          data.source.slice(start, end) !== segment.quote || typeof segment.analysis !== "string") return false;
      cursor = end;
    }
    return true;
  },
};

export const continuesTranscript = (input: string) =>
  /^(?:(?:请|帮我)\s*)?(?:继续|接着)(?:拆解|复盘|整理|处理)?(?:上次的转写|面试转写|转写|面经)?[。!！]*$/.test(input.trim());
