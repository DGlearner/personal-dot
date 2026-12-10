import { api } from "../core/api.js";
import { $, element, showDialog } from "../core/dom.js";
import { state } from "../core/state.js";
import { renderAssistantDirectory } from "./assistants.js";
import { renderDotSessions } from "./sessions.js";

export async function bootstrap() {
  const data = await api("/api/bootstrap");
  state.models = { defaultID: data.model, overrides: data.dotModels ?? {}, choices: data.modelChoices ?? [] };
  state.dotSettings = Object.fromEntries((data.dotSettings ?? []).map((settings) => [settings.id, settings]));
  state.dotCapabilities = data.dotCapabilities ?? {};
  const chosen = $("repo").value;
  $("repo").replaceChildren(
    new Option("选择仓库", ""),
    ...data.repositories.map((repo) => new Option(repo.name, repo.id)),
  );
  $("repo").value = data.repositories.some(({ id }) => id === chosen) ? chosen : "";
  $("dot-project-list").replaceChildren(...data.repositories.map(({ name, path, sourceURL }) => {
    const project = element("li", name);
    project.title = sourceURL ?? path;
    return project;
  }));
  $("dot-project-empty").hidden = data.repositories.length > 0;
  state.tasks = data.tasks;
  state.customDots = data.customDots ?? [];
  state.groups = data.groups ?? [];
  renderAssistantDirectory();
  renderDotSessions();
}

export function registerRepository(onRegistered) {
  const input = element("input");
  input.placeholder = "本地 Git 路径、公开 GitHub 仓库或提交链接";
  input.setAttribute("aria-label", "仓库路径");
  showDialog(
    "登记仓库",
    input,
    async () => {
      const { repository } = await api("/api/repositories", {
        path: input.value.trim(),
      });
      await bootstrap();
      $("repo").value = repository.id;
      await onRegistered?.();
    },
    "登记",
  );
}
