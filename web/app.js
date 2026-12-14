import { api } from "./core/api.js";
import { $, perform } from "./core/dom.js";
import { parseDotPath } from "./core/routes.js";
import { getDot, profileHash, state } from "./core/state.js";
import { bindThemeToggle, initTheme } from "./core/theme.js";
import { showPendingActions } from "./view/action-recovery.js";
import { bindSearch, createAssistant, renderAssistantDirectory } from "./view/assistants.js";
import { bootstrap, registerRepository } from "./view/bootstrap.js";
import { bindComposer, focusComposer } from "./view/composer.js";
import { bindDotPanel } from "./view/dot-panel.js";
import { bindMemory, openWorkspaceMemory } from "./view/memory.js";
import { bindProfile, openProfile, showProfileName } from "./view/profile.js";
import { dot, draft, openDot } from "./view/sessions.js";
import { openGroup, openTask } from "./view/task.js";

initTheme();
bindThemeToggle($("theme-toggle"));
bindComposer();
window.addEventListener("pending-action", () => showPendingActions(openTask, openWorkspaceMemory));
bindDotPanel(() => {
  renderAssistantDirectory();
  dot(state.dot);
});
$("create-assistant").onclick = () => createAssistant();
bindSearch();
for (const node of document.querySelectorAll("[data-dot]")) {
  node.onclick = () => perform(() => openDot(node.dataset.dot));
}
$("show-history").onclick = () => draft(state.dot, { showHistory: true });
function openRecentGroup() {
  const latest = state.tasks.find((task) => state.groups.some(({ id }) => id === task.groupID));
  const groupID = latest?.groupID ?? state.groups[0]?.id;
  return groupID ? openGroup(groupID) : draft(state.dot, { room: true, groupDirectory: true });
}
$("room").onclick = () => perform(openRecentGroup);
$("new-task").onclick = () => {
  if (state.groupDirectory || state.groupID) return createAssistant("group");
  draft(state.dot, { room: state.room });
  focusComposer();
};
$("new-group-topic").onclick = () => {
  draft(state.dot, { room: true, groupID: state.groupID });
  focusComposer();
};
bindProfile();
bindMemory();
$("close-dialog").onclick = () => $("dialog").close();
$("register").onclick = () => registerRepository();

async function restorePage() {
  const hash = location.hash;
  if (hash === "#groups") return openRecentGroup();
  if (hash === profileHash) return openProfile();
  const reviewMemoryID = hash.match(/^#memory\/review\/([a-f\d-]+)$/i)?.[1];
  if (reviewMemoryID) return openWorkspaceMemory("review", { selectedID: reviewMemoryID });
  const workspace = hash.match(/^#memory\/(zhuma|review|resume)$/)?.[1];
  if (workspace) return openWorkspaceMemory(workspace, history.state?.workspaceMemory);
  const taskID = hash.match(/^#task\/([a-f\d-]+)$/i)?.[1];
  if (taskID) return openTask(taskID);

  const route = !hash && parseDotPath(location.pathname);
  if (route?.taskID) return openTask(route.taskID);
  if (route && getDot(route.dotID)) return draft(route.dotID);
  const dotID = hash.match(/^#dot\/([\w-]+)$/)?.[1];
  if (getDot(dotID)) return draft(dotID);
  const groupRoute = hash.match(/^#group\/([a-f\d-]+)(?:\/([a-f\d-]+))?$/i);
  const group = state.groups.find(({ id }) => id === groupRoute?.[1]);
  if (group && groupRoute[2]) {
    try {
      return await openTask(groupRoute[2]);
    } catch {
      return openGroup(group.id);
    }
  }
  const recipient = group ? history.state?.recipient : hash.match(/^#room\/([\w-]+)$/)?.[1];
  if (group && !history.state?.newTopic) return openGroup(group.id, getDot(recipient)?.id ?? state.dot);
  if (!group && !recipient) return openDot(state.dot);
  draft(getDot(recipient)?.id ?? state.dot, {
    room: false, groupID: group?.id, showHistory: !!history.state?.showHistory,
  });
}

window.addEventListener("popstate", () => perform(restorePage));
perform(async () => {
  try {
    await bootstrap();
    void api("/api/profile").then(({ displayName }) => showProfileName(displayName)).catch(() => {});
    await restorePage();
    showPendingActions(openTask, openWorkspaceMemory);
  } catch (error) {
    draft(state.dot);
    throw error;
  }
});
