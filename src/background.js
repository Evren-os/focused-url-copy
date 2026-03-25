const FALLBACK_PAGE_PROTOCOLS = new Set(["http:", "https:", "file:"]);
const AUTO_CLOSE_MS = 2000;
const TOAST_ENTER_MS = 190;
const TOAST_EXIT_MS = 170;

const FAILURE_MESSAGES = {
  "restricted-page": "Firefox blocks this page from extension access.",
  "no-url": "This tab does not expose a URL the extension can copy.",
  "probe-failed": "The extension could not determine the focused frame URL.",
  "clipboard-failed": "Firefox blocked clipboard access for this action.",
};

function showPageAction(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) {
    return;
  }

  browser.pageAction.show(tabId).catch(() => {});
}

async function showActiveTabs() {
  try {
    const tabs = await browser.tabs.query({ active: true });

    await Promise.all(
      tabs
        .map((tab) => tab.id)
        .filter((tabId) => Number.isInteger(tabId))
        .map((tabId) => browser.pageAction.show(tabId).catch(() => {})),
    );
  } catch {
    // Ignore transient startup states.
  }
}

browser.runtime.onInstalled.addListener(() => {
  void showActiveTabs();
});

browser.runtime.onStartup.addListener(() => {
  void showActiveTabs();
});

browser.tabs.onActivated.addListener(({ tabId }) => {
  showPageAction(tabId);
});

browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.status && !changeInfo.url) {
    return;
  }

  showPageAction(tabId);
});

browser.pageAction.onClicked.addListener((tab) => {
  void copyFocusedUrlForTab(tab);
});

browser.commands.onCommand.addListener((command, tab) => {
  if (command !== "copy-focused-url") {
    return;
  }

  void copyFocusedUrlForTab(tab);
});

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
    injectionResults = await browser.scripting.executeScript({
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
    const tabs = await browser.tabs.query({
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
    if (!element || element.nodeType !== 1) {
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
    await browser.scripting.executeScript({
      target: { tabId },
      func: showToast,
      args: [message, AUTO_CLOSE_MS, TOAST_ENTER_MS, TOAST_EXIT_MS],
    });
  } catch {
    // Firefox blocks in-page UI on built-in pages such as about:preferences.
  }
}
