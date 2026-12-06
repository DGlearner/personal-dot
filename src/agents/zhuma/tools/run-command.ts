import { Type } from "typebox";
import type { SandboxResult, TestRunner } from "../../../infra/sandbox.js";
import type { Task } from "../../../types.js";
import { object, tool } from "../../../tools/tool.js";

export function runCommand(
  sandbox: TestRunner,
  task: Task,
  signal: AbortSignal,
  onStart: () => void,
  onFinish: (result: SandboxResult) => void,
) {
  return tool(
    "run_command",
    "在隔离容器中运行用户选定的项目验证配置。",
    object({ command: Type.Literal("test") }),
    async ({ command }) => {
      onStart();
      const test = await sandbox.run(task, command, signal);
      onFinish(test);
      return { ...test, output: test.output.slice(-3000) };
    },
  );
}
