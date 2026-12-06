import type { InterviewRelation, InterviewTextDraft, InterviewUnit, InterviewUnitType } from "../../types.js";

type Normalized = { text: string; rawStarts: number[]; rawEnds: number[] };

const questionPattern = /[？?]|为什么|怎么|如何|什么|哪个|是否|有没有|多少|能不能|可以吗|吗/;
const challengePattern = /你确定|只做|还不够|真的吗|没有想清楚|没考虑|没专门做过/;
const followUpPattern = /那|然后|只做|如果|还有|继续|具体|怎么|为什么/;
const interviewerPattern = /^(面试官|面试者|hr| interviewer)\s*[:：]/i;
const candidatePattern = /^(我|候选人|candidate)\s*[:：]/i;

export function normalizeInterviewText(sourceText: string): Normalized {
  const chars: string[] = [];
  const rawStarts: number[] = [];
  const rawEnds: number[] = [];
  let pendingSpace: { start: number; end: number } | undefined;
  for (let index = 0; index < sourceText.length; index++) {
    const char = sourceText[index]!;
    if (/\s/.test(char)) {
      pendingSpace = pendingSpace
        ? { start: pendingSpace.start, end: index + 1 }
        : { start: index, end: index + 1 };
      continue;
    }
    if (pendingSpace && chars.length && chars.at(-1) !== " ") {
      chars.push(" ");
      rawStarts.push(pendingSpace.start);
      rawEnds.push(pendingSpace.end);
    }
    pendingSpace = undefined;
    chars.push(char);
    rawStarts.push(index);
    rawEnds.push(index + 1);
  }
  while (chars.at(-1) === " ") {
    chars.pop();
    rawStarts.pop();
    rawEnds.pop();
  }
  return { text: chars.join(""), rawStarts, rawEnds };
}

function splitRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let start = 0;
  const push = (end: number) => {
    const slice = text.slice(start, end).trim();
    if (!slice) return;
    const left = start + text.slice(start, end).search(/\S/);
    ranges.push([left, end]);
    start = end;
  };
  for (let index = 0; index < text.length; index++) {
    if (index > start && /^(?:面试官|面试者|候选人|我)\s*[:：]/.test(text.slice(index))) {
      push(index);
      continue;
    }
    const char = text[index]!;
    if (/[。！？?]/.test(char)) {
      let end = index + 1;
      while (/[”’）)》]/.test(text[end] ?? "")) end++;
      push(end);
    }
  }
  if (start < text.length) push(text.length);
  return ranges;
}

function roleFor(text: string): InterviewUnit["role"] {
  if (interviewerPattern.test(text) || /^(你|那|如果|然后|还有|好我问)/.test(text)) return "interviewer";
  if (candidatePattern.test(text) || /^(我|我们|当时|这里我|这个项目)/.test(text)) return "candidate";
  return "unknown";
}

function typeFor(text: string, role: InterviewUnit["role"], previousQuestion: InterviewUnit | undefined): InterviewUnitType {
  if (/^(你好|您好|嗨|能听到吗)/.test(text)) return "opening";
  if (/^(谢谢|感谢|没有其他|没有别的问题|再见)/.test(text)) return "closing";
  if (role === "candidate" && /没有想清楚|没专门做过|没有具体接触/.test(text)) return "admission_gap";
  if (/你确定|真的吗/.test(text)) return "challenge";
  if (role === "interviewer" && questionPattern.test(text))
    return previousQuestion && followUpPattern.test(text) ? "follow_up" : "main_question";
  if (challengePattern.test(text)) return "challenge";
  if (role === "candidate" && previousQuestion) return "answer";
  return "noise";
}

export function buildTextDraft(sourceText: string): InterviewTextDraft {
  const normalized = normalizeInterviewText(sourceText);
  const units: InterviewUnit[] = [];
  const relations: InterviewRelation[] = [];
  let currentQuestion: InterviewUnit | undefined;
  for (const [start, end] of splitRanges(normalized.text)) {
    const text = normalized.text.slice(start, end).trim();
    const rawStart = normalized.rawStarts[start] ?? 0;
    const rawEnd = normalized.rawEnds[end - 1] ?? rawStart;
    const role = roleFor(text);
    const type = typeFor(text, role, currentQuestion);
    const unit: InterviewUnit = {
      unitID: `u_${units.length + 1}`,
      rawStart,
      rawEnd,
      text,
      role,
      type,
      confidence: role === "unknown" || type === "noise" ? 0.55 : 0.82,
      needsConfirmation: role === "unknown" || type === "noise",
      reasons: [],
    };
    if (/[？?]/.test(text)) unit.reasons.push("question_punctuation");
    if (challengePattern.test(text)) unit.reasons.push("challenge_phrase");
    if (role === "unknown") unit.reasons.push("speaker_uncertain");
    if (type === "main_question" || type === "follow_up") {
      const parentQuestion = currentQuestion;
      currentQuestion = unit;
      if (type === "follow_up" && parentQuestion) {
        unit.parentUnitID = parentQuestion.unitID;
        relations.push({ from: parentQuestion.unitID, to: unit.unitID, type: "follow_up" });
        if (challengePattern.test(text)) {
          unit.reasons.push("challenge_phrase");
          relations.push({ from: parentQuestion.unitID, to: unit.unitID, type: "challenge" });
        }
      }
    } else if (["answer", "admission_gap"].includes(type) && currentQuestion) {
      unit.questionID = currentQuestion.unitID;
      relations.push({
        from: currentQuestion.unitID,
        to: unit.unitID,
        type: type === "admission_gap" ? "admission_gap" : "answered_by",
      });
    } else if (type === "challenge" && currentQuestion) {
      unit.questionID = currentQuestion.unitID;
      relations.push({ from: currentQuestion.unitID, to: unit.unitID, type: "challenge" });
    }
    units.push(unit);
  }
  const unresolved = units
    .filter((unit) => unit.needsConfirmation)
    .map((unit) => unit.unitID);
  return { sourceText, normalizedText: normalized.text, units, relations, unresolved };
}

export function validateTextDraft(draft: InterviewTextDraft): string[] {
  const errors: string[] = [];
  const ids = new Set(draft.units.map((unit) => unit.unitID));
  for (const unit of draft.units) {
    if (unit.rawStart < 0 || unit.rawEnd <= unit.rawStart || unit.rawEnd > draft.sourceText.length)
      errors.push(`INVALID_SPAN:${unit.unitID}`);
    if (!draft.sourceText.slice(unit.rawStart, unit.rawEnd).trim()) errors.push(`EMPTY_SPAN:${unit.unitID}`);
    if (unit.questionID && !ids.has(unit.questionID)) errors.push(`UNKNOWN_QUESTION:${unit.unitID}`);
  }
  for (const relation of draft.relations) {
    if (!ids.has(relation.from) || !ids.has(relation.to)) errors.push("UNKNOWN_RELATION_ENDPOINT");
  }
  return errors;
}
