const FALLBACK_PAGE_PROTOCOLS = new Set(["http:", "https:", "file:"]);
const AUTO_CLOSE_MS = 2000;
const TOAST_ENTER_MS = 190;
const TOAST_EXIT_MS = 170;
const TAB_MENU_ITEM_ID = "copy-tab-urls";
const TAB_MENU_TITLE_SINGLE = "Copy URL";
const TAB_MENU_TITLE_MULTI = "Copy URLs";
const TAB_MENU_NOTIFICATION_ID = "copy-tab-urls-status";

// Firefox exposes the promise-based `browser` global; Chromium exposes `chrome`
// (and, from Chrome 148, `browser` as well).
const api = globalThis.browser ?? globalThis.chrome;

// Only Firefox implements runtime.getBrowserInfo().
const IS_FIREFOX = typeof api?.runtime?.getBrowserInfo === "function";
const BROWSER_NAME = IS_FIREFOX ? "Firefox" : "This browser";
const SPLIT_VIEW_NONE = api?.tabs?.SPLIT_VIEW_ID_NONE ?? -1;
const WINDOW_ID_NONE = api?.windows?.WINDOW_ID_NONE ?? -1;

const FAILURE_MESSAGES = {
  "restricted-page": `${BROWSER_NAME} blocks this page from extension access.`,
  "no-url": "This tab does not expose a URL the extension can copy.",
  "no-tab-urls": "The selected tabs do not expose any URLs the extension can copy.",
  "probe-failed": "The extension could not determine the focused frame URL.",
  "clipboard-failed": `${BROWSER_NAME} blocked clipboard access for this action.`,
};

// The "Copy URL" / "Copy URLs" tab-strip menu item is Chromium-only (M150+).
// Firefox never grants `contextMenus`, and !IS_FIREFOX enforces isolation.
const TAB_MENU_CONTEXT = api?.contextMenus?.ContextType?.TAB;
const TAB_MENU_SUPPORTED =
  !IS_FIREFOX && typeof api?.contextMenus?.create === "function" && Boolean(TAB_MENU_CONTEXT);

// Register event listeners synchronously at the top level so event pages
// and MV3 service workers wake reliably for every event.

// Firefox only (`page_action`): the page action has to be shown tab by tab.
if (api?.pageAction) {
  api.runtime.onInstalled.addListener(() => {
    void showActiveTabs();
  });

  api.runtime.onStartup.addListener(() => {
    void showActiveTabs();
  });

  api.tabs.onActivated.addListener(({ tabId }) => {
    void showPageAction(tabId);
  });

  api.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (!changeInfo.status && !changeInfo.url) {
      return;
    }

    void showPageAction(tabId);
  });

  api.pageAction.onClicked.addListener((tab) => {
    void copyFocusedUrlForTab(tab);
  });
}

// Chromium only (`action`).
if (api?.action) {
  api.action.onClicked.addListener((tab) => {
    void copyFocusedUrlForTab(tab);
  });
}

api?.commands?.onCommand?.addListener((command, tab) => {
  if (command !== "copy-focused-url") {
    return;
  }

  void copyFocusedUrlForTab(tab);
});

// Chromium only: register the tab-strip menu item on install/update and keep
// its title ("Copy URL" vs "Copy URLs") synced with multi-tab selection.
if (TAB_MENU_SUPPORTED) {
  api.runtime.onInstalled.addListener(() => {
    void registerTabMenuItem();
  });

  api.contextMenus.onClicked.addListener((info, tab) => {
    if (info?.menuItemId !== TAB_MENU_ITEM_ID) {
      return;
    }

    void copySelectedTabUrls(tab);
  });

  api.tabs?.onHighlighted?.addListener(() => {
    void syncTabMenuTitle();
  });

  api.tabs?.onRemoved?.addListener((_tabId, removeInfo) => {
    if (removeInfo?.isWindowClosing) {
      return;
    }

    void syncTabMenuTitle();
  });

  api.tabs?.onUpdated?.addListener((_tabId, changeInfo) => {
    if (changeInfo?.splitViewId === undefined) {
      return;
    }

    void syncTabMenuTitle();
  });

  api.windows?.onFocusChanged?.addListener((windowId) => {
    if (windowId === WINDOW_ID_NONE) {
      return;
    }

    void syncTabMenuTitle();
  });
}

async function showPageAction(tabId) {
  if (typeof api?.pageAction?.show !== "function") {
    return;
  }

  if (!Number.isInteger(tabId) || tabId < 0) {
    return;
  }

  try {
    await api.pageAction.show(tabId);
  } catch {
    // Ignore closed or transient tabs.
  }
}

async function showActiveTabs() {
  if (typeof api?.pageAction?.show !== "function") {
    return;
  }

  try {
    const tabs = await api.tabs.query({ active: true });

    await Promise.all(tabs.map((tab) => showPageAction(tab.id)));
  } catch {
    // Ignore transient startup states.
  }
}

async function copyFocusedUrlForTab(tabFromEvent) {
  const tab = await getActionTargetTab(tabFromEvent);

  if (!tab || !Number.isInteger(tab.id) || tab.id < 0) {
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

  if (!Array.isArray(injectionResults) || injectionResults.some((entry) => entry?.error)) {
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

  if (!(await writeToClipboard(target.url))) {
    await showToastForTab(tab.id, FAILURE_MESSAGES["clipboard-failed"]);
    return;
  }

  await showToastForTab(tab.id, "Copied to clipboard");
}

async function copyPageUrlWithoutProbe(tab) {
  if (!hasUrl(tab?.url) || !(await writeToClipboard(tab.url))) {
    return false;
  }

  await showToastForTab(tab.id, "Copied to clipboard");
  return true;
}

// Chromium 157+ MV3 service workers can write via navigator.clipboard directly
// when granted `clipboardWrite`. Never rejects.
async function writeToClipboard(text) {
  if (typeof globalThis.navigator?.clipboard?.writeText !== "function") {
    return false;
  }

  try {
    await globalThis.navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

async function getActionTargetTab(tabFromEvent) {
  if (tabFromEvent && Number.isInteger(tabFromEvent.id) && tabFromEvent.id >= 0) {
    return tabFromEvent;
  }

  try {
    const tabs = await api.tabs.query({
      active: true,
      lastFocusedWindow: true,
    });

    return tabs[0] ?? null;
  } catch {
    return null;
  }
}

function hasUrl(value) {
  return typeof value === "string" && value.trim() !== "";
}

function getTabCopyUrl(tab) {
  if (hasUrl(tab?.url) && tab.url !== "about:blank") {
    return tab.url;
  }

  if (hasUrl(tab?.pendingUrl)) {
    return tab.pendingUrl;
  }

  return hasUrl(tab?.url) ? tab.url : null;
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

// Chromium marks both panes of a Split View as `highlighted` even without
// multi-selection; exclude a standalone split pair.
function isSingleSplitViewSelection(tabs) {
  if (!Array.isArray(tabs) || tabs.length < 2) {
    return false;
  }

  const splitId = tabs[0]?.splitViewId;

  if (!Number.isInteger(splitId) || splitId === SPLIT_VIEW_NONE) {
    return false;
  }

  return tabs.every((tab) => tab?.splitViewId === splitId);
}

function isMultiTabSelection(highlightedTabs) {
  return (
    Array.isArray(highlightedTabs) &&
    highlightedTabs.length > 1 &&
    !isSingleSplitViewSelection(highlightedTabs)
  );
}

async function getDesiredTabMenuTitle() {
  try {
    const highlighted = await api.tabs.query({
      lastFocusedWindow: true,
      highlighted: true,
    });

    return isMultiTabSelection(highlighted) ? TAB_MENU_TITLE_MULTI : TAB_MENU_TITLE_SINGLE;
  } catch {
    return TAB_MENU_TITLE_SINGLE;
  }
}

async function syncTabMenuTitle() {
  if (!TAB_MENU_SUPPORTED || typeof api.contextMenus?.update !== "function") {
    return;
  }

  const title = await getDesiredTabMenuTitle();

  try {
    await api.contextMenus.update(TAB_MENU_ITEM_ID, { title });
  } catch {
    // Ignore transient states before onInstalled finishes creating the item.
  }
}

async function registerTabMenuItem() {
  if (!TAB_MENU_SUPPORTED) {
    return;
  }

  try {
    // Menu items persist across restarts and updates; reset first to avoid
    // duplicate-id errors or stale entries from prior versions.
    await api.contextMenus.removeAll();
    const title = await getDesiredTabMenuTitle();

    api.contextMenus.create(
      {
        id: TAB_MENU_ITEM_ID,
        title,
        contexts: [TAB_MENU_CONTEXT],
      },
      () => {
        // Reading lastError marks it as handled for the callback-based API.
        const lastError = api.runtime?.lastError;

        if (lastError) {
          console.warn("Focused URL Copy: tab menu item not created.", lastError.message);
        }
      },
    );
  } catch (error) {
    console.warn("Focused URL Copy: tab menu item not created.", error);
  }
}

async function copySelectedTabUrls(clickedTab) {
  if (!clickedTab || !Number.isInteger(clickedTab.id) || clickedTab.id < 0) {
    return;
  }

  const tabs = await resolveSelectedTabs(clickedTab);
  const urls = tabs.map(getTabCopyUrl).filter(hasUrl);

  if (urls.length === 0) {
    await showTabCopyNotification(FAILURE_MESSAGES["no-tab-urls"]);
    return;
  }

  if (!(await writeToClipboard(urls.join("\n")))) {
    await showTabCopyNotification(FAILURE_MESSAGES["clipboard-failed"]);
    return;
  }

  await showTabCopyNotification(
    urls.length === 1 ? "Copied URL to clipboard" : `Copied ${urls.length} URLs to clipboard`,
  );
}

async function showTabCopyNotification(message) {
  if (typeof api?.notifications?.create !== "function") {
    return;
  }

  const manifest = api.runtime?.getManifest?.();
  const title = hasUrl(manifest?.name) ? manifest.name : "Focused URL Copy";
  const iconUrl = getNotificationIconUrl(manifest?.icons);

  try {
    await api.notifications.create(TAB_MENU_NOTIFICATION_ID, {
      type: "basic",
      iconUrl,
      title,
      message,
      silent: true,
    });
  } catch {
    // Best-effort confirmation; clipboard state is unaffected.
  }
}

function getNotificationIconUrl(icons) {
  if (icons && typeof icons === "object") {
    for (const size of ["128", "96", "48", "32", "16"]) {
      if (hasUrl(icons[size])) {
        return api.runtime?.getURL?.(icons[size]) ?? icons[size];
      }
    }
  }

  return api?.runtime?.getURL?.("icons/addon-icon-128.png") ?? "icons/addon-icon-128.png";
}

// Mirrors native browser tab-menu behavior: right-clicking a tab inside an
// explicit multi-tab selection acts on all selected tabs in index order;
// single tabs (including an ungrouped split pane) act only on clickedTab.
async function resolveSelectedTabs(clickedTab) {
  const queryInfo = Number.isInteger(clickedTab.windowId)
    ? { windowId: clickedTab.windowId, highlighted: true }
    : { lastFocusedWindow: true, highlighted: true };

  try {
    const highlighted = (await api.tabs.query(queryInfo)).filter(
      (tab) => Number.isInteger(tab?.id) && tab.id >= 0,
    );

    if (isMultiTabSelection(highlighted) && highlighted.some((tab) => tab.id === clickedTab.id)) {
      return highlighted.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    }
  } catch {
    // Fall back to the clicked tab alone.
  }

  return [clickedTab];
}

function focusProbe() {
  const normalizeFrameSrc = (frameElement) => {
    const baseUri = frameElement?.ownerDocument?.baseURI || document.baseURI || undefined;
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

    const localName = typeof element.localName === "string" ? element.localName.toLowerCase() : "";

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
  const safeAutoCloseMs = Number.isFinite(autoCloseMs) && autoCloseMs > 0 ? autoCloseMs : 2000;
  const safeEnterMs = Number.isFinite(enterMs) && enterMs >= 0 ? enterMs : 190;
  const safeExitMs =
    Number.isFinite(exitMs) && exitMs >= 0 ? Math.min(exitMs, safeAutoCloseMs) : 170;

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
          transform: "translate3d(0, 0, 0) scale(1)",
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

  window.setTimeout(async () => {
    if (!host.isConnected) {
      return;
    }

    if (prefersReducedMotion || typeof box.animate !== "function") {
      removeToast();
      return;
    }

    try {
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

      await exitAnimation.finished;
    } catch {
      // Animation may cancel if the toast is replaced or removed early.
    } finally {
      removeToast();
    }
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
