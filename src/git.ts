import { execFile } from "node:child_process";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Repository, Task } from "./types.js";
import { digest, id } from "./utils.js";

const exec = promisify(execFile);
const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const restricted =
  /^(?:\.git|\.env(?:\..*)?|node_modules|\.ssh|\.aws|\.runtime)$/i;

export function repoPath(value: string, rootAllowed = false): string {
  const path = value.replaceAll("\\", "/");
  if (rootAllowed && path === ".") return path;
  if (
    !path ||
    path.length > 500 ||
    /[:\x00-\x1f]/.test(path) ||
    path
      .split("/")
      .some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          restricted.test(part) ||
          /[. ]$/.test(part),
      )
  )
    throw new Error("PATH_FORBIDDEN");
  return path;
}

export class GitWorkspace {
  constructor(readonly runtimeRoot = resolve(".runtime")) {}

  private async git(
    cwd: string,
    args: string[],
    signal?: AbortSignal,
  ): Promise<string> {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
    );
    const { stdout } = await exec(
      "git",
      [
        "-c",
        "core.hooksPath=" + resolve(this.runtimeRoot, "disabled-hooks"),
        "-c",
        "core.fsmonitor=false",
        ...args,
      ],
      {
        cwd,
        env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        timeout: 15_000,
        signal,
      },
    );
    return stdout;
  }

  async root(path: string) {
    if (!isAbsolute(path)) throw new Error("REPOSITORY_PATH_MUST_BE_ABSOLUTE");
    return realpath(
      (
        await this.git(await realpath(path), ["rev-parse", "--show-toplevel"])
      ).trim(),
    );
  }

  async resolveCommit(repository: Pick<Repository, "path">, ref: string) {
    const sha = (
      await this.git(repository.path, [
        "rev-parse",
        "--verify",
        "--end-of-options",
        ref + "^{commit}",
      ])
    ).trim();
    if (!shaPattern.test(sha)) throw new Error("COMMIT_INVALID");
    return sha;
  }

  async status(repository: Repository) {
    const branch = (
      await this.git(repository.path, ["branch", "--show-current"])
    ).trim();
    return {
      branch: branch || "detached",
      dirty: !!(await this.git(repository.path, ["status", "--porcelain"])),
    };
  }

  async listFiles(path: string, sha: string) {
    return (await this.git(path, ["ls-tree", "-rz", sha]))
      .split("\0")
      .flatMap((item) => {
        const tab = item.indexOf("\t");
        if (tab < 0 || !/^100(?:644|755) blob /.test(item)) return [];
        try {
          return [repoPath(item.slice(tab + 1))];
        } catch {
          return [];
        }
      });
  }

  async search(
    repository: Repository,
    sha: string,
    query: string,
    scope: string,
    limit: number,
    signal?: AbortSignal,
  ) {
    if (/[\r\n\0]/.test(query)) throw new Error("INVALID_QUERY");
    const path = repoPath(scope, true);
    let output: string;
    try {
      output = await this.git(
        repository.path,
        [
          "--literal-pathspecs",
          "grep",
          "-F",
          "-i",
          "-I",
          "-n",
          "-z",
          "-m",
          "4",
          "-e",
          query,
          sha,
          "--",
          ...(path === "." ? [] : [path]),
        ],
        signal,
      );
    } catch (error) {
      if ((error as { code?: unknown }).code === 1) return [];
      throw error;
    }
    return output
      .split("\n")
      .flatMap((line) => {
        const [name, number, text] = line.split("\0");
        if (!name?.startsWith(sha + ":") || !number || text === undefined)
          return [];
        try {
          return [
            {
              path: repoPath(name.slice(sha.length + 1)),
              line: Number(number),
              text: text.slice(0, 400),
            },
          ];
        } catch {
          return [];
        }
      })
      .slice(0, limit);
  }

  async readLines(
    repository: Repository,
    sha: string,
    value: string,
    startLine: number,
    requestedEnd: number,
    signal?: AbortSignal,
  ) {
    const path = repoPath(value);
    const entry = await this.git(
      repository.path,
      ["--literal-pathspecs", "ls-tree", sha, "--", path],
      signal,
    );
    if (!/^100(?:644|755) blob /.test(entry)) throw new Error("FILE_NOT_FOUND");
    const content = await this.git(
      repository.path,
      ["cat-file", "blob", sha + ":" + path],
      signal,
    );
    if (content.includes("\0") || content.includes("\uFFFD"))
      throw new Error("FILE_NOT_TEXT");
    const lines = content.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
    if (
      startLine < 1 ||
      requestedEnd < startLine ||
      startLine > lines.length ||
      requestedEnd - startLine >= 100
    )
      throw new Error("LINE_RANGE_INVALID");
    const endLine = Math.min(lines.length, requestedEnd);
    const text = lines.slice(startLine - 1, endLine).join("\n");
    if (text.length > 24_000) throw new Error("READ_LIMIT");
    return {
      path,
      startLine,
      endLine,
      text,
      commitSha: sha,
      contentDigest: digest(text),
    };
  }

  async createWorktree(repository: Repository, sha: string, taskID: string) {
    const root = resolve(this.runtimeRoot, "worktrees");
    const path = resolve(root, taskID);
    await mkdir(root, { recursive: true });
    await this.git(repository.path, [
      "-c",
      "core.autocrlf=false",
      "worktree",
      "add",
      "-b",
      "personal-dot/" + taskID,
      "--",
      path,
      sha,
    ]);
    return path;
  }

  async worktreeFile(root: string, value: string) {
    const path = repoPath(value);
    const canonicalRoot = await realpath(root);
    let full = canonicalRoot;
    for (const part of path.split("/")) {
      full = resolve(full, part);
      if ((await lstat(full)).isSymbolicLink())
        throw new Error("PATH_FORBIDDEN");
    }
    const rel = relative(canonicalRoot, await realpath(full));
    if (
      !rel ||
      isAbsolute(rel) ||
      rel === ".." ||
      rel.startsWith(".." + sep) ||
      !(await lstat(full)).isFile()
    )
      throw new Error("PATH_FORBIDDEN");
    return full;
  }

  async readEditable(task: Task, value: string) {
    if (!task.worktreePath) throw new Error("WORKTREE_REQUIRED");
    const path = this.editPath(task, value);
    const full = await this.worktreeFile(task.worktreePath, path);
    const stat = await lstat(full);
    if (stat.size > 200_000) throw new Error("READ_LIMIT");
    const content = await readFile(full, "utf8");
    if (content.includes("\0") || content.includes("\uFFFD"))
      throw new Error("FILE_NOT_TEXT");
    return {
      path,
      full,
      content,
      fileDigest: digest(content),
      mode: stat.mode,
    };
  }

  private editPath(task: Task, value: string) {
    const path = repoPath(value);
    if (
      !task.allowedPaths.some(
        (item) => item === path || path.startsWith(item + "/"),
      )
    )
      throw new Error("PATH_FORBIDDEN");
    return path;
  }

  async patch(
    task: Task,
    path: string,
    expected: string,
    content: string,
    signal?: AbortSignal,
  ) {
    if (!task.writeAuthorized) throw new Error("USER_AUTH_REQUIRED");
    const current = await this.readEditable(task, path);
    if (current.fileDigest !== expected) throw new Error("PATCH_CONFLICT");
    const temporary = current.full + ".personal-dot-" + id();
    await writeFile(temporary, content, { flag: "wx", mode: current.mode });
    try {
      signal?.throwIfAborted();
      if ((await this.readEditable(task, path)).fileDigest !== expected)
        throw new Error("PATCH_CONFLICT");
      signal?.throwIfAborted();
      await rename(temporary, current.full);
      return { path: current.path, before: expected, after: digest(content) };
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  async diff(task: Task) {
    if (!task.worktreePath || !task.baseCommitSha)
      throw new Error("WORKTREE_REQUIRED");
    if (
      (await this.resolveCommit({ path: task.worktreePath }, "HEAD")) !==
      task.baseCommitSha
    )
      throw new Error("WORKTREE_HEAD_CHANGED");
    return this.git(task.worktreePath, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--binary",
      task.baseCommitSha,
      "--",
    ]);
  }

  async commit(task: Task, message: string, expected: string) {
    const path = task.worktreePath;
    if (!path || !task.baseCommitSha) throw new Error("WORKTREE_REQUIRED");
    const changed = (
      await this.git(path, [
        "diff",
        "--no-ext-diff",
        "--name-only",
        "-z",
        task.baseCommitSha,
        "--",
      ])
    )
      .split("\0")
      .filter(Boolean);
    if (!changed.length) throw new Error("DIFF_EMPTY");
    changed.forEach((item) => this.editPath(task, item));
    if (digest(await this.diff(task)) !== expected)
      throw new Error("REVIEW_STALE");
    await this.git(path, ["--literal-pathspecs", "add", "--", ...changed]);
    const staged = await this.git(path, [
      "diff",
      "--cached",
      "--no-ext-diff",
      "--no-textconv",
      "--binary",
      task.baseCommitSha,
      "--",
    ]);
    if (
      digest(staged) !== expected ||
      digest(await this.diff(task)) !== expected
    )
      throw new Error("REVIEW_STALE");
    await this.git(path, [
      "-c",
      "commit.gpgSign=false",
      "-c",
      "user.name=Personal Dot",
      "-c",
      "user.email=personal-dot@localhost",
      "commit",
      "-m",
      message,
    ]);
    return this.resolveCommit({ path }, "HEAD");
  }
}
