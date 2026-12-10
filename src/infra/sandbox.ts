import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { GitWorkspace } from "./git.js";
import type { Task } from "../types.js";
import { digest, id, now } from "../utils.js";

export type SandboxCommand = "test";
export type SandboxResult = {
  runID: string;
  command: SandboxCommand;
  status: "passed" | "failed" | "unavailable" | "cancelled";
  exitCode: number | null;
  output: string;
  diffDigest: string;
  startedAt: string;
  finishedAt: string;
  image?: string;
  snapshotDigest?: string;
  verification?: Task["verification"];
};
export interface TestRunner {
  run(
    task: Task,
    command: SandboxCommand,
    signal: AbortSignal,
  ): Promise<SandboxResult>;
}

const docker = promisify(execFile);

export class SandboxManager implements TestRunner {
  constructor(
    private readonly git: GitWorkspace,
    private readonly image = process.env.PERSONAL_DOT_TEST_IMAGE?.trim() ||
      "node@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f",
  ) {}

  async run(
    task: Task,
    command: SandboxCommand,
    signal: AbortSignal,
  ): Promise<SandboxResult> {
    if (!task.worktreePath || !task.baseCommitSha)
      throw new Error("WORKTREE_REQUIRED");
    const runID = id();
    const name = "personal-dot-" + runID;
    const startedAt = now();
    const diffDigest = digest(await this.git.diff(task));
    const verification = task.verification ?? {
      image: this.image, executable: "node", args: ["--test", "--test-reporter=tap"], timeoutSeconds: 60,
    };
    if (
      !/^(?:\/[a-zA-Z0-9_.-]+)*\/?[a-zA-Z][a-zA-Z0-9_.-]*$/.test(verification.executable) ||
      verification.args.some((arg) => /[\x00\r\n]/.test(arg)) ||
      !Number.isInteger(verification.timeoutSeconds) ||
      verification.timeoutSeconds < 1 || verification.timeoutSeconds > 120
    )
      throw new Error("INVALID_INPUT");
    let snapshotDigest: string | undefined;
    const result = (
      status: SandboxResult["status"],
      exitCode: number | null,
      output: string,
    ) => ({
      runID,
      command,
      status,
      exitCode,
      output,
      diffDigest,
      startedAt,
      finishedAt: now(),
      image: verification.image,
      verification,
      snapshotDigest,
    });
    if (
      !/^[a-zA-Z0-9][a-zA-Z0-9./:_-]*@sha256:[a-f0-9]{64}$/.test(verification.image)
    )
      return result(
        "unavailable",
        null,
        "请配置本机已有的测试镜像摘要。",
      );
    let info;
    try {
      info = await docker(
        "docker",
        ["info", "--format", "{{.OperatingSystem}} {{json .SecurityOptions}}"],
        { windowsHide: true, timeout: 8_000, signal },
      );
    } catch {
      signal.throwIfAborted();
      return result("unavailable", null, "无法连接 Docker 执行节点。");
    }
    if (!/Docker Desktop|name=rootless/.test(info.stdout))
      return result(
        "unavailable",
        null,
        "此配置支持 Docker Desktop 的 Linux VM 或 rootless Docker。",
      );
    const parent = resolve(this.git.runtimeRoot, "sandbox");
    await mkdir(parent, { recursive: true });
    const staging = await mkdtemp(resolve(parent, "input-"));
    try {
      try {
        snapshotDigest = await this.git.verificationSnapshot(task, signal, staging);
      } catch (error) {
        if (error instanceof Error && /^VERIFICATION_INPUT_(?:MISSING|LIMIT)$/.test(error.message))
          return result("unavailable", null, "验证输入缺失、未覆盖修改文件或超出大小限制。请检查验证配置。");
        throw error;
      }
      if (digest(await this.git.diff(task)) !== diffDigest ||
          await this.git.verificationSnapshot(task, signal) !== snapshotDigest)
        throw new Error("PATCH_CONFLICT");
      if (/[,\r\n\0]/.test(staging)) throw new Error("SANDBOX_PATH_INVALID");
      const args = [
        "run",
        "--rm",
        "--pull=never",
        "--name",
        name,
        "--network",
        "none",
        "--read-only",
        "--ipc",
        "private",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--user",
        "65534:65534",
        "--pids-limit",
        "64",
        "--memory",
        "512m",
        "--cpus",
        "1",
        "--ulimit",
        "nofile=256:256",
        "--log-driver",
        "none",
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=64m,mode=1777",
        "--mount",
        "type=bind,src=" + staging + ",dst=/workspace,readonly",
        "--workdir",
        "/workspace",
        "--env",
        "HOME=/tmp",
        "--env",
        "NODE_ENV=test",
        "--entrypoint",
        verification.executable,
        verification.image,
        ...verification.args,
      ];
      const timed = AbortSignal.timeout(verification.timeoutSeconds * 1000);
      const stop = AbortSignal.any([signal, timed]);
      stop.throwIfAborted();
      const child = spawn("docker", args, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      let output = "";
      child.stdout.on("data", (data: string) => {
        output = (output + data).slice(-12_000);
      });
      child.stderr.on("data", (data: string) => {
        output = (output + data).slice(-12_000);
      });
      let aborted = false;
      let cleanup: Promise<unknown> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const removeContainer = () => docker("docker", ["rm", "-f", name], {
        windowsHide: true,
        timeout: 8_000,
      }).catch(() => {});
      const kill = () => {
        aborted = true;
        child.kill();
        killTimer = setTimeout(() => { child.kill("SIGKILL"); }, 3_000).unref();
        cleanup = removeContainer();
      };
      stop.addEventListener("abort", kill, { once: true });
      try {
        const code = await new Promise<number | null>((done) => {
          child.once("error", () => done(125));
          child.once("close", done);
        });
        clearTimeout(killTimer);
        await cleanup;
        if (aborted) await removeContainer();
        if (signal.aborted) return result("cancelled", code, output);
        if (timed.aborted) return result("failed", 124, output);
        if (code === 0 && !task.verification && !/^# tests [1-9]\d*\s*$/m.test(output))
          return result("failed", code, output + "\n未发现已执行的测试。");
        return result(
          code === 0 ? "passed" : code === 125 ? "unavailable" : "failed",
          code,
          output,
        );
      } finally {
        clearTimeout(killTimer);
        stop.removeEventListener("abort", kill);
      }
    } finally {
      await rm(staging, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    }
  }
}
