import type { Receipt } from "../../src/types.js";

// Independent labels for scripts/demo-repo.ts. No production validation helpers.
export const demoPrompt = "请逐项核对仓库源码，给出具体原文值和引用。\n1. answer.mjs 导出的 answer 字符串是什么？\n2. answer.test.mjs 的测试断言期望什么字符串？";
const targets = [
  { path: "answer.mjs", line: 1, value: "TODO personal-dot fixture", role: /导出|实际|answer\s*=|export/i },
  { path: "answer.test.mjs", line: 6, value: "Verified personal-dot fixture", role: /期望|预期|断言|assert\.equal|expected/i },
];

export function scoreDemo(receipt: Receipt | undefined, sha: string): boolean[] {
  return targets.map(({ path, line, value, role }) => {
    const answers = receipt?.claims?.filter(c => c.support === "supported" && receipt.citations.some(ref =>
      ref.path === path && ref.commitSha === sha && ref.startLine <= line && ref.endLine >= line &&
      c.evidenceIDs.includes(ref.evidenceID))) ?? [];
    return answers.some(({ conclusion }) => {
      const clauses = conclusion.replace(/[，,]\s*(?=(?:其|该)?字符串值[为是])/g, " ")
        .split(/[，。；;\n]|,\s*(?=实际|期望|预期|actual|expected)/i);
      const labeled = clauses.filter(text => role.test(text));
      const relevant = labeled.length ? labeled : clauses.length === 1 && !targets.some(t => t.role.test(conclusion)) ? clauses : [];
      const values = relevant.flatMap(text => {
        if (/不是|并非|不等于|非预期|不应|\bnot\b/i.test(text)) return [];
        const inline = text.replace(/测试\s*"[^"]*"\s*(?=使用\s*assert\.equal)/g, "")
          .replace(/\b(?:test|it)\s*\(\s*(?:"[^"]*"|'[^']*')/g, "")
          .replace(/\x60([^\x60]*["'“][^\x60]*)\x60/g, "$1");
        return [...inline.matchAll(/"([^"]*)"|'([^']*)'|“([^”]*)”|\x60([^\x60]*)\x60/g)]
          .filter(m => !m[4] || !/^(?:answer(?:\.test)?(?:\.mjs)?|assert\.equal)$/.test(m[4]))
          .map(m => m[1] ?? m[2] ?? m[3] ?? m[4]!);
      });
      return values.length > 0 && values.every(v => v === value);
    });
  });
}
