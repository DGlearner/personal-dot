import type { InterviewQuestionGroup, InterviewReview, InterviewSegment } from "../../types.js";

const verdicts = { correct: "正确", partial: "部分正确", incorrect: "有误", uncertain: "无法判断" };

function inline(text: string) {
  return text.trim().replace(/\s+/g, " ").replace(/[\\\x60*_~\[\]<>]/g, "\\$&");
}

const digits = "零一二三四五六七八九";

export function groupOrdinal(number: number): string {
  if (!Number.isInteger(number) || number < 0) return String(number);
  if (number < 10) return digits[number]!;
  if (number < 100) {
    const tens = Math.floor(number / 10);
    return (tens === 1 ? "" : digits[tens]) + "十" + (number % 10 ? digits[number % 10] : "");
  }
  return String(number);
}

function questionText(segment: InterviewSegment) {
  const text = segment.analysis || "问题摘要待补充";
  return text.split(/[，,。；;]\s*(?:候选人|应聘者)(?:回答|答道|表示|解释|说明|介绍|称|澄清)/, 1)[0]!.trim();
}

function groupTitle(turns: InterviewSegment[]) {
  const questions = turns.filter(({ kind }) => kind === "question" || kind === "follow_up");
  const first = questions[0];
  const topic = first?.topic?.trim();
  if (topic && topic.length <= 24 && !/[？?。！!；;\n]/.test(topic) &&
      !questions.some((question) => questionText(question).replace(/[？?。]+$/, "") === topic))
    return topic;

  // Legacy results have no topic. Use a recognizable heading when the source supports one.
  const text = first ? questionText(first) : "";
  const knownTopics: [RegExp, string][] = [
    [/自我介绍/, "自我介绍"],
    [/毕业答辩|答辩时间/, "毕业答辩时间"],
    [/论文.*(?:开题|研究方向)|开题方向/, "论文研究方向"],
    [/论文.*(?:进展|进度)/, "论文进展"],
    [/实习.*(?:时间|周期|安排)|(?:多久|何时).*实习/, "实习时间安排"],
    [/页面刷新|刷新.*恢复|断点恢复/, "页面刷新与任务恢复"],
  ];
  const known = knownTopics.find(([pattern]) => pattern.test(text))?.[1];
  if (known) return known;
  const describedTopic = text.match(/^面试官(?:询问|问及|追问|确认)([^，。？！；]{2,20})[。？]?$/)?.[1]?.trim();
  return describedTopic || "面试问答";
}

export function formatInterviewReview(segments: InterviewSegment[], groups: InterviewQuestionGroup[]) {
  return groups.map(({ number, startIndex, endIndex }) => {
    const turns = segments.slice(startIndex, endIndex);
    const title = inline(groupTitle(turns));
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
      lines.push("**Q" + label + "：" + inline(questionText(question)) + "**",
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
    return { ...review, summaryMarkdown: [review.breakdown?.prefixMarkdown,
      formatInterviewReview(review.segments, groups)].filter(Boolean).join("\n\n") };
  if (!review.summaryMarkdown) return review;
  const summaryMarkdown = review.summaryMarkdown
    .replace(/^### +(\d+)[、.．] */gm, (_, ordinal: string) => "### " + groupOrdinal(Number(ordinal)) + "、")
    .replace(/^\*\*Q\d*\s*(（[^）\n]+）)?\s*[：:]\s*(.+?)\*\*[ \t]*$/gm, "**Q$1：$2**")
    .replace(/^(- )[ \t]*(?:\*\*)?(历史回复|历史回答|复盘建议)(?:\*\*)?[：: ]+(?:\*\*)?[ \t]*/gm, (_, bullet: string, label: string) =>
      bullet + (label === "历史回复" ? "历史回答" : label) + "：");
  return { ...review, summaryMarkdown };
}
