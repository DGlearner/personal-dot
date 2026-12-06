import type { InterviewQuestionGroup, InterviewReview, InterviewSegment } from "../../types.js";

const verdicts = { correct: "正确", partial: "部分正确", incorrect: "有误", uncertain: "无法判断" };

function inline(text: string) {
  return text.trim().replace(/\s+/g, " ").replace(/[\\\x60*_~\[\]<>]/g, "\\$&");
}

const digits = "零一二三四五六七八九";

function groupOrdinal(number: number): string {
  if (number < 10) return digits[number]!;
  if (number < 100) {
    const tens = Math.floor(number / 10);
    return (tens === 1 ? "" : digits[tens]) + "十" + (number % 10 ? digits[number % 10] : "");
  }
  return String(number);
}

export function formatInterviewReview(segments: InterviewSegment[], groups: InterviewQuestionGroup[]) {
  return groups.map(({ number, startIndex, endIndex }) => {
    const turns = segments.slice(startIndex, endIndex);
    const title = inline(turns[0]?.analysis || "问题摘要待补充");
    const keyLoss = turns.some(({ assessment }) => assessment?.keyLoss);
    const lines = ["### " + groupOrdinal(number) + "、" + title + (keyLoss ? "（关键失分点）" : "")];
    let question: InterviewSegment | undefined;
    let answers: InterviewSegment[] = [];
    function appendQuestion() {
      if (!question) return;
      const label = question.kind === "follow_up" ? "（追问）" : "";
      const summary = [...new Set(answers.map(({ analysis }) => analysis.trim()).filter(Boolean))];
      const advice: string[] = [];
      for (const { assessment } of answers) {
        if (!assessment) continue;
        advice.push(verdicts[assessment.correctness] + "。 " + assessment.reason);
        if (assessment.direction) advice.push(assessment.direction);
        advice.push(...assessment.gaps);
      }
      if (lines.length > 1) lines.push("");
      lines.push("**Q" + label + "：" + inline(question.analysis || "问题摘要待补充") + "**",
        "- 历史回答：" + (summary.map(inline).join(" ") || (answers.length ? "回答摘要待补充。" : "未识别到对应回答。")));
      const distinctAdvice = [...new Set(advice.map(inline).filter(Boolean))];
      if (distinctAdvice.length) lines.push("- 复盘建议：" + distinctAdvice.join(" "));
    }
    for (const segment of turns) {
      if (segment.kind === "question" || segment.kind === "follow_up") {
        appendQuestion();
        question = segment;
        answers = [];
      } else if (segment.kind === "answer" && question) {
        answers.push(segment);
      }
    }
    appendQuestion();
    return lines.join("\n");
  }).join("\n\n");
}

export function withInterviewReviewFormat(review: InterviewReview): InterviewReview {
  const groups = review.breakdown?.groups;
  if (groups?.length && review.segments?.length)
    return { ...review, summaryMarkdown: formatInterviewReview(review.segments, groups) };
  if (!review.summaryMarkdown) return review;
  const summaryMarkdown = review.summaryMarkdown
    .replace(/^### +(\d+)[、.．] */gm, (_, ordinal: string) => "### " + groupOrdinal(Number(ordinal)) + "、")
    .replace(/^\*\*Q\d*\s*(（[^）\n]+）)?\s*[：:]\s*(.+?)\*\*[ \t]*$/gm, "**Q$1：$2**")
    .replace(/^(- )[ \t]*(?:\*\*)?(历史回复|历史回答|复盘建议)(?:\*\*)?[：: ]+(?:\*\*)?[ \t]*/gm, (_, bullet: string, label: string) =>
      bullet + (label === "历史回复" ? "历史回答" : label) + "：");
  return { ...review, summaryMarkdown };
}
