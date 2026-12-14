import { markdown, readSnapshot } from "./archive.js";
const [before, after] = process.argv.slice(2);
if (!before || !after) throw new Error("npm run eval:compare -- <before> <after>");
const current = readSnapshot(after);
console.log(markdown(current, readSnapshot(before)));
if (current.cases.some(c => !c.passed)) process.exitCode = 1;
