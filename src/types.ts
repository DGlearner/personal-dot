export type TaskStatus =
  | "created"
  | "planning"
  | "executing"
  | "verifying"
  | "awaiting_user"
  | "ready_for_review"
  | "completed"
  | "failed"
  | "cancelled";

export type Dot = "zhuma" | "review";
export type Repository = {
  id: string;
  name: string;
  path: string;
  defaultRef: string;
};
export type Task = {
  id: string;
  dotID: Dot;
  mode: "inspect" | "edit" | "review";
  repositoryID: string | null;
  baseCommitSha: string | null;
  allowedPaths: string[];
  worktreePath: string | null;
  prompt: string;
  status: TaskStatus;
  writeAuthorized: boolean;
  createdAt: string;
  runID?: string;
  commitSha?: string;
  receipt?: Receipt;
  handoffFrom?: string;
};
export type Citation = {
  evidenceID: string;
  path: string;
  startLine: number;
  endLine: number;
  commitSha: string;
  contentDigest: string;
};
export type Receipt = {
  runID: string;
  conclusion: string;
  citations: Citation[];
  gaps: string[];
  diffDigest?: string;
  test?: import("./sandbox.js").SandboxResult;
  review?: { quote: string; feedback: string; practice: string };
};
export type Run = {
  id: string;
  taskID: string;
  status: TaskStatus;
  configuration: string;
  reason?: string;
  createdAt: string;
};
export type Memory = {
  id: string;
  content: string;
  scope: "user" | "repository" | "task";
  subject: string;
  source: string;
  status: "candidate" | "active" | "revoked" | "superseded";
  version: number;
  replaces?: string;
  approvedAt?: string;
  revokedAt?: string;
  contentDigest: string;
};
export type Operation = {
  id: string;
  fingerprint: string;
  state: "running" | "done" | "unknown";
  resource?: string;
  response?: unknown;
};
