import { Type } from "typebox";
import type { Store } from "../infra/db.js";
import { repoReadPath, type GitWorkspace } from "../infra/git.js";
import type { ChatGroup, Receipt, Repository, Task, TaskStatus } from "../types.js";
import { object, string, tool } from "../tools/tool.js";
import { id, now } from "../utils.js";

export type Collaboration = { rootTaskID: string; rootRunID: string; remaining: number; asked?: Set<string> };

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
  answer?: string;
};

const repositoryKey = (value: string) => value.trim().normalize("NFKC").toLowerCase();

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
  return tool("ask_dot",
    "向群成员定向提问并等待答复。向筑码查证时指定已登记的 project，可用 readScope 限定仓库子目录。追问传上次的 requestID 作为 replyTo，沿用已固定的提交与范围。",
    object({
      to: Type.String({ enum: group.memberIDs.filter((member) => member !== from) }),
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
      if (replyTo && (!previous || previous.rootTaskID !== scope.rootTaskID || previous.from !== from || previous.to !== to || !previous.answer))
        return { status: "unavailable", answer: "找不到这条可追问的答复。" };
      if (to !== "zhuma" && (project || readScope)) return { status: "unavailable", answer: "仓库范围只适用于筑码查证。" };
      const parentScope = previous?.readScope ?? task.readScope ?? ".";
      let boundedScope: string;
      try { boundedScope = readScope ? repoReadPath(readScope, true) : parentScope; }
      catch { return { status: "unavailable", answer: "请提供仓库内的相对目录。" }; }
      if (parentScope !== "." && boundedScope !== parentScope && !boundedScope.startsWith(parentScope + "/"))
        return { status: "unavailable", answer: "查证范围须在原目录内。" };
      const allowedRepository = previous?.repositoryID ?? task.repositoryID;
      const key = JSON.stringify([to, question.trim().replace(/\s+/g, " "), project ? repositoryKey(project) : allowedRepository, boundedScope]);
      const asked = scope.asked ??= new Set();
      if (asked.has(key)) return { status: "unavailable", answer: "已问过这个问题，请使用已有答复。" };
      if (scope.remaining <= 0) return { status: "unavailable", answer: "本轮群聊问答次数已用完，请根据已有材料回复。" };
      asked.add(key);
      scope.remaining--;
      const requestID = id();
      const exchange: Exchange = { id: requestID, rootTaskID: scope.rootTaskID, from, to, question, replyTo };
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
        const citations = receipt?.citations.slice(0, 6);
        const gaps = receipt?.gaps.slice(0, 4).map((gap) => gap.slice(0, 240));
        store.transaction(() => {
          store.put("dot_exchange", { ...exchange, answer });
          event("dot_answer", { requestID, from: to, to: from, status, answer,
            repositoryID: exchange.repositoryID, commit: exchange.commit, readScope: exchange.readScope, evidenceSource, citations, gaps });
        });
        return {
          requestID, status, answer: answer.slice(0, 1400), repositoryID: exchange.repositoryID, commit: exchange.commit, candidates,
          readScope: exchange.readScope, evidenceSource, citations, gaps,
        };
      };
      try {
        if (to === "zhuma") {
          exchange.readScope = boundedScope;
          if (!project && !allowedRepository) return respond("not_found", "请指定一个已登记的项目后再查证。");
          const lookup = repositoryKey(project ?? allowedRepository!);
          const repositories = store.list<Repository>("repository");
          const matches = repositories.filter(({ id, name, path, sourceURL }) =>
            [id, path, name, sourceURL].some((value) => value && repositoryKey(value) === lookup));
          const pinned = matches.find(({ id }) => id === allowedRepository);
          if (allowedRepository && !pinned) return respond("unavailable", "查证必须沿用原任务的仓库。");
          const repository = pinned ?? (matches.length === 1 ? matches[0] : undefined);
          if (!repository) {
            if (!matches.length) return respond("not_found", `在已登记仓库中没有找到「${project ?? "上次选中的项目"}」。请在工作台登记仓库，再在原任务里回复。`);
            return respond("ambiguous", "有多个仓库同名，请用户确认。", {
              candidates: matches.map(({ id, name, path, sourceURL }) => ({ id, name, source: sourceURL ?? path })),
            });
          }
          exchange.repositoryID = repository.id;
          exchange.commit = (pinned && (previous?.commit ?? task.baseCommitSha)) || await git.resolveCommit(repository, repository.defaultRef);
        }
        signal.throwIfAborted();
        const dotID = to === "zhuma" || to === "resume" || to === "review" ? to : "chat";
        const peer: Task = {
          id: id(), dotID, mode: dotID === "zhuma" ? "inspect" : dotID,
          customDotID: dotID === "chat" ? to : undefined,
          groupID: group.id,
          collaboration: { rootTaskID: scope.rootTaskID, requestID, from, previousAnswer: previous?.answer?.slice(0, 1400) },
          prompt: question,
          repositoryID: exchange.repositoryID ?? null,
          baseCommitSha: exchange.commit ?? null,
          readScope: exchange.readScope,
          allowedPaths: [], worktreePath: null, writeAuthorized: false, createdAt: now(), status: "created",
        };
        const result = await runPeer(peer);
        const receipt = result.receipt;
        const answer = (result.status === "awaiting_user" ? receipt?.gaps.at(-1) || receipt?.conclusion : receipt?.conclusion)
          || "暂时没有收到可用的答复。";
        if (to === "zhuma" && receipt) onEvidence?.(result);
        return respond(result.status, answer.slice(0, 5000), { receipt, sourceTaskID: to === "zhuma" ? result.id : undefined });
      } catch {
        return respond(signal.aborted ? "cancelled" : "failed", signal.aborted ? "这次问答已取消。" : "没有完成这次查证或问答，可以调整问题后重试。");
      }
    });
}
