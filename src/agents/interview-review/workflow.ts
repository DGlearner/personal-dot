import type { RunContext, RunOutcome } from "../definition.js";
import type { Receipt, TaskStatus } from "../../types.js";
import { reviewEvidence, interviewSupplement, isInterviewMaterial, newInterviewTranscript, requestsInterviewReview } from "./index.js";
import { lookupSavedInterviewReviews } from "./lookup-memory.js";
import { collectNamedReviewDraft, confirmedReviewDraft, isReviewConfirmation, lastReviewGroupNumber, namedReviewSave, recoverInterviewDraft, reviewDraftKey, saveReviewMemory } from "./memory.js";
import { appendInterviewReview, breakDownInterview, groupInterviewSegments, interviewRevisionNumber, reviseInterviewSegments } from "./breakdown.js";

export async function prepareReviewWorkflow(context: RunContext): Promise<RunOutcome | undefined> {
  const { task, run, answer, store, signal, selectedDraftRunID, event } = context;
  const finish = (status: TaskStatus, receipt: Receipt, reason?: string, commit?: () => void): RunOutcome => ({ status, receipt, reason, commit });
  const breakdown = (source: string, revision?: Parameters<typeof breakDownInterview>[6]) =>
    context.runWorkflow!("interview.breakdown", ({ provider, signal, usage, contextLimit, canRequest }) =>
      breakDownInterview(source, provider, signal, usage, contextLimit,
        (request, progress) => event("model_requested", { request, ...progress }), revision, canRequest),
    { requests: 16, tokens: 24_000 });
  if (task.mode === "review" && task.evidenceHandoff)
    return finish("completed", reviewEvidence(task, run.id, answer ?? task.prompt));
  const namedSave = task.mode === "review" && answer ? namedReviewSave(answer) : undefined;
  if (task.mode === "review" && answer && (namedSave || isReviewConfirmation(answer))) {
    const history = store.recentReviewReplies(task.id, 8);
    const last = history[0];
    const saved = last?.savedReviewID && store.get<import("../../types.js").ReviewMemory>("workspace_review", last.savedReviewID);
    if (saved && saved.taskID === task.id && (!namedSave || saved.title === namedSave.title))
      return finish("completed", { runID: run.id, conclusion: "已收录「" + saved.title + "」。",
        citations: [], gaps: [], savedReviewID: saved.id });
    const structured = last && store.reviewCandidates(task.id).find(({ id, review }) =>
      id === last.id && review.breakdown?.groups?.length &&
      (namedSave?.count === undefined || review.breakdown.groups.at(-1)?.number === namedSave.count) &&
      !store.get("workspace_review_dismissed", id));
    const recovered = !structured && !namedSave ? recoverInterviewDraft(task.id,
      history.filter(({ id }) => !store.get("workspace_review_dismissed", id))) : undefined;
    const draft = structured || (namedSave
      ? collectNamedReviewDraft(task.id, history, namedSave.title, namedSave.count)
      : confirmedReviewDraft(task.id, history) || recovered);
    if (draft) {
      const existing = store.get<import("../../types.js").ReviewMemory>("workspace_review", draft.id);
      const title = existing?.title ?? namedSave?.title ?? draft.title;
      return finish("completed", {
        runID: run.id, conclusion: "已将「" + title + "」保存到工作区记忆。",
        citations: [], gaps: [], savedReviewID: draft.id,
      }, undefined, () => { saveReviewMemory(store, draft, title, { interviewDate: recovered?.id === draft.id ? recovered.interviewDate : undefined }); });
    }
    if (namedSave || /保存|收录|落盘/.test(answer) || (last && /回[「“"]确认[」”"][^\n]*(?:写入|落盘|保存|收录)/.test(last.conclusion)))
      return finish("completed", { runID: run.id,
        conclusion: "待收录稿件还未确认完整。请先生成一份完整的面经，或在已拆解的卡片上点击「保存到长期记忆」。",
        citations: [], gaps: [] });
  }
  const input = answer ?? task.prompt;
  const hasInterviewMaterial = isInterviewMaterial(input);
  const newReview = task.mode === "review" && !task.collaboration
    ? newInterviewTranscript(input) ?? (task.receipt?.reviewStartNew && hasInterviewMaterial ? input.trim() : undefined)
    : undefined;
  if (newReview === "") {
    const question = "请贴上新一场面试的转写或问答。";
    return finish("awaiting_user", { runID: run.id, conclusion: question, citations: [], gaps: [question],
      reviewStartNew: true }, "USER_REQUIRED");
  }
  const interviewText = newReview ?? input;
  const savedReviewLookup = task.mode === "review" && !task.collaboration ? lookupSavedInterviewReviews(store, interviewText) : undefined;
  if (savedReviewLookup !== undefined)
    return finish("completed", { runID: run.id, conclusion: savedReviewLookup, citations: [], gaps: [] });
  const interviewMaterial = task.mode === "review" && !task.collaboration && (newReview !== undefined || hasInterviewMaterial);
  const reviewCandidates = task.mode === "review" ? store.reviewCandidates(task.id) : [];
  const previousBreakdown = reviewCandidates.find(({ review }) => review.breakdown);
  const supplement = task.mode === "review" && !task.collaboration ? interviewSupplement(interviewText) : undefined;
  const pendingSupplement = task.mode === "review" ? selectedDraftRunID ?? task.receipt?.reviewAppendFrom : undefined;
  const currentDraft = interviewMaterial && newReview === undefined
    ? store.currentReviewDrafts(task.id).find(({ id, review }) =>
      id === reviewCandidates[0]?.id && review.breakdown?.groups?.length)
    : undefined;
  if (pendingSupplement && /^(?:取消补充|不补充了)[。！!]*$/.test(interviewText.trim())) {
    return finish("completed", { runID: run.id, conclusion: "已取消补充。", citations: [], gaps: [] });
  }
  if (supplement !== undefined || (pendingSupplement && interviewMaterial && newReview === undefined) || currentDraft) {
    const base = pendingSupplement
      ? reviewCandidates.find(({ id }) => id === pendingSupplement)
      : currentDraft ?? reviewCandidates.find(({ id, review }) =>
        !store.get("workspace_review_dismissed", id) &&
        (review.breakdown?.groups?.length || lastReviewGroupNumber(review.summaryMarkdown ?? "") > 0));
    const text = supplement ?? interviewText.trim();
    if (!base) {
      return finish("awaiting_user", { runID: run.id, conclusion: "请先生成一份面经，再贴上要补充的转写。",
        citations: [], gaps: [] });
    }
    if (!text) {
      const question = "请贴上这场面试后续的转写或问答。我会接到上一份复盘后面。";
      return finish("awaiting_user", { runID: run.id, conclusion: question, citations: [], gaps: [question],
        reviewAppendFrom: base.id }, "USER_REQUIRED");
    }
    const priorSource = base.review.breakdown?.sourceText;
    const previousQuestion = base.review.segments?.findLast(({ kind }) => kind === "question" || kind === "follow_up");
    const result = await breakdown(text,
      priorSource ? { instruction: "", previousContext: priorSource.slice(-260), nextContext: "",
        continuation: true, previousQuestion } : undefined);
    signal.throwIfAborted();
    const addition = result.review;
    if (!addition.segments.some(({ kind }) => kind === "question" || kind === "follow_up" ||
      (kind === "answer" && !!priorSource))) {
      const question = "这段补充里还没有识别到可接续的问答。请贴出面试官的问题和候选人的回答。";
      return finish("awaiting_user", { runID: run.id, conclusion: question, citations: [],
        gaps: [...result.gaps, question], reviewAppendFrom: base.id }, "USER_REQUIRED");
    }
    const review = appendInterviewReview(base.review, addition, base.id);
    return finish("completed", { runID: run.id, conclusion: review.feedback + " 可以继续贴转写，全部发完后回复「确认」收录。",
      citations: [], gaps: result.gaps, review: { ...review, draftID: reviewDraftKey(base), summaryTitle: base.title } });
  }
  const revisionNumber = task.mode === "review" && answer ? interviewRevisionNumber(answer) : undefined;
  if (revisionNumber !== undefined) {
    const respond = (conclusion: string) => finish("completed", { runID: run.id, conclusion, citations: [], gaps: [] });
    const old = previousBreakdown?.review;
    const segments = old?.segments ?? [];
    const groups = old?.breakdown?.groups ?? groupInterviewSegments(segments);
    const group = groups.find(({ number }) => number === revisionNumber);
    const original = old?.breakdown?.sourceText;
    const start = group && segments[group.startIndex]?.start;
    const end = group && segments[group.endIndex - 1]?.end;
    if (!old || !original || !group || start === undefined || end === undefined)
      return respond("当前版本没有 No." + revisionNumber + " 问题组。可以在最近一张拆解卡片上查看组号。");
    if (!context.modelAvailable)
      return respond("需要配置模型才能按你的要求修改问题组。");
    const result = await breakdown(
      original.slice(start, end),
      { instruction: answer!.slice(0, 1200), previousContext: "", nextContext: "" },
    );
    const revised = result.review.segments;
    if (result.review.breakdown.mode !== "model" ||
        !revised.some(({ kind }) => kind === "question" || kind === "follow_up"))
      return respond("这次没有得到可核对的修订，上一版仍可查看。");
    const gaps = revised[0]?.kind === "other"
      ? ["本组开头包含待核对的片段。"] : [];
    const review = reviseInterviewSegments(old, group, revised, start, previousBreakdown!.id,
      old.breakdown?.mode === "partial" ? ["partial"] : gaps);
    return finish("completed", { runID: run.id, conclusion: review.feedback, citations: [], gaps,
      review: { ...review, draftID: reviewDraftKey(previousBreakdown!) } });
  }
  const wantsReview = task.mode === "review" && !task.collaboration && requestsInterviewReview(interviewText);
  const priorTranscript = previousBreakdown?.review.breakdown?.sourceText;
  if (wantsReview && !interviewMaterial && previousBreakdown?.review.breakdown?.prefixMarkdown) {
    const review = previousBreakdown.review;
    return finish("completed", { runID: run.id, conclusion: "已展示完整复盘。 核对后可回复「确认」保存。",
      citations: [], gaps: [], review });
  }
  const transcript = interviewMaterial ? interviewText : wantsReview ? priorTranscript : undefined;
  if (transcript) {
    const { review, gaps } = await breakdown(transcript);
    signal.throwIfAborted();
    const confirmation = review.breakdown.groups.length ? " 可以继续贴转写，全部发完后回复「确认」收录。" : "";
    const draftID = !interviewMaterial && previousBreakdown ? reviewDraftKey(previousBreakdown) : run.id;
    return finish("completed", { runID: run.id, conclusion: review.feedback + confirmation, citations: [], gaps,
      review: { ...review, draftID } });
  }
  if (wantsReview) {
    const question = "请贴上要复盘的面试转写或问答记录，我会按固定模板逐题整理。";
    return finish("awaiting_user", { runID: run.id, conclusion: question, citations: [], gaps: [question] }, "USER_REQUIRED");
  }
}
