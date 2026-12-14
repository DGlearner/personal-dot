const STORAGE_KEY = "personal-dot-theme";

export function getTheme() {
  try {
    return localStorage.getItem(STORAGE_KEY) === "dark" ? "dark" : "light";
  } catch {
    return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  }
}

export function applyTheme(theme) {
  const resolved = theme === "dark" ? "dark" : "light";
  const root = document.documentElement;
  root.classList.add("theme-switching");
  root.dataset.theme = resolved;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute("content", resolved === "dark" ? "#111318" : "#ffffff");
  }
  for (const button of document.querySelectorAll("#theme-toggle")) {
    const isDark = resolved === "dark";
    button.setAttribute("aria-pressed", String(isDark));
    button.textContent = isDark ? "☀ 浅色" : "☾ 深色";
    button.setAttribute("title", isDark ? "切换浅色模式" : "切换深色模式");
  }
  void root.offsetHeight;
  requestAnimationFrame(() => root.classList.remove("theme-switching"));
  return resolved;
}

export function initTheme() {
  const initial = applyTheme(getTheme());
  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY) {
      applyTheme(event.newValue === "dark" ? "dark" : "light");
    }
  });
  return initial;
}

export function bindThemeToggle(button) {
  if (!button) return;
  applyTheme(document.documentElement.dataset.theme || getTheme());
  button.addEventListener("click", () => {
    const current = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    const next = current === "dark" ? "light" : "dark";
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Ignore storage errors in restricted browsing contexts.
    }
    applyTheme(next);
  });
}
