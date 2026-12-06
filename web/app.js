import { api } from "./core/api.js";
import { $, perform } from "./core/dom.js";
import { parseDotPath } from "./core/routes.js";
import { getDot, profileHash, state } from "./core/state.js";
import { bindSearch, createAssistant, renderAssistantDirectory } from "./view/assistants.js";
import { bootstrap, registerRepository } from "./view/bootstrap.js";
import { bindComposer } from "./view/composer.js";
import { bindDotPanel } from "./view/dot-panel.js";
import { bindMemory, openWorkspaceMemory } from "./view/memory.js";
import { bindProfile, openProfile, showProfileName } from "./view/profile.js";
import { dot, draft, openDot } from "./view/sessions.js";
import { openTask } from "./view/task.js";

bindComposer();
bindDotPanel(() => {
  renderAssistantDirectory();
  dot(state.dot);
});
$("create-assistant").onclick = createAssistant;
bindSearch();
for (const node of document.querySelectorAll("[data-dot]")) {
  node.onclick = () => perform(() => openDot(node.dataset.dot));
}
$("room").onclick = () => draft(state.dot, { room: true });
$("show-history").onclick = () => draft(state.dot, { room: true, showHistory: true });
$("recipient").onchange = () => {
  dot($("recipient").value);
  const url = state.groupID ? "#group/" + state.groupID : "#room/" + state.dot;
  history.replaceState({ ...history.state, recipient: state.dot }, "", "/" + url);
};
$("new-task").onclick = () => {
  draft(state.dot, { room: state.room || !!state.groupID, groupID: state.groupID });
  $("prompt").focus();
};
bindProfile();
bindMemory();
$("close-dialog").onclick = () => $("dialog").close();
$("register").onclick = () => registerRepository();

async function restorePage() {
  const hash = location.hash;
  if (hash === profileHash) return openProfile();
  const workspace = hash.match(/^#memory\/(zhuma|review|resume)$/)?.[1];
  if (workspace) return openWorkspaceMemory(workspace, history.state?.workspaceMemory);
  const taskID = hash.match(/^#task\/([a-f\d-]+)$/)?.[1];
  if (taskID) return openTask(taskID);

  const route = !hash && parseDotPath(location.pathname);
  if (route?.taskID) return openTask(route.taskID);
  if (route && getDot(route.dotID)) return draft(route.dotID);
  const dotID = hash.match(/^#dot\/([\w-]+)$/)?.[1];
  if (getDot(dotID)) return draft(dotID);
  const group = state.groups.find(({ id }) => hash === "#group/" + id);
  const recipient = group ? history.state?.recipient : hash.match(/^#room\/([\w-]+)$/)?.[1];
  draft(getDot(recipient)?.id ?? state.dot, {
    room: true, groupID: group?.id, showHistory: !!history.state?.showHistory,
  });
}

perform(async () => {
  await bootstrap();
  void api("/api/profile").then(({ displayName }) => showProfileName(displayName)).catch(() => {});
  window.addEventListener("popstate", () => perform(restorePage));
  await restorePage();
});
