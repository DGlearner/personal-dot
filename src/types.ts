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

export type Dot = "zhuma" | "review" | "resume" | "chat";
export type CustomDot = { id: string; name: string; role: string };
export type DotSettings = { id: string; name: string; modelID: string | null };
export type ChatGroup = { id: string; name: string; goal: string; memberIDs: string[] };
export type Repository = {
  id: string;
  name: string;
  path: string;
  defaultRef: string;
  sourceURL?: string;
  archivedAt?: string;
};
export type VerificationProfile = {
  image: string;
  executable: string;
  args: string[];
  inputs?: string[];
  timeoutSeconds: number;
};
export type Task = {
  id: string;
  dotID: Dot;
  mode: "inspect" | "edit" | "review" | "resume" | "chat";
  resumeInput?: {
    experienceType?: ResumeExperienceType;
    projectName?: string;
    projectSummary?: string;
    target: string;
    contribution: string;
    period?: string;
    techStack?: string[];
  };
  customDotID?: string;
  groupID?: string;
  collaboration?: { rootTaskID: string; requestID: string; from: string; previousAnswer?: string };
  repositoryID: string | null;
  baseCommitSha: string | null;
  activeRepositorySource?: Receipt["repositorySource"];
  allowedPaths: string[];
  readScope?: string;
  worktreePath: string | null;
  workspaceMode?: "current" | "worktree";
  baselineDirtyPaths?: string[];
  editedPaths?: string[];
  acceptance?: string;
  verification?: VerificationProfile;
  prompt: string;
  title?: string;
  status: TaskStatus;
  writeAuthorized: boolean;
  createdAt: string;
  runID?: string;
  commitSha?: string;
  receipt?: Receipt;
  handoffFrom?: string;
  evidenceHandoff?: EvidenceHandoff;
};
export type EvidenceClaim = {
  id: string;
  title?: string;
  conclusion: string;
  support: "supported" | "partial" | "insufficient";
  evidenceIDs: string[];
};
export type EvidenceHandoff = {
  sourceTaskID: string;
  sourceRunID: string;
  claims: EvidenceClaim[];
  citations: Citation[];
  repository?: { id: string; name: string; commitSha: string; readScope: string };
  gaps?: string[];
};
export type Citation = {
  evidenceID: string;
  path: string;
  startLine: number;
  endLine: number;
  commitSha: string;
  contentDigest: string;
  kind?: "implementation" | "test" | "documentation";
};
export type ReviewMemoryReference = { id: string; title: string; access: "search" | "read" };

export type PlanStep = {
  id: number;
  objective: string;
  status: "pending" | "running" | "completed" | "blocked";
  reason?: string;
};
export type TaskPlanSnapshot = { steps: PlanStep[] };

export type Receipt = {
  taskPlan?: TaskPlanSnapshot;
  runID: string;
  conclusion: string;
  citations: Citation[];
  claims?: EvidenceClaim[];
  guideSummary?: string;
  evidenceSource?: { taskID: string; runID: string };
  overviewSource?: { repositoryID: string; commitSha: string };
  repositorySource?: { repositoryID: string; commitSha: string; readScope?: string };
  gaps: string[];
  diffDigest?: string;
  test?: import("./infra/sandbox.js").SandboxResult;
  review?: InterviewReview;
  savedReviewID?: string;
  reviewMemoryReferences?: ReviewMemoryReference[];
  reviewAppendFrom?: string;
  reviewStartNew?: true;
  resume?: ResumeDraft;
  resumeQuestionnaire?: true | ResumeQuestionnaireSeed;
};
type ResumeExperienceType = "personal" | "internship";
export type ResumeQuestionnaireSeed = Partial<NonNullable<Task["resumeInput"]>>;

export type ResumeDraft = {
  experienceType?: ResumeExperienceType;
  project: string;
  target: string;
  overview: string;
} & (
  | {
      period: string;
      techStack: string[];
      highlights: { title: string; text: string; contributionQuote: string; evidenceIDs: string[] }[];
    }
  | {
      responsibilities: string;
      highlights: { text: string; contributionQuote: string; evidenceIDs: string[] }[];
    }
);
export type ResumeMemory = {
  id: string;
  taskID: string;
  title: string;
  savedAt: string;
  updatedAt?: string;
  resumeDate?: string;
  content?: string;
  draft: ResumeDraft;
  citations: Citation[];
  evidenceSource?: Receipt["evidenceSource"];
  original?: {
    draft: ResumeDraft;
    content: string;
    citations: Citation[];
    evidenceSource?: Receipt["evidenceSource"];
  };
  verification?: {
    status: "original" | "needs_review" | "partially_edited";
    highlights?: { index: number; status: "original" | "needs_review"; evidenceIDs: string[] }[];
  };
};
export type ResumePdfMemory = {
  id: string;
  title: string;
  fileName: string;
  content: string;
  savedAt: string;
  updatedAt?: string;
};

export type InterviewSegment = {
  kind: "question" | "answer" | "follow_up" | "feedback" | "other";
  quote: string;
  analysis: string;
  topic?: string;
  assessment?: InterviewAnswerAssessment;
  start?: number;
  end?: number;
};
type InterviewAnswerAssessment = {
  direction: string;
  correctness: "correct" | "partial" | "incorrect" | "uncertain";
  reason: string;
  gaps: string[];
  keyLoss?: boolean;
};
export type InterviewReview = {
  draftID?: string;
  quote: string;
  feedback: string;
  practice: string;
  summaryMarkdown?: string;
  summaryTitle?: string;
  evidenceIDs?: string[];
  segments?: InterviewSegment[];
  breakdown?: {
    sourceText?: string;
    mode: "model" | "rules" | "partial";
    groups?: InterviewQuestionGroup[];
    revisedFrom?: string;
    prefixMarkdown?: string;
  };
};
export type InterviewQuestionGroup = { number: number; startIndex: number; endIndex: number };
export type InterviewUnitType =
  | "opening"
  | "main_question"
  | "answer"
  | "follow_up"
  | "challenge"
  | "clarification"
  | "correction"
  | "admission_gap"
  | "interviewer_feedback"
  | "closing"
  | "noise";
export type InterviewUnit = {
  unitID: string;
  rawStart: number;
  rawEnd: number;
  text: string;
  role: "interviewer" | "candidate" | "unknown";
  type: InterviewUnitType;
  parentUnitID?: string;
  questionID?: string;
  confidence: number;
  needsConfirmation: boolean;
  reasons: string[];
};
export type InterviewRelation = {
  from: string;
  to: string;
  type: "answered_by" | "follow_up" | "challenge" | "correction" | "admission_gap";
};
export type InterviewTextDraft = {
  sourceText: string;
  normalizedText: string;
  units: InterviewUnit[];
  relations: InterviewRelation[];
  unresolved: string[];
};
export type ProjectMemory = {
  id: string;
  summary: string;
  updatedAt: string;
};
export type ReviewCandidate = {
  id: string;
  taskID: string;
  title: string;
  reviewedAt: string;
  review: InterviewReview;
};
export type ReviewMemory = ReviewCandidate & {
  savedAt: string;
  interviewDate?: string;
  notes?: string;
  searchTerms?: string[];
};
export type RunUsage = {
  source: "provider" | "fixture";
  estimatedUSD?: number;
  requests: number;
  reportedRequests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
};
export type Run = {
  id: string;
  taskID: string;
  status: TaskStatus;
  configuration: string;
  reason?: string;
  createdAt: string;
  usage?: RunUsage;
  repositorySource?: Receipt["repositorySource"];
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
  doneAt?: string;
  fingerprint: string;
  state: "running" | "done" | "unknown" | "resolved" | "retryable";
  recovery?: "retryable" | "external";
  cancelRunID?: string;
  route?: string;
  resolution?: { note: string; at: string };
  resource?: string;
  response?: unknown;
};
