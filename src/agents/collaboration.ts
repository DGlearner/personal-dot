import { Type } from "typebox";
import type { Store } from "../infra/db.js";
import { repoReadPath, type GitWorkspace } from "../infra/git.js";
import type { ChatGroup, Receipt, Repository, Task, TaskStatus } from "../types.js";
import { object, string, tool } from "../tools/tool.js";
import { id, now } from "../utils.js";
import type { TurnBudgetPool } from "./budget.js";

export type Collaboration = {
  rootTaskID: string;
  rootRunID: string;
  remaining: number;
  asked?: Set<string>;
  budgetPool?: TurnBudgetPool;
};

type Exchange = {
  id: string;
  rootTaskID: string;
  from: string;
  to: string;
  question: string;
  replyTo?: string;
  repositoryID?: string;
  commit?: string;
  readScope?: string;
  status?: TaskStatus | "not_found" | "ambiguous" | "unavailable";
  answer?: string;
};

const repositoryKey = (value: string) => value.trim().normalize("NFKC").toLowerCase();

export async function runGroupPeer(
  groupID: string,
  request: Pick<Exchange, "to" | "question" | "repositoryID" | "commit" | "readScope"> & NonNullable<Task["collaboration"]>,
  runPeer: (task: Task) => Promise<Task>,
) {
  const { to, from, question, rootTaskID, requestID, repositoryID, commit, readScope, previousAnswer } = request;
  const dotID = to === "zhuma" || to === "resume" || to === "review" ? to : "chat";
  const result = await runPeer({
    id: id(), dotID, mode: dotID === "zhuma" ? "inspect" : dotID, customDotID: dotID === "chat" ? to : undefined,
    groupID, collaboration: { rootTaskID, requestID, from, previousAnswer }, prompt: question,
    repositoryID: repositoryID ?? null, baseCommitSha: commit ?? null, readScope,
    allowedPaths: [], worktreePath: null, writeAuthorized: false, createdAt: now(), status: "created",
  });
  const { status, receipt } = result;
  const answer = (status === "awaiting_user" ? receipt?.gaps.at(-1) : undefined) || receipt?.conclusion;
  return { result, status, receipt, answer };
}

export function askDot(
  task: Task,
  group: ChatGroup,
  scope: Collaboration,
  store: Store,
  git: GitWorkspace,
  runPeer: (task: Task) => Promise<Task>,
  signal: AbortSignal,
  onEvidence?: (result: Task) => void,
) {
  const from = task.customDotID ?? task.dotID;
  const recipients = group.memberIDs.filter((member) => member !== from);
  return tool("ask_dot",
    "向群成员定向提问并等待答复。向筑码查证时指定已登记的 project，可用 readScope 限定仓库子目录。追问传上次的 requestID 作为 replyTo，沿用已固定的提交与范围。",
    object({
      to: recipients.length ? Type.String({ enum: recipients }) : string(64),
      question: string(3000),
      project: Type.Optional(string(1500)),
      readScope: Type.Optional(string(500)),
      replyTo: Type.Optional(string(64)),
    }),
    async ({ to, question, project, replyTo, readScope }: { to: string; question: string; project?: string; replyTo?: string; readScope?: string }) => {
      signal.throwIfAborted();
      const currentGroup = store.get<ChatGroup>("chat_group", group.id);
      if (task.collaboration || from === to || !currentGroup?.memberIDs.includes(from) || !currentGroup.memberIDs.includes(to))
        return { status: "unavailable", answer: "收件人必须是同群的其他成员。" };
      const previous = replyTo ? store.get<Exchange>("dot_exchange", replyTo) : undefined;
      if (replyTo && (!previous || previous.rootTaskID !== scope.rootTaskID || previous.from !== from || previous.to !== to ||
          !previous.answer || (previous.status && previous.status !== "completed" && previous.status !== "awaiting_user")))
        return { status: "unavailable", answer: "找不到这条可追问的答复。" };
      if (to !== "zhuma" && (project || readScope)) return { status: "unavailable", answer: "仓库范围只适用于筑码查证。" };
      const parentScope = previous?.readScope ?? task.readScope ?? ".";
      let boundedScope: string;
      try { boundedScope = readScope ? repoReadPath(readScope, true) : parentScope; }
      catch { return { status: "unavailable", answer: "请提供仓库内的相对目录。" }; }
      if (parentScope !== "." && boundedScope !== parentScope && !boundedScope.startsWith(parentScope + "/"))
        return { status: "unavailable", answer: "查证范围须在原目录内。" };
      const allowedRepository = previous?.repositoryID ?? task.repositoryID;
      let resolvedRepository: Repository | undefined;
      if (to === "zhuma") {
        if (!project && !allowedRepository)
          return { status: "not_found", answer: "请指定一个已登记的项目后再查证。" };
        const lookup = repositoryKey(project ?? allowedRepository!);
        const repositories = store.list<Repository>("repository");
        const matches = repositories.filter(({ id, name, path, sourceURL }) =>
          [id, path, name, sourceURL].some((value) => value && repositoryKey(value) === lookup));
        const pinned = matches.find(({ id }) => id === allowedRepository);
        if (allowedRepository && !pinned)
          return { status: "unavailable", answer: "查证必须沿用原任务的仓库。" };
        resolvedRepository = pinned ?? (matches.length === 1 ? matches[0] : undefined);
        if (!resolvedRepository) {
          if (!matches.length)
            return { status: "not_found", answer: `在已登记仓库中没有找到「${project ?? "上次选中的项目"}」。请在工作台登记仓库，再在原任务里回复。` };
          return {
            status: "ambiguous",
            answer: "有多个仓库同名，请用户确认。",
            candidates: matches.map(({ id, name, path, sourceURL }) => ({ id, name, source: sourceURL ?? path })),
          };
        }
      }
      const key = JSON.stringify([to, question.trim().replace(/\s+/g, " "), resolvedRepository?.id ?? allowedRepository, boundedScope, replyTo ?? ""]);
      const asked = scope.asked ??= new Set();
      if (asked.has(key)) return { status: "unavailable", answer: "已问过这个问题，请使用已有答复。" };
      if (scope.remaining <= 0) return { status: "unavailable", answer: "本轮群聊问答次数已用完，请根据已有材料回复。" };
      asked.add(key);
      scope.remaining--;
      const exchange: Exchange = { id: id(), rootTaskID: scope.rootTaskID, from, to, question, replyTo };
      const requestID = exchange.id;
      const event = (type: string, data: object) => store.event(scope.rootTaskID, scope.rootRunID, type, data);
      store.transaction(() => {
        store.put("dot_exchange", exchange);
        event("dot_question", { requestID, from, to, question, replyTo });
      });
      const respond = (status: TaskStatus | "not_found" | "ambiguous" | "unavailable", answer: string, options?: {
        candidates?: { id: string; name: string; source: string }[];
        receipt?: Receipt;
        sourceTaskID?: string;
      }) => {
        const { receipt, candidates, sourceTaskID } = options ?? {};
        const evidenceSource = receipt && sourceTaskID ? { taskID: sourceTaskID, runID: receipt.runID } : undefined;
        const reply = {
          requestID, status, answer, repositoryID: exchange.repositoryID, commit: exchange.commit,
          readScope: exchange.readScope, evidenceSource, citations: receipt?.citations.slice(0, 6),
          gaps: receipt?.gaps.slice(0, 4).map((gap) => gap.slice(0, 240)),
        };
        store.transaction(() => {
          store.put("dot_exchange", { ...exchange, status, answer });
          event("dot_answer", { ...reply, from: to, to: from });
        });
        return { ...reply, answer: answer.slice(0, 1400), candidates };
      };
      try {
        if (to === "zhuma" && resolvedRepository) {
          exchange.readScope = boundedScope;
          exchange.repositoryID = resolvedRepository.id;
          exchange.commit = (allowedRepository && (previous?.commit ?? task.baseCommitSha)) ||
            await git.resolveCommit(resolvedRepository, resolvedRepository.defaultRef);
        }
        signal.throwIfAborted();
        const { result, status, receipt, answer } = await runGroupPeer(group.id,
          { ...exchange, requestID, previousAnswer: previous?.answer?.slice(0, 1400) }, runPeer);
        if (status === "cancelled" || status === "failed") asked.delete(key);
        const usableEvidence = to === "zhuma" && status !== "failed" && status !== "cancelled" && !!receipt?.citations.length;
        if (usableEvidence) onEvidence?.(result);
        return respond(status, (answer || "暂时没有收到可用的答复。").slice(0, 5000),
          { receipt, sourceTaskID: usableEvidence ? result.id : undefined });
      } catch {
        asked.delete(key);
        const cancelled = signal.aborted && signal.reason?.message === "RUN_CANCELLED";
        return respond(cancelled ? "cancelled" : "failed",
          cancelled ? "这次问答已取消。" : "没有完成这次查证或问答，可以调整问题后重试。");
      }
    });
}
