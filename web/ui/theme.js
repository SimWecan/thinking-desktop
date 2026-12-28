/* Shared Config theme preference. Applied before CSS to avoid a theme flash. */
(function (root) {
  "use strict";

  const STORAGE_KEY = "td.ui.theme";
  const VALUES = new Set(["system", "light", "dark"]);

  function normalize(value) {
    return VALUES.has(value) ? value : "system";
  }

  function read() {
    try { return normalize(root.localStorage.getItem(STORAGE_KEY)); }
    catch { return "system"; }
  }

  function apply(value) {
    const preference = normalize(value);
    if (preference === "system") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.dataset.theme = preference;
    return preference;
  }

  function syncControl(preference) {
    const control = document.getElementById("uiTheme");
    if (control) control.value = preference;
  }

  function set(value) {
    const preference = normalize(value);
    try { root.localStorage.setItem(STORAGE_KEY, preference); } catch {}
    apply(preference);
    syncControl(preference);
  }

  apply(read());
  root.TDTheme = Object.freeze({ key: STORAGE_KEY, read, apply, set });

  root.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY) return;
    syncControl(apply(event.newValue));
  });
  document.addEventListener("DOMContentLoaded", () => {
    syncControl(read());
    document.getElementById("uiTheme")?.addEventListener("change", (event) => set(event.target.value));
  });
})(window);
