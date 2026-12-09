import type { SpanContext } from "@opentelemetry/api";
import type { GroupRoute } from "../agents/group-routing.js";

export type GroupTurn = {
  id: string;
  groupID: string;
  route: GroupRoute;
  parent?: SpanContext;
  taskID?: string;
  runID?: string;
  startFingerprint?: string;
};
