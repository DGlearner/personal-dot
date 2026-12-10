import MarkdownIt from "markdown-it";
import type { ResumeDraft, ResumeMemory } from "../../types.js";

const markdown = new MarkdownIt({ html: false, breaks: true }).disable("image");
const normalize = (text: string) => text.replace(/\r\n?/g, "\n").trim();

function draftText(draft: ResumeDraft) {
  const heading = draft.project + "　" + ("period" in draft && draft.period || "时间待补充");
  const stack = ("techStack" in draft && draft.techStack.join(" / ")) || "待补充";
  const highlights = draft.highlights.map((highlight) => {
    const title = "title" in highlight
      ? highlight.title.trim().replace(/^(?:\*\*|__)(.+?)(?:\*\*|__)$/, "$1").replace(/[：:]$/, "")
      : "";
    const text = markdown.parseInline(highlight.text, {})[0]?.children?.map((token) =>
      token.type === "softbreak" || token.type === "hardbreak" ? "\n" : token.content).join("") ?? "";
    return "• " + (title ? title + "：" : "") + text;
  });
  return normalize([heading, "项目简介：" + draft.overview, "技术栈：" + stack, ...highlights].join("\n"));
}

function withoutHighlightEvidence(draft: ResumeDraft): ResumeDraft {
  return { ...draft, highlights: draft.highlights.map((item) => ({ ...item, evidenceIDs: [] })) } as ResumeDraft;
}

export function resumeMemoryWithVerification(entry: ResumeMemory): ResumeMemory {
  if (entry.original && entry.verification) return entry;
  const original = entry.original ?? {
    draft: entry.draft,
    content: draftText(entry.draft),
    citations: entry.citations,
    evidenceSource: entry.evidenceSource,
  };
  if (entry.content === undefined || normalize(entry.content) === original.content) {
    return { ...entry, original, verification: { status: "original" } };
  }
  return {
    ...entry,
    original,
    draft: withoutHighlightEvidence(original.draft),
    citations: [],
    evidenceSource: undefined,
    verification: { status: "needs_review" },
  };
}

export function editResumeMemory(
  entry: ResumeMemory,
  edit: { content?: string; highlightEdits?: { index: number; text: string }[] },
): ResumeMemory {
  const saved = resumeMemoryWithVerification(entry);
  const original = saved.original!;
  if (edit.content !== undefined) {
    if (normalize(edit.content) === normalize(saved.content ?? draftText(saved.draft))) return saved;
    return resumeMemoryWithVerification({ ...saved, verification: undefined, content: normalize(edit.content),
      draft: original.draft, citations: original.citations, evidenceSource: original.evidenceSource });
  }
  if (!edit.highlightEdits) return saved;
  if (saved.verification?.status === "needs_review") throw new Error("INVALID_INPUT");
  if (!("period" in original.draft) || !("period" in saved.draft)) throw new Error("INVALID_INPUT");
  const changes = new Map(edit.highlightEdits.map(({ index, text }) => [index, normalize(text)]));
  if (changes.size !== edit.highlightEdits.length ||
      [...changes.entries()].some(([index, text]) =>
        !Number.isInteger(index) || index < 0 || index >= saved.draft.highlights.length || !text))
    throw new Error("INVALID_INPUT");
  const highlights = saved.draft.highlights.map((highlight, index) => {
    const text = changes.get(index) ?? highlight.text;
    const initial = original.draft.highlights[index]!;
    return { ...highlight, text, evidenceIDs: normalize(text) === normalize(initial.text) ? initial.evidenceIDs : [] };
  });
  const draft = { ...saved.draft, highlights };
  const verification = highlights.map((highlight, index) => ({
    index,
    status: normalize(highlight.text) === normalize(original.draft.highlights[index]!.text) ? "original" as const : "needs_review" as const,
    evidenceIDs: highlight.evidenceIDs,
  }));
  const ids = new Set(highlights.flatMap(({ evidenceIDs }) => evidenceIDs));
  const hasChanges = verification.some(({ status }) => status === "needs_review");
  return {
    ...saved, draft, content: undefined,
    citations: hasChanges ? original.citations.filter(({ evidenceID }) => ids.has(evidenceID)) : original.citations,
    evidenceSource: !hasChanges || ids.size ? original.evidenceSource : undefined,
    verification: { status: hasChanges ? "partially_edited" : "original", highlights: verification },
  };
}
