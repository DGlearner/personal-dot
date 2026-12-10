import { api } from "../core/api.js";
import { $, setPage } from "../core/dom.js";
import { profileHash } from "../core/state.js";
import { closeTaskStream } from "./stream.js";

let profileRequest = 0;

export function showProfileName(displayName) {
  const name = displayName ?? "";
  $("profile-name").textContent = name;
  $("profile-name").hidden = !name;
  $("profile-icon").textContent = Array.from(name)[0] ?? "人";
}

export async function openProfile() {
  const request = ++profileRequest;
  closeTaskStream();
  setPage("profile");
  const field = $("display-name");
  const save = $("save-profile");
  const status = $("profile-status");
  field.disabled = true;
  save.disabled = true;
  status.textContent = "正在加载…";
  try {
    const { displayName } = await api("/api/profile");
    if (request !== profileRequest || $("profile-page").hidden) return;
    showProfileName(displayName);
    field.value = displayName ?? "";
    status.textContent = "";
    field.disabled = false;
    save.disabled = false;
  } catch {
    if (request === profileRequest && !$("profile-page").hidden)
      status.textContent = "个人资料加载失败，请重新打开。";
  }
}

export function bindProfile() {
  $("profile-settings").onclick = () => {
    if (location.hash !== profileHash) {
      history.pushState(null, "", "/" + profileHash);
      void openProfile();
    } else if ($("display-name").disabled && !$("save-profile").dataset.saving) {
      void openProfile();
    }
  };
  $("profile-form").onsubmit = (event) => {
    event.preventDefault();
    const field = $("display-name");
    const save = $("save-profile");
    const status = $("profile-status");
    const displayName = field.value.trim();
    if (save.disabled) return;
    if (!displayName) {
      status.textContent = "请输入显示名称。";
      field.focus();
      return;
    }
    const request = ++profileRequest;
    save.disabled = true;
    save.dataset.saving = "true";
    field.disabled = true;
    status.textContent = "";
    void (async () => {
      try {
        const profile = await api("/api/profile", { displayName });
        showProfileName(profile.displayName);
        if (request !== profileRequest || $("profile-page").hidden) return;
        field.value = profile.displayName;
        status.textContent = "已保存";
      } catch {
        if (request === profileRequest && !$("profile-page").hidden)
          status.textContent = "保存失败，请重试。";
      } finally {
        delete save.dataset.saving;
        if (request === profileRequest && !$("profile-page").hidden) {
          field.disabled = false;
          save.disabled = false;
        }
      }
    })();
  };
}
