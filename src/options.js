const STORAGE_KEY = "tabContextMenuEnabled";
const api = globalThis.browser ?? globalThis.chrome;

const checkbox = document.querySelector("#tab-context-menu");

async function load() {
  let enabled = true;

  try {
    const stored = await api.storage.local.get(STORAGE_KEY);
    enabled = stored?.[STORAGE_KEY] ?? true;
  } catch {
    // Keep the documented default when storage is briefly unavailable.
  }

  checkbox.checked = enabled;
}

checkbox.addEventListener("change", () => {
  api.storage.local.set({ [STORAGE_KEY]: checkbox.checked }).catch(() => {});
});

void load();
