import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function demoRepo(parent: string) {
  mkdirSync(parent, { recursive: true });
  const path = mkdtempSync(join(parent, "example-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: path,
      encoding: "utf8",
      windowsHide: true,
    });
  git("init", "-q");
  writeFileSync(
    join(path, "answer.mjs"),
    'export const answer = "TODO personal-dot fixture";\n',
  );
  writeFileSync(
    join(path, "answer.test.mjs"),
    `import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { answer } from "./answer.mjs";
test("answer has been updated", () => assert.equal(answer, "Verified personal-dot fixture"));
test("container input has no Git metadata, host socket or network interface", () => {
  assert.equal(existsSync(".git"), false);
  assert.equal(existsSync("/var/run/docker.sock"), false);
  assert.equal(Object.values(networkInterfaces()).flat().some((item) => item && !item.internal), false);
});
`,
  );
  git("add", "--", "answer.mjs", "answer.test.mjs");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@localhost",
    "-c",
    "commit.gpgSign=false",
    "-c",
    "core.hooksPath=" + join(path, ".disabled-hooks"),
    "commit",
    "-qm",
    "test: create baseline",
  );
  return path;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(demoRepo(resolve(".runtime/demo")));
