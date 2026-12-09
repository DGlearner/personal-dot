import MarkdownIt from "/assets/markdown.js";
import { api } from "../core/api.js";
import { submitAction } from "../core/actions.js";
import { $, button, dotIcon, element, showDialog } from "../core/dom.js";

const markdown = new MarkdownIt({ html: false, breaks: true }).disable("image");
const replySources = new WeakMap();
const pendingMarkdown = new WeakSet();

export function renderMarkdown(node, source, renderFrame) {
  replySources.set(node, source);
  node.classList.add("markdown");
  if (!renderFrame) {
    pendingMarkdown.delete(node);
    node.innerHTML = markdown.render(source);
    return;
  }
  if (pendingMarkdown.has(node)) return;
  pendingMarkdown.add(node);
  requestAnimationFrame(() => {
    if (!pendingMarkdown.delete(node)) return;
    renderFrame(() => {
      node.innerHTML = markdown.render(replySources.get(node));
    });
  });
}

export function flushMarkdown(node) {
  if (pendingMarkdown.has(node)) renderMarkdown(node, replySources.get(node));
}

const messageTime = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function appendMessageTime(role, createdAt) {
  const date = new Date(createdAt);
  if (!Number.isFinite(date.getTime()) || role.querySelector("time")) return;
  const time = element("time", messageTime.format(date), "message-time");
  time.dateTime = date.toISOString();
  time.title = date.toLocaleString("zh-CN");
  role.append(time);
}

export function section(label, text, createdAt, dotID, timeline = $("conversation")) {
  const article = element("article", undefined, "message");
  if (label === "你") article.classList.add("user");
  const role = element("div", undefined, "role");
  if (dotID) role.append(dotIcon(dotID));
  role.append(element("span", label));
  appendMessageTime(role, createdAt);
  article.append(role, element("div", text, "bubble"));
  timeline.append(article);
  return article;
}

export function renderRunUsage(usage, message) {
  if (!usage || !message) return;
  const format = (value) => value.toLocaleString("zh-CN");
  let summary;
  if (usage.requests === 0) {
    summary = "本轮 0 Token · 无模型调用";
  } else if (!usage.reportedRequests) {
    summary = "本轮 Token 用量未上报";
  } else {
    const input = usage.input + usage.cacheRead + usage.cacheWrite;
    summary = `本轮 ${format(usage.totalTokens)} Token · 输入 ${format(input)} · 输出 ${format(usage.output)}`;
    if (usage.cacheRead) summary += ` · 缓存读取 ${format(usage.cacheRead)}`;
    if (usage.cacheWrite) summary += ` · 缓存写入 ${format(usage.cacheWrite)}`;
    if (usage.reportedRequests < usage.requests) summary += " · 部分调用未上报";
    if (usage.source === "fixture") summary += " · 演示数据";
  }
  message.append(element("p", summary, "run-usage"));
}
const interviewSegmentLabels = {
  question: "提问", answer: "回答摘要", follow_up: "追问", feedback: "面试官反馈", other: "待核对",
};
const correctnessLabels = { correct: "正确", partial: "部分正确", incorrect: "有误", uncertain: "无法判断" };

export function appendInterviewBreakdown(container, review) {
  const segments = review.segments ?? [];
  const reference = [];
  const text = (segment) => segment.analysis || segment.quote;
  const unique = (values) => [...new Set(values.filter(Boolean))];
  let questionNumber = 0;

  function appendQuestions(parent, turns) {
    let question;
    let answers = [];
    function appendPair() {
      if (!question) return;
      const pair = element("div", undefined, "interview-question");
      const label = "Q" + ++questionNumber + (question.kind === "follow_up" ? "（追问）" : "");
      pair.append(element("h4", label + " · " + (text(question) || "问题摘要待补充")));
      const response = element("div", undefined, "interview-answer");
      function row(label, value) {
        const line = element("p");
        line.append(element("strong", label + "　"), document.createTextNode(value));
        response.append(line);
      }
      const summaries = unique(answers.map(({ analysis }) => analysis));
      row("历史回答", summaries.join("\n") || (answers.length ? "回答摘要待补充" : "未识别到对应回答"));
      const assessments = answers.map(({ assessment }) => assessment).filter(Boolean);
      if (assessments.length) {
        const verdicts = unique(assessments.map(({ correctness }) => correctnessLabels[correctness]));
        const reasons = unique(assessments.map(({ reason }) => reason));
        row("正确性", verdicts.join(" / ") + (reasons.length ? " · " + reasons.join(" ") : ""));
        row("方向", unique(assessments.map(({ direction }) => direction)).join(" "));
        const gaps = unique(assessments.flatMap(({ gaps }) => gaps));
        if (gaps.length) {
          row("复盘建议", "");
          const list = element("ul");
          for (const gap of gaps) list.append(element("li", gap));
          response.append(list);
        }
      } else if (answers.length && review.breakdown) {
        row("点评", "待补充");
      }
      pair.append(response);
      parent.append(pair);
    }
    for (const turn of turns) {
      if (turn.kind === "question" || turn.kind === "follow_up") {
        appendPair();
        question = turn;
        answers = [];
      } else if (turn.kind === "answer" && question) {
        answers.push(turn);
      } else if (text(turn)) {
        reference.push(turn);
      }
    }
    appendPair();
  }

  const groups = review.breakdown?.groups ?? [];
  if (review.summaryMarkdown && groups.length) {
    const report = element("div", undefined, "interview-breakdown");
    renderMarkdown(report, review.summaryMarkdown);
    container.append(report);
    reference.push(...segments.filter((segment, index) =>
      text(segment) && (index < groups[0].startIndex || segment.kind === "feedback" || segment.kind === "other")));
  } else if (groups.length) {
    const breakdown = element("div", undefined, "interview-breakdown");
    reference.push(...segments.slice(0, groups[0].startIndex).filter(text));
    for (const { number, startIndex, endIndex } of groups) {
      const group = element("section", undefined, "interview-question-group");
      group.append(element("h3", "问题组 " + number));
      appendQuestions(group, segments.slice(startIndex, endIndex));
      breakdown.append(group);
    }
    container.append(breakdown);
  } else {
    appendQuestions(container, segments);
  }
  if (reference.length) {
    const details = element("details", undefined, "reply-details");
    details.append(element("summary", "面试官反馈与待核对内容"));
    for (const turn of reference)
      details.append(element("p", interviewSegmentLabels[turn.kind] + " · " + text(turn)));
    container.append(details);
  }
  if (review.breakdown?.sourceText) {
    const source = element("details", undefined, "reply-details");
    source.append(element("summary", review.breakdown.prefixMarkdown ? "查看补充部分原文" : "查看完整原文"),
      element("p", review.breakdown.sourceText));
    container.append(source);
  }
}

export function openInterviewSave(entry, onSaved) {
  const fields = element("div");
  const name = element("input");
  name.value = entry.title ?? "";
  name.maxLength = 160;
  name.required = true;
  const date = element("input");
  date.type = "date";
  const notes = element("textarea");
  notes.maxLength = 2000;
  for (const [label, field] of [["面经名称", name], ["面试日期（可选）", date], ["备注（可选）", notes]]) {
    const row = element("label", label);
    row.append(field);
    fields.append(row);
  }
  showDialog("保存到长期记忆", fields, async () => {
    if (!name.value.trim()) {
      name.focus();
      throw new Error("请输入面经名称。");
    }
    const saved = await submitAction("/api/workspace-memory/review/" + entry.id, {
      taskID: entry.taskID,
      title: name.value.trim(),
      interviewDate: date.value || undefined,
      notes: notes.value.trim() || undefined,
    });
    await onSaved(saved);
  }, "保存");
  name.focus();
}

function resumeHeading(title) {
  return (title ?? "").trim().replace(/^(?:\*\*|__)(.+?)(?:\*\*|__)$/, "$1")
    .replace(/[：:]$/, "");
}

function renderResumeDraft(container, draft) {
  const card = element("div", undefined, "markdown reply-result");
  const heading = element("p");
  heading.append(element("strong", draft.project), document.createTextNode("　" + (draft.period || "时间待补充")));
  const overview = element("p");
  overview.append(element("strong", "项目简介"), document.createTextNode("：" + draft.overview));
  const stack = element("p");
  stack.append(element("strong", "技术栈"), document.createTextNode("：" + (draft.techStack?.join(" / ") || "待补充")));
  const list = element("ul");
  for (const { title, text } of draft.highlights) {
    const item = element("li");
    const label = resumeHeading(title);
    if (label) item.append(element("strong", label + "："), document.createTextNode(" "));
    const body = element("span");
    body.innerHTML = markdown.renderInline(text);
    item.append(body);
    list.append(item);
  }
  card.append(heading, overview, stack, list);
  container.append(card);
}

function resumeText(draft) {
  const heading = draft.project + "　" + (draft.period || "时间待补充");
  const stack = draft.techStack?.join(" / ") || "待补充";
  const plain = element("span");
  return [heading, "项目简介：" + draft.overview, "技术栈：" + stack,
    ...draft.highlights.map(({ title, text }) => {
      const label = resumeHeading(title);
      plain.innerHTML = markdown.renderInline(text);
      return "• " + (label ? label + "：" : "") + plain.textContent;
    }),
  ].join("\n");
}

let dismissResumeCopyNotice;

function showResumeCopyNotice(button) {
  dismissResumeCopyNotice?.();
  if (!button.isConnected) return;
  const notice = element("div", "已复制", "resume-copy-notice");
  notice.setAttribute("role", "status");
  notice.setAttribute("popover", "manual");
  const sparks = element("span", undefined, "resume-copy-sparks");
  sparks.setAttribute("aria-hidden", "true");
  notice.append(sparks);
  (button.closest("dialog[open]") ?? document.body).append(notice);
  notice.showPopover();

  const listeners = new AbortController();
  function position() {
    const rect = button.getBoundingClientRect();
    const gap = 6;
    const left = rect.left - notice.offsetWidth - gap;
    const maxLeft = document.documentElement.clientWidth - notice.offsetWidth - gap;
    notice.style.left = (left >= gap ? left : Math.max(gap, Math.min(rect.right + gap, maxLeft))) + "px";
    notice.style.top = (rect.top + rect.height / 2) + "px";
  }
  position();
  window.addEventListener("scroll", position, { capture: true, signal: listeners.signal });
  window.addEventListener("resize", position, { signal: listeners.signal });

  const timeout = setTimeout(() => dismissResumeCopyNotice(), 1000);
  dismissResumeCopyNotice = () => {
    clearTimeout(timeout);
    listeners.abort();
    notice.remove();
    dismissResumeCopyNotice = undefined;
  };
}

function resumeCopyButton(content) {
  const copy = button("复制简历内容", async () => {
    try {
      await navigator.clipboard.writeText(content);
    } catch {
      const input = element("textarea", undefined, "sr-only");
      input.value = content;
      input.readOnly = true;
      const parent = copy.closest("dialog[open]") ?? document.body;
      parent.append(input);
      try {
        input.select();
        if (!document.execCommand("copy")) throw new Error("复制失败，请重试。");
      } finally {
        input.remove();
        copy.focus();
      }
    }
    showResumeCopyNotice(copy);
  });
  return copy;
}

export function appendResumeText(container, draft, content = resumeText(draft)) {
  const preview = element("textarea", undefined, "resume-copy");
  preview.value = content;
  preview.readOnly = true;
  preview.setAttribute("aria-label", "简历条目正文");
  container.append(preview, resumeCopyButton(content));
}

export function resumeDateFor(entry) {
  if (entry?.resumeDate) return entry.resumeDate;
  const date = entry ? new Date(entry.savedAt) : new Date();
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, "0")).join("-");
}

export function openResumeSave(entry, saved, onSaved) {
  const editor = element("div", undefined, "resume-editor");
  const name = element("input");
  name.maxLength = 160;
  name.value = saved?.title ?? (entry.draft.project + " · " + entry.draft.target).slice(0, 160);
  const date = element("input");
  date.type = "date";
  date.value = resumeDateFor(saved);
  const content = element("textarea", undefined, "resume-copy");
  content.maxLength = 16000;
  content.value = saved?.content ?? resumeText(entry.draft);
  for (const [label, control] of [["草稿名称", name], ["简历日期", date], ["条目正文", content]]) {
    const field = element("label", label);
    control.required = true;
    field.append(control);
    editor.append(field);
  }
  showDialog(saved ? "编辑简历条目" : "保存简历草稿", editor, async () => {
    const title = name.value.trim();
    if (!title || !content.value.trim()) throw new Error("请填写草稿名称和条目正文。");
    const url = "/api/workspace-memory/resume/" + entry.id;
    const payload = { title, resumeDate: date.value, content: content.value.trim() };
    const result = saved
      ? await submitAction(url + "/edit", payload)
      : await submitAction(url, { ...payload, taskID: entry.taskID });
    await onSaved(result);
  }, "保存");
  name.focus();
}

export function renderReceipt(receipt, reply, messages, details, outcome, taskID, options = {}) {
  const { reason, status } = outcome;
  const citations = receipt.citations ?? [];
  const references = new Map(citations.map((cite, index) => [cite.evidenceID, index + 1]));
  const byID = new Map(citations.map((cite) => [cite.evidenceID, cite]));
  const origin = receipt.evidenceSource ?? (options.source && ["completed", "awaiting_user"].includes(status)
    ? { taskID, runID: receipt.runID } : undefined);
  const hasClaims = Boolean(receipt.claims?.length);
  const sourceLink = (cite) => {
    const range = cite.startLine === cite.endLine ? cite.startLine : cite.startLine + "–" + cite.endLine;
    const title = cite.path + ":" + range;
    if (!origin) return element("code", title);
    const link = button(title, async () => {
      const path = "/api/tasks/" + origin.taskID + "/runs/" + origin.runID + "/evidence/" + cite.evidenceID;
      const { text, startLine, endLine } = await api(path);
      const width = String(endLine).length;
      const numbered = text.split("\n").map((line, index) =>
        String(startLine + index).padStart(width) + "  " + line,
      ).join("\n");
      showDialog(title, element("pre", numbered, "log"));
    }, "source-link");
    link.title = title + " · " + cite.commitSha.slice(0, 12);
    return link;
  };
  const conclusion = receipt.conclusion.replace(/\[([\da-f,-]+(?:\s+[\da-f,-]+)*)\]/gi, (match, value) => {
    const ids = value.split(",").map((id) => id.trim());
    return ids.every((id) => references.has(id))
      ? "[" + ids.map((id) => references.get(id)).join(", ") + "]"
      : match;
  });
  const normalize = (text) => text.replace(/\s+/g, " ").trim();
  const answers = messages.map((node) => normalize(replySources.get(node) ?? node.textContent));
  const alreadyShown = (text) => answers.some((answer) => answer.includes(normalize(text)));
  const resumeDraft = status === "completed" ? receipt.resume : undefined;
  if (resumeDraft) {
    if (normalize(replySources.get(reply) ?? reply.textContent) === normalize(receipt.conclusion)) {
      reply.replaceChildren();
    }
    renderResumeDraft(reply, resumeDraft);
  } else if (!hasClaims && !answers.some(Boolean)) {
    renderMarkdown(reply, conclusion);
  } else if (!hasClaims && conclusion.trim() && !alreadyShown(conclusion) && !alreadyShown(receipt.conclusion)) {
    const result = element("div", undefined, "reply-result");
    renderMarkdown(result, conclusion);
    reply.append(result);
  }
  if (resumeDraft) {
    const draft = resumeDraft;
    const items = element("ol");
    for (const highlight of draft.highlights) {
      const refs = highlight.evidenceIDs.map((id) => references.get(id)).filter(Boolean);
      items.append(element("li", highlight.contributionQuote + (refs.length ? " · 源码依据 " + refs.join("、") : "")));
    }
    details.append(element("strong", "亮点的贡献原话", "reply-extra"), items);
    const actions = element("div", undefined, "resume-actions");
    actions.append(resumeCopyButton(resumeText(draft)));
    const save = button("保存到简历工作区", async () => {
      const id = receipt.runID;
      const { saved } = await api("/api/workspace-memory/resume/" + id);
      openResumeSave({ id, taskID, draft }, saved, () => {
        save.textContent = "编辑已保存条目";
      });
    });
    actions.append(save);
    reply.append(actions);
  }
  if (status === "completed" && options.resumeFrom && receipt.claims?.some(({ support }) => support === "supported")) {
    reply.append(button("用于写简历", options.resumeFrom));
  }
  if (receipt.review) {
    const review = receipt.review;
    const { quote, practice } = review;
    if (review.segments?.length || review.breakdown) appendInterviewBreakdown(reply, review);
    if (practice && !alreadyShown(practice) && !normalize(conclusion).includes(normalize(practice))) {
      const exercise = element("p", undefined, "reply-result");
      exercise.append(element("strong", "复练题"), document.createTextNode("　" + practice));
      reply.append(exercise);
    }
    if (quote && !review.breakdown && !receipt.evidenceSource) {
      const reference = element("p", undefined, "reply-extra");
      reference.append(element("strong", "原文引用"), document.createTextNode("　" + quote));
      details.append(reference);
    }
    if (status === "completed" && !receipt.evidenceSource) {
      const title = review.summaryTitle || review.segments?.find(({ kind }) => kind === "question")?.analysis || quote;
      const save = button("保存到长期记忆", () =>
        openInterviewSave({ id: receipt.runID, taskID, title: title.slice(0, 160) }, (saved) => {
          save.replaceWith(element("p", "已保存「" + saved.title + "」", "workspace-meta"));
        }),
      );
      reply.append(save);
    }
  }
  if (citations.length && !hasClaims) {
    const sources = element("ol");
    for (const cite of citations) {
      const source = element("li");
      source.append(sourceLink(cite));
      const kind = { implementation: "实现", test: "测试", documentation: "文档" }[cite.kind];
      source.append(element("small", " · " + (kind ? kind + " · " : "") + cite.commitSha.slice(0, 12)));
      sources.append(source);
    }
    reply.append(sources);
  }
  if (hasClaims) {
    if (receipt.guideSummary && !alreadyShown(receipt.guideSummary))
      reply.append(element("p", receipt.guideSummary, "reply-result"));
    const claims = element("ol", undefined, "evidence-claims");
    const labels = { supported: "有支持", partial: "部分支持", insufficient: "证据不足" };
    for (const claim of receipt.claims) {
      const item = element("li");
      if (claim.title) item.append(element("strong", claim.title));
      const text = element("div");
      renderMarkdown(text, claim.conclusion);
      item.append(text);
      const sources = element("div", undefined, "claim-sources");
      sources.append(element("small", labels[claim.support]));
      for (const id of new Set(claim.evidenceIDs)) {
        const cite = byID.get(id);
        if (cite) sources.append(sourceLink(cite));
      }
      item.append(sources);
      if (status === "completed" && options.selectClaim)
        item.append(button("交给群内复盘", () => options.selectClaim(claim)));
      claims.append(item);
    }
    reply.append(claims);
  }
  const gaps = receipt.gaps ?? [];
  const question = reason === "USER_REQUIRED" ? gaps.at(-1) : undefined;
  if (question && !alreadyShown(question) && !normalize(conclusion).includes(normalize(question))) {
    const result = element("div", undefined, "reply-result");
    renderMarkdown(result, question);
    reply.append(result);
  }
  if (gaps.length) {
    const list = element("ul");
    for (const gap of gaps) list.append(element("li", gap));
    details.append(element("strong", "待确认事项", "reply-extra"), list);
  }
  if (receipt.test) {
    details.append(
      element("strong", "容器测试 · " + receipt.test.status, "reply-extra"),
      element("pre", receipt.test.output, "log"),
    );
  }
}
