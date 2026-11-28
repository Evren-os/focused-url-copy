const FALLBACK_PAGE_PROTOCOLS = new Set(["http:", "https:", "file:"]);
const AUTO_CLOSE_MS = 2000;
const TOAST_ENTER_MS = 190;
const TOAST_EXIT_MS = 170;
const TAB_MENU_STORAGE_KEY = "tabContextMenuEnabled";
const TAB_MENU_ITEM_ID = "copy-tab-urls";
const TAB_MENU_CONTEXTS = ["tab"];
const BADGE_AUTO_CLEAR_MS = 2000;
const BADGE_SUCCESS_COLOR = "#15803d";
const BADGE_FAILURE_COLOR = "#b91c1c";

const FAILURE_MESSAGES = {
  "restricted-page": "Firefox blocks this page from extension access.",
  "no-url": "This tab does not expose a URL the extension can copy.",
  "probe-failed": "The extension could not determine the focused frame URL.",
  "clipboard-failed": "Firefox blocked clipboard access for this action.",
};

// Firefox exposes the promise-based `browser` global; Chromium exposes `chrome`.
const api = globalThis.browser ?? globalThis.chrome;

// The tab-strip context menu stays dormant unless the loaded manifest granted
// both `contextMenus` and `storage`.
function tabMenuSupported() {
  return (
    typeof api?.contextMenus?.create === "function" &&
    typeof api?.storage?.local?.get === "function"
  );
}

function showPageAction(tabId) {
  if (typeof api?.pageAction?.show !== "function") {
    return;
  }

  if (!Number.isInteger(tabId) || tabId < 0) {
    return;
  }

  api.pageAction.show(tabId).catch(() => {});
}

async function showActiveTabs() {
  if (typeof api?.pageAction?.show !== "function") {
    return;
  }

  try {
    const tabs = await api.tabs.query({ active: true });

    await Promise.all(
      tabs
        .map((tab) => tab.id)
        .filter((tabId) => Number.isInteger(tabId))
        .map((tabId) => api.pageAction.show(tabId).catch(() => {})),
    );
  } catch {
    // Ignore transient startup states.
  }
}

api.runtime.onInstalled.addListener(() => {
  void showActiveTabs();
  void syncTabMenuItemToStoredSetting();
});

api.runtime.onStartup.addListener(() => {
  void showActiveTabs();
  void syncTabMenuItemToStoredSetting();
});

if (api?.pageAction) {
  api.tabs.onActivated.addListener(({ tabId }) => {
    showPageAction(tabId);
  });

  api.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (!changeInfo.status && !changeInfo.url) {
      return;
    }

    showPageAction(tabId);
  });

  api.pageAction.onClicked.addListener((tab) => {
    void copyFocusedUrlForTab(tab);
  });
}

if (api?.action) {
  api.action.onClicked.addListener((tab) => {
    void copyFocusedUrlForTab(tab);
  });
}

api.commands.onCommand.addListener((command, tab) => {
  if (command !== "copy-focused-url") {
    return;
  }

  void copyFocusedUrlForTab(tab);
});

if (tabMenuSupported()) {
  api.contextMenus.onClicked.addListener((_info, tab) => {
    void copySelectedTabUrls(tab);
  });

  api.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local" || !(TAB_MENU_STORAGE_KEY in (changes ?? {}))) {
      return;
    }

    void syncTabMenuItem(changes[TAB_MENU_STORAGE_KEY]?.newValue ?? true);
  });
}

async function copyFocusedUrlForTab(tabFromEvent) {
  const tab = await getActionTargetTab(tabFromEvent);

  if (!tab || !Number.isInteger(tab.id)) {
    return;
  }

  if (isExplicitlyRestrictedPageUrl(tab.url)) {
    if (!(await copyPageUrlWithoutProbe(tab))) {
      await showToastForTab(tab.id, FAILURE_MESSAGES["restricted-page"]);
    }

    return;
  }

  let injectionResults;

  try {
    injectionResults = await api.scripting.executeScript({
      target: { tabId: tab.id },
      func: focusProbe,
    });
  } catch {
    if (await copyPageUrlWithoutProbe(tab)) {
      return;
    }

    await showToastForTab(tab.id, FAILURE_MESSAGES["restricted-page"]);
    return;
  }

  if (injectionResults.some((entry) => entry.error)) {
    await showToastForTab(tab.id, FAILURE_MESSAGES["probe-failed"]);
    return;
  }

  const probeResult = injectionResults[0]?.result ?? null;
  const target = resolveCopyTarget({
    probeResult,
    tabUrl: tab.url ?? null,
  });

  if (!target.ok) {
    await showToastForTab(tab.id, FAILURE_MESSAGES[target.failure]);
    return;
  }

  try {
    await navigator.clipboard.writeText(target.url);
  } catch {
    await showToastForTab(tab.id, FAILURE_MESSAGES["clipboard-failed"]);
    return;
  }

  await showToastForTab(tab.id, "Copied to clipboard");
}

async function copyPageUrlWithoutProbe(tab) {
  if (!hasUrl(tab?.url)) {
    return false;
  }

  try {
    await navigator.clipboard.writeText(tab.url);
  } catch {
    return false;
  }

  await showToastForTab(tab.id, "Copied to clipboard");
  return true;
}

async function getActionTargetTab(tabFromEvent) {
  if (tabFromEvent && Number.isInteger(tabFromEvent.id)) {
    return tabFromEvent;
  }

  try {
    const tabs = await api.tabs.query({
      active: true,
      currentWindow: true,
    });

    return tabs[0] ?? null;
  } catch {
    return null;
  }
}

function hasUrl(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isExplicitlyRestrictedPageUrl(value) {
  if (!hasUrl(value)) {
    return false;
  }

  try {
    return !FALLBACK_PAGE_PROTOCOLS.has(new URL(value).protocol);
  } catch {
    return true;
  }
}

function resolveCopyTarget({ probeResult, tabUrl }) {
  if (probeResult && hasUrl(probeResult.focusedUrl)) {
    return {
      ok: true,
      url: probeResult.focusedUrl,
    };
  }

  if (probeResult && hasUrl(probeResult.topUrl)) {
    return {
      ok: true,
      url: probeResult.topUrl,
    };
  }

  if (hasUrl(tabUrl)) {
    try {
      if (FALLBACK_PAGE_PROTOCOLS.has(new URL(tabUrl).protocol)) {
        return {
          ok: true,
          url: tabUrl,
        };
      }
    } catch {
      // Invalid tab URLs are treated as unavailable.
    }
  }

  return {
    ok: false,
    failure: hasUrl(tabUrl) ? "restricted-page" : "no-url",
  };
}

async function syncTabMenuItemToStoredSetting() {
  if (!tabMenuSupported()) {
    return;
  }

  let enabled = true;

  try {
    const stored = await api.storage.local.get(TAB_MENU_STORAGE_KEY);
    enabled = stored?.[TAB_MENU_STORAGE_KEY] ?? true;
  } catch {
    // Keep the documented default when storage is briefly unavailable.
  }

  await syncTabMenuItem(enabled);
}

async function syncTabMenuItem(enabled) {
  const menus = api?.contextMenus;

  if (typeof menus?.removeAll !== "function") {
    return;
  }

  try {
    // Menu items persist across service-worker restarts; resetting first
    // keeps a single item and avoids duplicate-id creation errors.
    await menus.removeAll();
  } catch {
    // A failed reset is recovered by the duplicate-id check below.
  }

  if (!enabled) {
    return;
  }

  menus.create(
    {
      id: TAB_MENU_ITEM_ID,
      title: "Copy URLs",
      contexts: TAB_MENU_CONTEXTS,
    },
    () => {
      // Reading lastError marks it as handled for the callback-based API.
      const lastError = api.runtime?.lastError;

      if (lastError) {
        console.warn(
          "Focused URL Copy: context menu item not created.",
          lastError.message,
        );
      }
    },
  );
}

async function copySelectedTabUrls(clickedTab) {
  try {
    const selectedTabs = await resolveSelectedTabs(clickedTab);
    const copyableTabs = selectedTabs.filter((tab) => isCopyableUrl(tab?.url));

    if (copyableTabs.length === 0) {
      await flashActionBadge("!", BADGE_FAILURE_COLOR);
      return;
    }

    const text = copyableTabs.map((tab) => tab.url).join("\n");

    try {
      await navigator.clipboard.writeText(text);
    } catch {
      await flashActionBadge("!", BADGE_FAILURE_COLOR);
      return;
    }

    const label = copyableTabs.length > 99 ? "✓99+" : `✓${copyableTabs.length}`;

    await flashActionBadge(label, BADGE_SUCCESS_COLOR);
  } catch {
    await flashActionBadge("!", BADGE_FAILURE_COLOR);
  }
}

async function resolveSelectedTabs(clickedTab) {
  let selectedTabs = [];

  try {
    selectedTabs = await api.tabs.query({
      currentWindow: true,
      highlighted: true,
    });
  } catch {
    return clickedTab && Number.isInteger(clickedTab.id) ? [clickedTab] : [];
  }

  const tabsById = new Map();

  for (const tab of selectedTabs) {
    if (tab && Number.isInteger(tab.id)) {
      tabsById.set(tab.id, tab);
    }
  }

  if (
    clickedTab &&
    Number.isInteger(clickedTab.id) &&
    !tabsById.has(clickedTab.id)
  ) {
    tabsById.set(clickedTab.id, clickedTab);
  }

  return [...tabsById.values()].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
}

function isCopyableUrl(value) {
  return hasUrl(value) && !isExplicitlyRestrictedPageUrl(value);
}

async function flashActionBadge(text, color) {
  const actionApi = api?.action;

  if (typeof actionApi?.setBadgeText !== "function") {
    return;
  }

  try {
    await actionApi.setBadgeText({ text });

    if (typeof actionApi.setBadgeBackgroundColor === "function") {
      await actionApi.setBadgeBackgroundColor({ color });
    }

    setTimeout(() => {
      actionApi.setBadgeText({ text: "" }).catch(() => {});
    }, BADGE_AUTO_CLEAR_MS);
  } catch {
    // Badge feedback is best-effort; the clipboard state is unaffected.
  }
}

function focusProbe() {
  const normalizeFrameSrc = (frameElement) => {
    const baseUri =
      frameElement?.ownerDocument?.baseURI || document.baseURI || undefined;
    const rawSrc = frameElement.getAttribute("src");

    if (typeof rawSrc === "string" && rawSrc.trim() !== "") {
      try {
        return new URL(rawSrc, baseUri).href;
      } catch {
        return rawSrc;
      }
    }

    try {
      return typeof frameElement.src === "string" && frameElement.src !== ""
        ? frameElement.src
        : null;
    } catch {
      return null;
    }
  };

  const isFrameElement = (element) => {
    if (element?.nodeType !== 1) {
      return false;
    }

    const localName =
      typeof element.localName === "string"
        ? element.localName.toLowerCase()
        : "";

    return localName === "iframe" || localName === "frame";
  };

  let currentDocument = document;
  let currentUrl = window.location.href;

  while (true) {
    const activeElement = currentDocument.activeElement;

    if (!isFrameElement(activeElement)) {
      break;
    }

    const frameUrl = normalizeFrameSrc(activeElement);

    try {
      const nextWindow = activeElement.contentWindow;

      if (!nextWindow) {
        return {
          topUrl: window.location.href,
          focusedUrl: frameUrl,
        };
      }

      currentDocument = nextWindow.document;
      currentUrl = nextWindow.location.href;
    } catch {
      return {
        topUrl: window.location.href,
        focusedUrl: frameUrl,
      };
    }
  }

  return {
    topUrl: window.location.href,
    focusedUrl: currentUrl,
  };
}

function showToast(message, autoCloseMs, enterMs, exitMs) {
  const hostId = "focused-url-copy-toast-host";
  const previous = document.getElementById(hostId);
  const safeAutoCloseMs =
    Number.isFinite(autoCloseMs) && autoCloseMs > 0 ? autoCloseMs : 2000;
  const safeEnterMs = Number.isFinite(enterMs) && enterMs >= 0 ? enterMs : 190;
  const safeExitMs =
    Number.isFinite(exitMs) && exitMs >= 0
      ? Math.min(exitMs, safeAutoCloseMs)
      : 170;

  if (previous) {
    previous.remove();
  }

  const host = document.createElement("div");
  host.id = hostId;
  host.style.all = "initial";
  host.style.position = "fixed";
  host.style.top = "22px";
  host.style.right = "22px";
  host.style.zIndex = "2147483647";
  host.style.pointerEvents = "none";

  const root = host.attachShadow({ mode: "closed" });
  const box = document.createElement("section");
  box.setAttribute("role", "status");
  box.setAttribute("aria-live", "polite");
  box.style.maxWidth = "320px";
  box.style.padding = "12px 14px";
  box.style.borderRadius = "12px";
  box.style.background = "rgba(17, 24, 39, 0.96)";
  box.style.color = "#f8fafc";
  box.style.font = "13px/1.45 system-ui, sans-serif";
  box.style.boxShadow = "0 18px 42px rgba(15, 23, 42, 0.28)";
  box.style.border = "1px solid rgba(255, 255, 255, 0.08)";
  box.style.transformOrigin = "top right";

  const text = document.createElement("p");
  text.textContent = message;
  text.style.margin = "0";

  box.append(text);
  root.append(box);

  (document.body || document.documentElement).append(host);
  const removeToast = () => host.remove();

  const prefersReducedMotion =
    window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;

  if (!prefersReducedMotion && typeof box.animate === "function") {
    box.animate(
      [
        {
          opacity: 0,
          transform: "translate3d(0, -10px, 0) scale(0.985)",
          filter: "blur(5px)",
        },
        {
          opacity: 1,
          transform: "translate3d(0, 1px, 0) scale(1)",
          filter: "blur(0)",
          offset: 0.72,
        },
        {
          opacity: 1,
          transform: "translate3d(0, 0,, 0) scale(1)".replace(",,", ", "),
          filter: "blur(0)",
        },
      ],
      {
        duration: safeEnterMs,
        easing: "cubic-bezier(0.22, 0.9, 0.32, 1)",
        fill: "both",
      },
    );
  }

  const exitDelay = Math.max(0, safeAutoCloseMs - safeExitMs);

  window.setTimeout(() => {
    if (!host.isConnected) {
      return;
    }

    if (prefersReducedMotion) {
      removeToast();
      return;
    }

    if (typeof box.animate !== "function") {
      removeToast();
      return;
    }

    const exitAnimation = box.animate(
      [
        {
          opacity: 1,
          transform: "translate3d(0, 0, 0) scale(1)",
          filter: "blur(0)",
        },
        {
          opacity: 0,
          transform: "translate3d(0, -8px, 0) scale(0.992)",
          filter: "blur(4px)",
        },
      ],
      {
        duration: safeExitMs,
        easing: "cubic-bezier(0.4, 0, 1, 1)",
        fill: "forwards",
      },
    );

    exitAnimation.finished.catch(() => {}).finally(removeToast);
  }, exitDelay);
}

async function showToastForTab(tabId, message) {
  try {
    await api.scripting.executeScript({
      target: { tabId },
      func: showToast,
      args: [message, AUTO_CLOSE_MS, TOAST_ENTER_MS, TOAST_EXIT_MS],
    });
  } catch {
    // Built-in pages (about:*, chrome://*) block in-page UI injection.
  }
}
