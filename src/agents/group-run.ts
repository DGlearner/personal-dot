import type { Store } from "../infra/db.js";
import type { GitWorkspace } from "../infra/git.js";
import type { GroupTurn } from "../infra/group-turn.js";
import type { ChatGroup, Repository, Task, TaskStatus } from "../types.js";
import { id } from "../utils.js";
import { askDot, runGroupPeer, type Collaboration } from "./collaboration.js";
import { groupSocialReply, isGroupSelfIntroduction, requestsVerifiedResume } from "./group-routing.js";
import { namedRepositories } from "./zhuma/project-overview.js";

export type GroupRunOptions = { members: string[]; repository?: Repository; autoClaim?: boolean; turn?: GroupTurn };

const cancelsSourceVerification = (message: string) =>
  /^(?:算了|不用查|不需要查|先不查|先聊|跳过查证|直接写|不用源码)/.test(message.trim());

export function createGroupRun({ task, answer, mentions, scope, store, git, controller, runPeer, event, transition }: {
  task: Task; answer?: string; mentions?: GroupRunOptions; scope: Collaboration;
  store: Store; git: GitWorkspace; controller: AbortController;
  runPeer: (peer: Task) => Promise<Task>; event: (type: string, data: unknown) => void;
  transition: (status: TaskStatus) => void;
}) {
  const signal = controller.signal;
  let parallelReplies: Promise<unknown> | undefined;
  let verifiedSource: Task | undefined;
  let verifiedHandoff: Task["evidenceHandoff"];
  const mentionedReplies: { dot: string; status: TaskStatus; answer: string }[] = [];
  const memberID = task.customDotID ?? task.dotID;
  const selfIntroduction = !!task.groupID && isGroupSelfIntroduction(answer ?? task.prompt);
  const socialReply = task.groupID ? groupSocialReply(answer ?? task.prompt) : undefined;
  const groupMembers = task.groupID ? store.get<ChatGroup>("chat_group", task.groupID) : undefined;
  const independentReply = selfIntroduction || (mentions?.members.length ?? 0) > 1 || task.collaboration?.from === "user";
  const latestMessage = answer ?? task.prompt;
  const verifyBeforeResume = !independentReply && !task.collaboration && !task.resumeInput && !task.evidenceHandoff && task.dotID === "resume" &&
    groupMembers?.memberIDs.includes("zhuma") &&
    !cancelsSourceVerification(latestMessage) &&
    (requestsVerifiedResume(latestMessage) ||
      (task.status === "awaiting_user" && requestsVerifiedResume(task.prompt)));
  const consultGroup = (group: ChatGroup) => askDot(task, group, scope, store, git, runPeer, signal, (result) => {
    if (task.dotID === "resume" && result.status !== "failed" && result.status !== "cancelled" && result.receipt?.citations.length) {
      if (!verifiedSource) {
        verifiedSource = result;
      } else if (verifiedSource.receipt) {
        const seen = new Set(verifiedSource.receipt.citations.map(({ evidenceID }) => evidenceID));
        verifiedSource = {
          ...verifiedSource,
          receipt: {
            ...verifiedSource.receipt,
            citations: [
              ...verifiedSource.receipt.citations,
              ...result.receipt.citations.filter(({ evidenceID }) => !seen.has(evidenceID)),
            ],
            gaps: [...new Set([...verifiedSource.receipt.gaps, ...result.receipt.gaps])],
          },
        };
      }
    }
  });
  async function dispatchReplies() {
    const addressedPeers = mentions?.members.filter((member) => member !== memberID) ?? [];
    if (task.groupID && addressedPeers.length) {
      transition("executing");
      const groupID = task.groupID;
      const replyFrom = async (member: string) => {
        const requestID = id();
        let status: TaskStatus = "failed";
        let response = "这位 Dot 本轮没有完成回复。";
        try {
          const repository = member === "zhuma" && !selfIntroduction ? mentions?.repository : undefined;
          const commit = repository && await git.resolveCommit(repository, repository.defaultRef);
          const reply = await runGroupPeer(groupID, { rootTaskID: task.id, requestID, from: "user", to: member,
            question: answer ?? task.prompt, repositoryID: repository?.id, commit }, runPeer);
          status = reply.status;
          response = reply.answer || response;
        } catch {
          if (signal.aborted) return;
        }
        if (signal.aborted) return;
        event("dot_answer", { requestID, from: member, to: "user", status, answer: response.slice(0, 5000) });
        mentionedReplies.push({ dot: member, status, answer: response.slice(0, 600) });
      };
      if (mentions?.autoClaim) {
        const queue = [...addressedPeers];
        const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
          while (queue.length && !signal.aborted) {
            const member = queue.shift();
            if (member) await replyFrom(member);
          }
        });
        parallelReplies = Promise.allSettled(workers);
      } else {
        for (const member of addressedPeers) {
          signal.throwIfAborted();
          await replyFrom(member);
        }
      }
    }
  }
  async function verifyResume(question: string) {
    if (verifyBeforeResume && groupMembers) {
      const repositories = store.list<Repository>("repository");
      const matchIn = (text: string) => {
        const normalized = text.normalize("NFKC").toLowerCase();
        const exact = repositories.filter((repository) =>
          [repository.id, repository.path, repository.sourceURL]
            .some((value) => value && normalized.includes(value.normalize("NFKC").toLowerCase())));
        return exact.length ? exact : namedRepositories(text, repositories);
      };
      const candidates = task.repositoryID
        ? repositories.filter(({ id }) => id === task.repositoryID)
        : (() => {
            const fromQuestion = matchIn(question);
            return fromQuestion.length ? fromQuestion : matchIn(task.prompt);
          })();
      const project = candidates.length === 1 ? candidates[0] : undefined;
      if (!project) {
        const gap = candidates.length ? "找到多个同名项目，请提供已登记仓库的路径或 ID。" : "请提供要查证的已登记项目名称、仓库路径或 ID。";
        return gap;
      }
      transition("executing");
      await consultGroup(groupMembers).execute(id(), {
        to: "zhuma", project: project.id,
        question: `请查证以下简历需求涉及的项目行为。给出可定位的实现或测试、查证范围和缺口。\n${task.prompt}${answer && answer !== task.prompt ? `\n用户补充：${answer}` : ""}`.slice(0, 3000),
      }, signal);
      signal.throwIfAborted();
      const sourceReceipt = verifiedSource?.receipt;
      const commitSha = verifiedSource?.baseCommitSha;
      if (!verifiedSource || !sourceReceipt || !commitSha) {
        const gap = "本轮没有取得可引用的源码证据。可以补充文件位置或重试查证。";
        return gap;
      }
      verifiedHandoff = {
        sourceTaskID: verifiedSource.id, sourceRunID: sourceReceipt.runID,
        repository: { id: project.id, name: project.name, commitSha, readScope: verifiedSource.readScope ?? "." },
        claims: sourceReceipt.claims ?? [], citations: sourceReceipt.citations, gaps: sourceReceipt.gaps,
      };
    }
  }
  return {
    memberID, selfIntroduction, socialReply, independentReply, mentionedReplies, dispatchReplies, verifyResume, consultGroup,
    get parallelReplies() { return parallelReplies; },
    get verifiedSource() { return verifiedSource; },
    get verifiedHandoff() { return verifiedHandoff; },
  };
}
