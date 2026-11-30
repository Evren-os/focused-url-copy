# Focused URL Copy

A browser extension for Firefox and Chromium (157+) that copies the focused frame’s URL when available, or falls back to the page URL.

## What It Does

- **Copy the focused frame or page URL**: Click the extension button in the address bar in Firefox or the toolbar in Chromium, or press `Ctrl+Shift+Period` to copy the active frame’s URL, or the page URL if no frame is focused.
  - Customize the shortcut in `about:addons` > **Manage Extension Shortcuts** (Firefox) or `chrome://extensions/shortcuts` (Chromium).
  - Shows a brief confirmation toast in the top-right corner on standard web pages. On restricted pages where script injection is blocked, it falls back to copying the tab URL.
- **Copy multiple tab URLs (Chromium only)**: Right-click a tab and select **Copy URLs** to copy the URLs of all selected tabs to the clipboard, one per line. If the clicked tab isn’t selected, only its URL is copied. Confirms with a silent notification.
- **Local-only**: Runs entirely locally with no network requests, analytics, or remote code.

## Install Locally (Unpacked)

This extension isn’t published on the Firefox Add-ons store or Chrome Web Store yet. Load the prebuilt target folder locally:

### Chromium (Chrome, Brave, Helium - Chromium 157+)

1. Open `chrome://extensions` (or your browser’s extensions page).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select `dist/chromium/`.

### Firefox

#### Temporary (any Firefox edition, cleared on restart)

1. Open `about:debugging` and select **This Firefox**.
2. Click **Load Temporary Add-on…** and select `dist/firefox/manifest.json`.

#### Persistent (`.xpi` / `.zip` package)

1. Package the **contents** of `dist/firefox/` so `manifest.json` sits at the archive root:
   ```sh
   cd dist/firefox && zip -r ../../focused-url-copy.xpi .
   ```
