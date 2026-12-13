import { execFile, spawn } from "node:child_process";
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
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { Repository, Task } from "../types.js";
import { digest, id } from "../utils.js";

const exec = promisify(execFile);
const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const taskIdPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const restricted =
  /^(?:\.git|\.env(?:\..*)?|node_modules|\.ssh|\.aws|\.runtime)$/i;
const windowsReserved = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const sameRepoPath = (left: string, right: string) =>
  process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;

function assertSha(sha: string) {
  if (!shaPattern.test(sha)) throw new Error("COMMIT_INVALID");
  return sha;
}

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
          windowsReserved.test(part) ||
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

  private gitArgs(args: string[], publicFetch?: { proxy?: string }, extraConfig: string[] = []) {
    return [
      "--no-pager",
      "-c",
      "core.hooksPath=" + resolve(this.runtimeRoot, "disabled-hooks"),
      "-c",
      "core.fsmonitor=false",
      "-c",
      "diff.external=",
      "-c",
      "core.sshCommand=false",
      "-c",
      "core.gitProxy=",
      ...extraConfig,
      ...(publicFetch ? ["-c", "credential.helper=", "-c", "core.askPass=",
        "-c", "http.followRedirects=false", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always"] : []),
      ...(publicFetch?.proxy ? ["-c", "http.proxy=" + publicFetch.proxy] : []),
      ...args,
    ];
  }

  private gitEnv(allowGlobalConfig = false) {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
    );
    return {
      ...env,
      GIT_PAGER: "cat",
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_LAZY_FETCH: "1",
      ...(!allowGlobalConfig ? {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      } : {}),
    };
  }

  private async git(
    cwd: string,
    args: string[],
    signal?: AbortSignal,
    publicFetch?: { proxy?: string },
    timeoutMs = 15_000,
    options?: { allowGlobalConfig?: boolean; extraConfig?: string[] },
  ): Promise<string> {
    const { stdout } = await exec(
      "git",
      this.gitArgs(args, publicFetch, options?.extraConfig),
      {
        cwd,
        env: this.gitEnv(options?.allowGlobalConfig),
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        timeout: timeoutMs,
        signal,
      },
    );
    return stdout;
  }

  private async neutralizeLocalDrivers(cwd: string, signal?: AbortSignal): Promise<string[]> {
    const output = await this.git(
      cwd,
      ["config", "--local", "--name-only", "--get-regexp", "^(filter\\..*\\.(clean|smudge|process)|diff\\..*\\.(command|textconv))$"],
      signal,
    ).catch(() => "");
    const keys = [...new Set(output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
    return keys.flatMap((key) => ["-c", key + "="]);
  }

  async fetchGitHub(remote: NonNullable<ReturnType<typeof githubRepository>>) {
    const directory = resolve(this.runtimeRoot, "github");
    await mkdir(directory, { recursive: true });
    const path = await mkdtemp(resolve(directory, "snapshot-"));
    try {
      const httpsProxy = await this.git(path, ["config", "--global", "--get", "https.proxy"], undefined, undefined, 15_000, { allowGlobalConfig: true }).catch(() => "");
      const httpProxy = httpsProxy.trim()
        ? ""
        : await this.git(path, ["config", "--global", "--get", "http.proxy"], undefined, undefined, 15_000, { allowGlobalConfig: true }).catch(() => "");
      const configuredProxy = (httpsProxy || httpProxy).trim();
      const proxyURL = URL.parse(configuredProxy);
      const proxy = proxyURL && ["http:", "https:"].includes(proxyURL.protocol) &&
        ["127.0.0.1", "localhost", "[::1]"].includes(proxyURL.hostname) &&
        !proxyURL.username && !proxyURL.password && !proxyURL.search && !proxyURL.hash
        ? proxyURL.origin : undefined;
      const publicFetch = { proxy };
      await this.git(path, ["init", "--bare"], undefined, publicFetch, 45_000);
      await this.git(path, ["fetch", "--depth=1", "--no-tags", "--no-recurse-submodules",
        "--", remote.sourceURL + ".git", remote.commit ?? "HEAD"], undefined, publicFetch, 45_000);
      const sha = assertSha((await this.git(path, ["rev-parse", "--verify", "--end-of-options", "FETCH_HEAD^{commit}"],
        undefined, publicFetch)).trim());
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
    const extraConfig = await this.neutralizeLocalDrivers(repository.path);
    return {
      branch: branch || "detached",
      dirty: !!(await this.git(repository.path, ["--no-optional-locks", "status", "--porcelain"], undefined, undefined, 15_000, { extraConfig })),
    };
  }

  async listFiles(path: string, sha: string) {
    assertSha(sha);
    return (await this.git(path, ["ls-tree", "-rz", "--end-of-options", sha]))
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
    assertSha(sha);
    if (!query || /[\r\n\0]/.test(query)) throw new Error("INVALID_QUERY");
    if (limit <= 0) return [];
    const path = repoReadPath(scope, true);
    const args = this.gitArgs([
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
    ]);
    return new Promise<{ path: string; line: number; text: string }[]>((resolvePromise, rejectPromise) => {
      signal?.throwIfAborted();
      const child = spawn("git", args, {
        cwd: repository.path,
        env: this.gitEnv(),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const matches: { path: string; line: number; text: string }[] = [];
      let buffer = "";
      let stderr = "";
      let settled = false;
      let earlyStop = false;
      const timer = setTimeout(() => {
        child.kill();
        finishError(new Error("GIT_SEARCH_TIMEOUT"));
      }, 15_000);
      timer.unref();
      const onAbort = () => {
        child.kill();
        finishError(signal?.reason instanceof Error ? signal.reason : new Error("RUN_CANCELLED"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const finishError = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(error);
      };
      const pushLine = (line: string) => {
        const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
        const firstSep = clean.indexOf("\0");
        const secondSep = firstSep >= 0 ? clean.indexOf("\0", firstSep + 1) : -1;
        if (firstSep < 0 || secondSep < 0) return;
        const name = clean.slice(0, firstSep);
        const number = clean.slice(firstSep + 1, secondSep);
        const text = clean.slice(secondSep + 1).replace(/\r$/, "");
        if (!name.startsWith(sha + ":") || !number) return;
        try {
          matches.push({
            path: repoPath(name.slice(sha.length + 1)),
            line: Number(number),
            text: text.slice(0, 400),
          });
        } catch {
          // Skip restricted or malformed paths.
        }
      };
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (settled || earlyStop) return;
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          pushLine(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          if (matches.length >= limit) {
            earlyStop = true;
            child.kill();
            break;
          }
          newline = buffer.indexOf("\n");
        }
      });
      child.stderr.on("data", (chunk: string) => {
        if (stderr.length < 2048) stderr += chunk;
      });
      child.once("error", (error) => finishError(error));
      child.once("close", (code) => {
        if (settled) return;
        if (!earlyStop && buffer) pushLine(buffer);
        settled = true;
        cleanup();
        if (earlyStop || code === 0 || code === 1) {
          resolvePromise(matches.slice(0, limit));
        } else {
          rejectPromise(new Error(stderr.trim() || "GIT_SEARCH_FAILED"));
        }
      });
    });
  }

  async readLines(
    repository: Repository,
    sha: string,
    value: string,
    startLine: number,
    requestedEnd: number,
    signal?: AbortSignal,
  ) {
    assertSha(sha);
    const path = repoReadPath(value);
    const entry = await this.git(
      repository.path,
      ["--literal-pathspecs", "ls-tree", "-l", "--end-of-options", sha, "--", path],
      signal,
    );
    const meta = entry.match(/^100(?:644|755) blob [0-9a-f]+\s+(\d+)\t/);
    if (!meta) throw new Error("FILE_NOT_FOUND");
    if (Number(meta[1]) > 1_048_576) throw new Error("READ_LIMIT");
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

  async releaseWorktree(repository: Repository, task: Task) {
    if (!taskIdPattern.test(task.id)) throw new Error("WORKTREE_NOT_READY");
    const worktreesRoot = resolve(this.runtimeRoot, "worktrees");
    const path = resolve(worktreesRoot, task.id);
    const rel = relative(worktreesRoot, path);
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
      throw new Error("WORKTREE_NOT_READY");
    if (task.workspaceMode === "current" || task.worktreePath !== path ||
        !task.commitSha ||
        await this.resolveCommit(repository, "refs/heads/personal-dot/" + task.id) !== task.commitSha)
      throw new Error("WORKTREE_NOT_READY");
    const exists = await lstat(path).then(() => true, (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    if (!exists) return;
    const extraConfig = await this.neutralizeLocalDrivers(path);
    if (await this.resolveCommit({ path }, "HEAD") !== task.commitSha ||
        (await this.git(path, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all", "--ignored"], undefined, undefined, 15_000, { extraConfig })).trim())
      throw new Error("WORKTREE_DIRTY");
    await this.git(repository.path, ["worktree", "remove", "--", path]);
  }

  async assertHead(task: Task) {
    if (!task.worktreePath || !task.baseCommitSha) throw new Error("WORKTREE_REQUIRED");
    assertSha(task.baseCommitSha);
    if (await this.resolveCommit({ path: task.worktreePath }, "HEAD") !== task.baseCommitSha)
      throw new Error("WORKTREE_HEAD_CHANGED");
    return task.worktreePath;
  }

  async currentChanges(path: string, sha: string) {
    assertSha(sha);
    const extraConfig = await this.neutralizeLocalDrivers(path);
    const names = await Promise.all([
      this.git(path, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "-z", sha, "--"], undefined, undefined, 15_000, { extraConfig }),
      this.git(path, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "-z", sha, "--"], undefined, undefined, 15_000, { extraConfig }),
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
    const parts = rel.split(sep);
    if (
      !rel ||
      isAbsolute(rel) ||
      rel === ".." ||
      rel.startsWith(".." + sep) ||
      parts.some((part) => restricted.test(part) || windowsReserved.test(part)) ||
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
      if (task.baselineDirtyPaths?.some((item) => sameRepoPath(item, path)) ||
          (!task.editedPaths?.some((item) => sameRepoPath(item, path)) &&
            (await this.currentChanges(root, task.baseCommitSha!)).some((item) => sameRepoPath(item, path))))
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
        (item) => sameRepoPath(item, path) || (process.platform === "win32"
          ? path.toLowerCase().startsWith(item.toLowerCase() + "/")
          : path.startsWith(item + "/")),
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
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(temporary, current.full);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (process.platform === "win32" && (code === "EPERM" || code === "EACCES") && attempt < 3) {
            await delay(20);
            continue;
          }
          throw error;
        }
      }
      return { path: current.path, before: expected, after: digest(content) };
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  async diff(task: Task) {
    const root = await this.assertHead(task);
    const paths = task.workspaceMode === "current" ? [...(task.editedPaths ?? [])].sort() : [];
    if (task.workspaceMode === "current" && !paths.length) return "";
    const extraConfig = await this.neutralizeLocalDrivers(root);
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
    ], undefined, undefined, 15_000, { extraConfig });
  }
}
