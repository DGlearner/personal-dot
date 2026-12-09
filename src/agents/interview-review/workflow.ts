import type { RunContext, RunOutcome } from "../definition.js";
import type { Receipt, ReviewMemory, TaskStatus } from "../../types.js";
import { reviewEvidence, interviewSupplement, isInterviewMaterial, newInterviewTranscript, requestsInterviewReview } from "./index.js";
import { lookupSavedInterviewReviews } from "./lookup-memory.js";
import { collectNamedReviewDraft, confirmedReviewDraft, continueSavedReview, isReviewConfirmation, lastReviewGroupNumber, namedReviewSave, recoverInterviewDraft, reviewContinuationTarget, reviewDraftKey, reviewSaveNeedsTitle, reviewTitleReply, saveReviewMemory, suggestedReviewTitle } from "./memory.js";
import { appendInterviewReview, breakDownInterview, groupInterviewSegments, interviewRevisionNumber, reviseInterviewSegments } from "./breakdown.js";
import { savedReviewUpdateCommand, targetsSavedReviewUpdate, updateInterviewMemoryTool, updatePreviewConclusion } from "./tools/update-interview-memory.js";

type ReviewReceipt = Receipt & {
  reviewSaveTitleFor?: string;
  reviewRevisionChoice?: { instruction: string; candidateIDs: string[] };
};

export function reviewBreakdown(context: RunContext, source: string, revision?: Parameters<typeof breakDownInterview>[6]) {
  return context.runWorkflow!("interview.breakdown", ({ provider, signal, usage, contextLimit, tracing, canRequest }) =>
    breakDownInterview(source, provider, signal, usage, contextLimit,
      (request, progress) => context.event("model_requested", { request, ...progress }), revision, tracing, canRequest),
  { requests: 16, tokens: 24_000 });
}

export async function prepareReviewWorkflow(context: RunContext): Promise<RunOutcome | undefined> {
  const { task, run, answer, store, signal } = context;
  let selectedDraftRunID = context.selectedDraftRunID;
  const finish = (status: TaskStatus, receipt: Receipt, reason?: string, commit?: () => void): RunOutcome => ({ status, receipt, reason, commit });
  const breakdown = (source: string, revision?: Parameters<typeof breakDownInterview>[6]) => reviewBreakdown(context, source, revision);
  if (task.mode === "review" && task.evidenceHandoff)
    return finish("completed", reviewEvidence(task, run.id, answer ?? task.prompt));
  const pendingRevision = (task.receipt as ReviewReceipt | undefined)?.reviewRevisionChoice;
  const revisionReply = answer?.trim();
  if (pendingRevision && /^(?:取消(?:修订|修改)?|不改了)[。！!]*$/.test(revisionReply ?? ""))
    return finish("completed", { runID: run.id, conclusion: "已取消修订。", citations: [], gaps: [] });
  const revisionInput = answer && interviewRevisionNumber(answer) !== undefined ? answer : pendingRevision?.instruction;
  const revisionNumber = task.mode === "review" && !task.collaboration && revisionInput
    ? interviewRevisionNumber(revisionInput) : undefined;
  const proposal = task.mode === "review" && !task.collaboration && answer
    ? approvedReviewProposal(answer, task.receipt) : undefined;
  if (proposal) {
    const draft = store.currentReviewDrafts(task.id)[0];
    const source = draft?.review.breakdown?.sourceText;
    if (!source || draft.review.breakdown?.prefixMarkdown || reviewContinuationTarget(draft.review)) {
      const question = "需要完整的面试转写，才能按照刚才确认的提纲重做草稿。请补充原文。";
      return finish("awaiting_user", { runID: run.id, conclusion: question, citations: [], gaps: [question] }, "USER_REQUIRED");
    }
    const { review, gaps } = await breakdown(source, {
      instruction: proposal, previousContext: "", nextContext: "", wholeReview: true,
    });
    signal.throwIfAborted();
    const confirmation = review.breakdown.groups.length ? " 草稿已生成。核对后可回复「确认」收录。" : "";
    return finish("completed", { runID: run.id, conclusion: review.feedback + confirmation, citations: [], gaps,
      review: { ...review, draftID: reviewDraftKey(draft), summaryTitle: draft.title } });
  }
  const waitingForTitle = (task.receipt as ReviewReceipt | undefined)?.reviewSaveTitleFor;
  const explicitSave = answer ? namedReviewSave(answer) : undefined;
  const pendingTitle = waitingForTitle && answer && !explicitSave && !isInterviewMaterial(answer) &&
    !requestsInterviewReview(answer) ? reviewTitleReply(answer) : undefined;
  const namedSave = explicitSave ?? (pendingTitle ? { title: pendingTitle, count: undefined } : undefined);
  const askForTitle = answer ? reviewSaveNeedsTitle(answer) && !isReviewConfirmation(answer) : false;
  if (task.mode === "review" && !task.collaboration && !pendingRevision && answer && (namedSave || askForTitle || isReviewConfirmation(answer))) {
    const targetRunID = waitingForTitle;
    const history = store.recentReviewReplies(task.id, 8).filter(({ id }) => !store.get("workspace_review_dismissed", id));
    const last = history[0];
    const saved = last?.savedReviewID && store.get<import("../../types.js").ReviewMemory>("workspace_review", last.savedReviewID);
    if (saved && (!namedSave || saved.title === namedSave.title))
      return finish("completed", { runID: run.id, conclusion: "已收录「" + saved.title + "」。",
        citations: [], gaps: [], savedReviewID: saved.id });
    const structured = store.currentReviewDrafts(task.id).find(({ id, review }) =>
      (targetRunID ? id === targetRunID : namedSave || askForTitle ? history.some((reply) => reply.id === id) : id === last?.id) &&
      (review.breakdown?.groups?.length || reviewContinuationTarget(review)) &&
      (namedSave?.count === undefined || (review.breakdown?.groups?.at(-1)?.number ??
        lastReviewGroupNumber(review.summaryMarkdown ?? "")) === namedSave.count) &&
      !store.get("workspace_review_dismissed", id));
    const recovered = !structured && !namedSave && !askForTitle ? recoverInterviewDraft(task.id, history) : undefined;
    const targetIndex = targetRunID ? history.findIndex(({ id }) => id === targetRunID) : 0;
    const proseHistory = targetIndex < 0 ? [] : history.slice(targetIndex);
    const collected = namedSave || askForTitle
      ? collectNamedReviewDraft(task.id, proseHistory, namedSave?.title ?? "面试复盘", namedSave?.count)
      : confirmedReviewDraft(task.id, history) || recovered;
    const prose = targetRunID && collected?.id !== targetRunID ? undefined : collected;
    const draft = structured && prose
      ? history.findIndex(({ id }) => id === structured.id) <= history.findIndex(({ id }) => id === prose.id) ? structured : prose
      : structured ?? prose;
    const draftReply = draft && history.find(({ id }) => id === draft.id);
    const suggestedTitle = askForTitle && draftReply ? suggestedReviewTitle(draftReply.conclusion) : undefined;
    if (draft && askForTitle && !suggestedTitle) {
      const question = "请回复要保存的面经标题。";
      const receipt: ReviewReceipt = { runID: run.id, conclusion: question, citations: [], gaps: [question],
        reviewSaveTitleFor: draft.id };
      return finish("awaiting_user", receipt, "USER_REQUIRED");
    }
    if (draft) {
      const existing = store.get<import("../../types.js").ReviewMemory>("workspace_review", draft.id);
      const target = reviewContinuationTarget(draft.review);
      const original = target && store.get<ReviewMemory>("workspace_review", target.memoryID);
      const title = original?.title ?? existing?.title ?? namedSave?.title ?? suggestedTitle ?? draft.title;
      return finish("completed", {
        runID: run.id, conclusion: "已将「" + title + "」保存到工作区记忆。",
        citations: [], gaps: [], savedReviewID: target?.memoryID ?? draft.id,
      }, undefined, () => { saveReviewMemory(store, draft, title, { interviewDate: recovered?.id === draft.id ? recovered.interviewDate : undefined }); });
    }
    if (namedSave || askForTitle || /保存|收录|落盘/.test(answer) || (last && /回[「“"]确认[」”"][^\n]*(?:写入|落盘|保存|收录)/.test(last.conclusion)))
      return finish("completed", { runID: run.id,
        conclusion: "待收录稿件还未确认完整。请先生成一份完整的面经，或在已拆解的卡片上点击「保存到长期记忆」。",
        citations: [], gaps: [] });
  }
  const input = answer ?? task.prompt;
  const updateCommand = task.mode === "review" && !task.collaboration ? savedReviewUpdateCommand(input) : undefined;
  if (updateCommand) {
    let draft: Receipt["review"];
    const update = updateInterviewMemoryTool(context, input, breakdown, (review) => { draft = review; });
    const result = await update.execute(run.id, updateCommand, signal);
    const content = result.content[0];
    const message = content?.type === "text" ? (JSON.parse(content.text) as { message: string }).message : "无法生成修改草稿。";
    return finish("completed", { runID: run.id, conclusion: draft ? updatePreviewConclusion(draft) : message,
      citations: [], gaps: [], review: draft });
  }
  const continuation = !task.collaboration
    ? input.trim().match(/^(?:请|帮我)?(?:续写|补充已收录(?:的)?|补充已保存(?:的)?)面经(?:[ \t]*[「『《“"]([^」』》”"\r\n]+)[」』》”"])?[ \t]*(?:[：:]|\r?\n|$)([\s\S]*)$/)
    : null;
  if (task.mode === "review" && !task.collaboration && !continuation && targetsSavedReviewUpdate(context, input))
    return undefined;
  if (task.mode === "review" && !task.collaboration && !continuation && revisionNumber === undefined && asksAboutReviewEditing(input)) {
    return finish("completed", { runID: run.id,
      conclusion: "已收录的面经可以追加问答或删除指定问题组。发送「续写面经『完整标题』」后贴上材料，或发送「删除面经『完整标题』的第 2 组」。先核对草稿，回复「确认」后更新原面经，沿用原来的标题和记录 ID。待收录草稿可以按问题组修订。",
      reviewStartNew: task.receipt?.reviewStartNew,
      reviewAppendFrom: task.receipt?.reviewAppendFrom,
      citations: [], gaps: [] });
  }
  if (continuation) {
    const title = continuation[1]?.trim();
    const records = store.list<ReviewMemory>("workspace_review");
    const matches = title ? records.filter((entry) => entry.id === title || entry.title === title)
      : records.filter((entry) => entry.taskID === task.id).slice(0, 1);
    if (matches.length !== 1) {
      const question = "请用「续写面经『完整标题』」选定一份已收录的面经。";
      return finish("awaiting_user", { runID: run.id, conclusion: question, citations: [], gaps: [question] }, "USER_REQUIRED");
    }
    selectedDraftRunID = "saved:" + matches[0]!.id;
  }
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
  const supplement = continuation ? continuation[2]!.trim()
    : task.mode === "review" && !task.collaboration ? interviewSupplement(interviewText) : undefined;
  const pendingSupplement = task.mode === "review" ? selectedDraftRunID ?? task.receipt?.reviewAppendFrom : undefined;
  const currentDraft = interviewMaterial && newReview === undefined
    ? store.currentReviewDrafts(task.id).find(({ id, review }) =>
      id === reviewCandidates[0]?.id && review.breakdown?.groups?.length)
    : undefined;
  if (pendingSupplement && /^(?:取消补充|不补充了)[。！!]*$/.test(interviewText.trim())) {
    return finish("completed", { runID: run.id, conclusion: "已取消补充。", citations: [], gaps: [] });
  }
  if (revisionNumber === undefined &&
      (supplement !== undefined || (pendingSupplement && interviewMaterial && newReview === undefined) || currentDraft)) {
    const savedBase = pendingSupplement?.startsWith("saved:")
      ? store.get<ReviewMemory>("workspace_review", pendingSupplement.slice("saved:".length)) : undefined;
    const base = pendingSupplement
      ? savedBase ?? reviewCandidates.find(({ id }) => id === pendingSupplement)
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
        reviewAppendFrom: pendingSupplement ?? base.id }, "USER_REQUIRED");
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
        gaps: [...result.gaps, question], reviewAppendFrom: pendingSupplement ?? base.id }, "USER_REQUIRED");
    }
    const combined = appendInterviewReview(base.review, addition, base.id);
    const review = savedBase ? continueSavedReview(combined, savedBase) : combined;
    const next = reviewContinuationTarget(review)
      ? " 可以继续贴补充内容，发完后回复「确认」更新原面经。"
      : " 可以继续贴转写，全部发完后回复「确认」收录。";
    return finish("completed", { runID: run.id, conclusion: review.feedback + next,
      citations: [], gaps: result.gaps, review: { ...review, draftID: reviewDraftKey(base), summaryTitle: base.title } });
  }
  if (revisionNumber !== undefined) {
    const respond = (conclusion: string) => finish("completed", { runID: run.id, conclusion, citations: [], gaps: [] });
    const drafts = store.currentReviewDrafts(task.id).filter(({ review }) => review.breakdown?.groups?.length);
    const explicit = answer?.match(/(?:修改|修订)\s*(?:面经|草稿)\s*[「『]([^」』\r\n]+)[」』]/)?.[1]?.trim();
    const selected = context.selectedDraftRunID ?? explicit;
    const candidateIDs = pendingRevision?.candidateIDs;
    const fromChoice = pendingRevision && revisionInput === pendingRevision.instruction && revisionReply !== revisionInput;
    const offered = fromChoice ? drafts.filter(({ id }) => candidateIDs?.includes(id)) : drafts;
    const choice = fromChoice ? revisionReply?.replace(/^[「『](.*)[」』]$/, "$1") : undefined;
    const selector = selected ?? choice;
    const matching = selector ? (selected ? drafts : offered).filter(({ id, title }) => id === selector || title === selector) : offered;
    if (selected && !matching.length || fromChoice && choice && candidateIDs?.includes(choice) && !matching.length)
      return respond("选中的面经草稿版本已失效，请从最新版本重新选择。");
    const target = matching.length === 1 && (!fromChoice || selector) ? matching[0] : undefined;
    if (!target) {
      if (!offered.length) return respond("没有可以修订的面经草稿，请重新选择最新版本。");
      const question = [
        "请选择要修改第 " + revisionNumber + " 组的草稿。回复完整标题或版本 ID。",
        ...offered.map(({ title, id }) => "- " + title + " · " + id),
        "回复「取消修订」可以退出。",
      ].join("\n");
      const receipt: ReviewReceipt = { runID: run.id, conclusion: question, citations: [], gaps: [question],
        reviewRevisionChoice: { instruction: revisionInput!, candidateIDs: offered.map(({ id }) => id) } };
      return finish("awaiting_user", receipt, "USER_REQUIRED");
    }
    const old = target.review;
    const segments = old?.segments ?? [];
    const groups = old?.breakdown?.groups ?? groupInterviewSegments(segments);
    const group = groups.find(({ number }) => number === revisionNumber);
    const original = old?.breakdown?.sourceText;
    const start = group && segments[group.startIndex]?.start;
    const end = group && segments[group.endIndex - 1]?.end;
    if (!old || !original || !group || start === undefined || end === undefined)
      return respond("选中的「" + target.title + "」没有可修订的 No." + revisionNumber + " 问题组。");
    if (!context.modelAvailable)
      return respond("需要配置模型才能按你的要求修改问题组。");
    const result = await breakdown(
      original.slice(start, end),
      { instruction: revisionInput!.slice(0, 1200), previousContext: "", nextContext: "" },
    );
    signal.throwIfAborted();
    const revised = result.review.segments;
    if (result.review.breakdown.mode !== "model" ||
        !revised.some(({ kind }) => kind === "question" || kind === "follow_up"))
      return respond("这次没有得到可核对的修订，上一版仍可查看。");
    const gaps = revised[0]?.kind === "other"
      ? ["本组开头包含待核对的片段。"] : [];
    const review = reviseInterviewSegments(old, group, revised, start, target.id,
      old.breakdown?.mode === "partial" ? ["partial"] : gaps);
    const conclusion = "「" + target.title + "」" + review.feedback + " 核对后可回复「确认」收录。";
    return finish("completed", { runID: run.id, conclusion, citations: [], gaps,
      review: { ...review, draftID: reviewDraftKey(target), summaryTitle: target.title } }, undefined, () => {
        if (!store.currentReviewDrafts(task.id).some(({ id }) => id === target.id)) throw new Error("REVIEW_DRAFT_STALE");
      });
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

function approvedReviewProposal(answer: string, receipt?: Receipt) {
  if (!receipt || receipt.review || receipt.savedReviewID) return;
  const approval = answer.trim().replace(/[。！!]+$/, "");
  if (!/^(?:(?:是的|好[的]?|可以|确认)[，、,\s]*)?(?:请|你|就|直接)*按(?:照)?(?:这个|这份(?:提纲|清单)?|上面(?:的提纲|的清单)?)(?:来)?(?:重新)?(?:生成|出稿|整理)(?:吧|即可)?$/.test(approval) &&
      !/^(?:是的|好[的]?|可以|确认)$/.test(approval)) return;
  const text = receipt.conclusion.trim();
  const invitation = text.split(/\n\s*\n/).at(-1) ?? "";
  if (/(?:落盘|保存|收录)/.test(invitation)) return;
  if (!/(?:生成|出|整理).{0,16}(?:面经|草稿|完整版)|(?:面经|草稿).{0,16}(?:生成|出稿)/.test(invitation) ||
      !/(?:需要我|要我|确认后|如果.{0,16}可以|回复)/.test(invitation) ||
      !/^[ \t]*(?:1[.、)]|一、)/m.test(text)) return;
  return text.slice(0, -invitation.length).trimEnd().slice(0, 4000);
}

function asksAboutReviewEditing(input: string): boolean {
  const question = input.trim();
  if (question.length > 160 || /[\r\n：:]/.test(question)) return false;
  if (!/(?:[吗嘛么]|是吧|对吧|[？?])[？?。！!\s]*$/.test(question) &&
      !/(?:能否|能不能|可不可以|是否(?:有|能|可以)|有(?:没有)?.{0,24}(?:能力|功能))/.test(question)) return false;
  if (/(?:修改|修订|改写|编辑|更新|续写|追加|补充|接着写)/.test(question) && /面经|面试复盘(?:稿|记录)/.test(question)) return true;
  return /续写|追加|补充|接着写/.test(question) &&
    /(?:已(?:经)?(?:保存|收录|落盘)|(?:保存|收录|落盘)(?:好|完)?(?:以后|之后|后))/.test(question) &&
    /那一份|这一份|原记录|原稿/.test(question);
}
