import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Repository, Task } from "../types.js";
import { digest, id } from "../utils.js";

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

export function repoReadPath(value: string, directory = false): string {
  const path = value.replaceAll("\\", "/");
  if (directory && (path === "/" || path === "./")) return ".";
  const relative = path.replace(/^\.\//, "");
  return repoPath(directory ? relative.replace(/\/$/, "") : relative, directory);
}

export function githubRepository(input: string) {
  const url = URL.parse(input);
  if (!url || url.origin !== "https://github.com" ||
      url.username || url.password || url.search || url.hash) return;
  const match = url.pathname.match(/^\/([a-z\d][a-z\d-]*)\/([a-z\d_.-]+?)(?:\.git)?(?:\/commit\/([a-f\d]{40}))?\/?$/i);
  if (!match) throw new Error("GITHUB_LINK_INVALID");
  const [, owner, name, commit] = match;
  const sourceURL = "https://github.com/" + owner + "/" + name;
  return { sourceURL, name: owner + "/" + name, commit: commit?.toLowerCase() };
}

export class GitWorkspace {
  constructor(readonly runtimeRoot = resolve(".runtime")) {}

  private async git(
    cwd: string,
    args: string[],
    signal?: AbortSignal,
    publicFetch?: { proxy?: string },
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
        ...(publicFetch ? ["-c", "credential.helper=", "-c", "core.askPass=",
          "-c", "http.followRedirects=false", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always"] : []),
        ...(publicFetch?.proxy ? ["-c", "http.proxy=" + publicFetch.proxy] : []),
        ...args,
      ],
      {
        cwd,
        env: {
          ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1",
          ...(publicFetch ? {
            GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
          } : {}),
        },
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        timeout: 15_000,
        signal,
      },
    );
    return stdout;
  }

  async fetchGitHub(remote: NonNullable<ReturnType<typeof githubRepository>>) {
    const directory = resolve(this.runtimeRoot, "github");
    await mkdir(directory, { recursive: true });
    const path = await mkdtemp(resolve(directory, "snapshot-"));
    try {
      const configuredProxy = await this.git(path, ["config", "--global", "--get", "http.proxy"]).catch(() => "");
      const proxyURL = URL.parse(configuredProxy.trim());
      const proxy = proxyURL && ["http:", "https:"].includes(proxyURL.protocol) &&
        ["127.0.0.1", "localhost", "[::1]"].includes(proxyURL.hostname) &&
        !proxyURL.username && !proxyURL.password && !proxyURL.search && !proxyURL.hash
        ? proxyURL.origin : undefined;
      const publicFetch = { proxy };
      await this.git(path, ["init", "--bare"], undefined, publicFetch);
      await this.git(path, ["fetch", "--depth=1", "--no-tags", "--no-recurse-submodules",
        "--", remote.sourceURL + ".git", remote.commit ?? "HEAD"], undefined, publicFetch);
      const sha = await this.resolveCommit({ path }, "FETCH_HEAD");
      if (remote.commit && sha !== remote.commit) throw new Error("COMMIT_INVALID");
      await this.git(path, ["update-ref", "refs/heads/snapshot", sha], undefined, publicFetch);
      return { path, sha };
    } catch {
      await rm(path, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
      throw new Error("GITHUB_FETCH_FAILED");
    }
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
    const path = repoReadPath(scope, true);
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
    const path = repoReadPath(value);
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
    const branch = "personal-dot/" + taskID;
    // A restart can happen after Git creates the checkout but before SQLite saves it.
    const registered = (await this.git(repository.path, ["worktree", "list", "--porcelain", "-z"]))
      .split("\0\0")
      .some((entry) => {
        const [location, head, ref] = entry.split("\0");
        return location?.startsWith("worktree ") &&
          resolve(location.slice("worktree ".length)) === path &&
          head === "HEAD " + sha && ref === "branch refs/heads/" + branch;
      });
    if (registered && await this.root(path) === await realpath(path)) return path;
    await this.git(repository.path, [
      "-c",
      "core.autocrlf=false",
      "worktree",
      "add",
      "-b",
      branch,
      "--",
      path,
      sha,
    ]);
    return path;
  }

  async releaseWorktree(repository: Repository, task: Task) {
    const path = resolve(this.runtimeRoot, "worktrees", task.id);
    if (task.workspaceMode === "current" || task.worktreePath !== path ||
        !task.commitSha ||
        await this.resolveCommit(repository, "refs/heads/personal-dot/" + task.id) !== task.commitSha)
      throw new Error("WORKTREE_NOT_READY");
    const exists = await lstat(path).then(() => true, (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    if (!exists) return;
    if (await this.resolveCommit({ path }, "HEAD") !== task.commitSha ||
        (await this.git(path, ["status", "--porcelain", "--untracked-files=all", "--ignored"])).trim())
      throw new Error("WORKTREE_DIRTY");
    await this.git(repository.path, ["worktree", "remove", "--", path]);
  }

  async assertHead(task: Task) {
    if (!task.worktreePath || !task.baseCommitSha) throw new Error("WORKTREE_REQUIRED");
    if (await this.resolveCommit({ path: task.worktreePath }, "HEAD") !== task.baseCommitSha)
      throw new Error("WORKTREE_HEAD_CHANGED");
    return task.worktreePath;
  }

  async currentChanges(path: string, sha: string) {
    const names = await Promise.all([
      this.git(path, ["diff", "--name-only", "--no-renames", "-z", sha, "--"]),
      this.git(path, ["diff", "--cached", "--name-only", "--no-renames", "-z", sha, "--"]),
    ]);
    return [...new Set(names.flatMap((value) => value.split("\0").filter(Boolean)))];
  }

  async verificationSnapshot(task: Task, signal?: AbortSignal, copyTo?: string) {
    const root = await this.assertHead(task);
    const inputs = task.verification?.inputs;
    const includes = (input: string, path: string) =>
      input === "." || path === input || path.startsWith(input + "/");
    const files = (await this.listFiles(root, task.baseCommitSha!)).filter((path) =>
      !inputs || inputs.some((input) => includes(input, path)),
    );
    if (!files.length || inputs?.some((input) =>
      !files.some((path) => includes(input, path))))
      throw new Error("VERIFICATION_INPUT_MISSING");
    const changed = task.workspaceMode === "current" ? task.editedPaths ?? [] :
      await this.currentChanges(root, task.baseCommitSha!);
    const included = new Set(files);
    if (changed.some((path) => !included.has(path)))
      throw new Error("VERIFICATION_INPUT_MISSING");
    const hash = createHash("sha256");
    let bytes = 0;
    for (const path of files) {
      signal?.throwIfAborted();
      const source = await this.worktreeFile(root, path);
      bytes += (await lstat(source)).size;
      if (bytes > 128 * 1024 * 1024) throw new Error("VERIFICATION_INPUT_LIMIT");
      const content = await readFile(source, { signal });
      const mode = (await lstat(source)).mode & 0o111;
      hash.update(JSON.stringify([path, mode, createHash("sha256").update(content).digest("hex")]));
      if (copyTo) {
        const target = resolve(copyTo, path);
        await mkdir(resolve(target, ".."), { recursive: true });
        await writeFile(target, content, { mode: 0o644 | mode });
      }
    }
    await this.assertHead(task);
    return hash.digest("hex");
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
    if (task.workspaceMode === "current") {
      const root = await this.assertHead(task);
      const entry = await this.git(root, ["--literal-pathspecs", "ls-tree", task.baseCommitSha!, "--", path]);
      if (!/^100(?:644|755) blob /.test(entry)) throw new Error("FILE_NOT_FOUND");
      const samePath = (item: string) => process.platform === "win32"
        ? item.toLowerCase() === path.toLowerCase() : item === path;
      if (task.baselineDirtyPaths?.some(samePath) ||
          (!task.editedPaths?.includes(path) &&
            (await this.currentChanges(root, task.baseCommitSha!)).some(samePath)))
        throw new Error("PATCH_CONFLICT");
    }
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
    edit: { anchorLine: number; expectedOld: string; replacement: string },
    signal?: AbortSignal,
  ) {
    if (!task.writeAuthorized) throw new Error("USER_AUTH_REQUIRED");
    const current = await this.readEditable(task, path);
    if (current.fileDigest !== expected) throw new Error("PATCH_CONFLICT");
    const { anchorLine, expectedOld, replacement } = edit;
    if (!Number.isSafeInteger(anchorLine) || anchorLine < 1 || !expectedOld)
      throw new Error("ANCHOR_MISMATCH");
    let offset = 0;
    for (let line = 1; line < anchorLine; line++) {
      const newline = current.content.indexOf("\n", offset);
      if (newline === -1) throw new Error("ANCHOR_MISMATCH");
      offset = newline + 1;
    }
    if (!current.content.startsWith(expectedOld, offset))
      throw new Error("ANCHOR_MISMATCH");
    if (expectedOld === replacement) throw new Error("PATCH_NO_CHANGE");
    const content =
      current.content.slice(0, offset) + replacement +
      current.content.slice(offset + expectedOld.length);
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
    const root = await this.assertHead(task);
    const paths = task.workspaceMode === "current" ? [...(task.editedPaths ?? [])].sort() : [];
    if (task.workspaceMode === "current" && !paths.length) return "";
    return this.git(root, [
      "--literal-pathspecs",
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--binary",
      task.baseCommitSha!,
      "--",
      ...paths,
    ]);
  }

  async commit(task: Task, message: string, expected: string) {
    if (task.workspaceMode === "current") throw new Error("TASK_NOT_READY");
    const path = task.worktreePath;
    if (!path || !task.baseCommitSha) throw new Error("WORKTREE_REQUIRED");
    const branch = (await this.git(path, ["branch", "--show-current"])).trim();
    if (branch !== "personal-dot/" + task.id) throw new Error("REVIEW_STALE");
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
      "--no-renames",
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
