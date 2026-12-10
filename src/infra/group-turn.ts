import type { GroupRoute } from "../agents/group-routing.js";

export type SerializedSpanContext = {
  traceId: string;
  spanId: string;
  traceFlags: number;
  isRemote?: boolean;
};

export type GroupTurn = {
  id: string;
  groupID: string;
  route: GroupRoute;
  parent?: SerializedSpanContext;
  taskID?: string;
  runID?: string;
  startFingerprint?: string;
  createdAt?: string;
};
