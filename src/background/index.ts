/**
 * Background service worker — entry point. Only wires Chrome events to services;
 * all logic lives in the *-service.ts files.
 */
import { watchTabNames } from "./tab-name-service.ts";
import type { Request } from "../shared/messages.ts";
import { restoreClosedTab } from "./tab-service.ts";
import { openBar } from "./bar-service.ts";
import { watchBarState } from "./bar-state-service.ts";
import { injectIntoOpenTabs } from "./install-service.ts";
import { watchKeepOpen } from "./keep-open-service.ts";
import { route } from "./router.ts";
import { startLogging } from "./log-service.ts";
import { openSwitcher, watchTabSwitches } from "./switcher-service.ts";
import { kv, log } from "../shared/log.ts";
import { watchWindows, windowState } from "./window-watch-service.ts";

// Diagnostics first: everything below may log, and uncaught errors are recorded from here on.
startLogging();

// Diagnostics: window states and tab switches, to see what Chrome did after each action.
watchWindows();
watchTabNames();

// "Keep window open": closing the last tab doesn't close the window.
watchKeepOpen();

// The bar survives a page reload and keeps what was typed (Arc behaviour).
watchBarState();

// Tab switcher: previews of each tab as it was last seen, and Chrome's Ctrl+Tab taken over.
watchTabSwitches();

// Messages from the command bar, content scripts and extension pages.
chrome.runtime.onMessage.addListener((request: Request, sender, sendResponse) => {
  if (!sender.tab) return false;
  if ((request.type === "rename-tab" || request.type === "tab-name-edit") &&
      (sender.frameId !== 0 || request.id !== undefined) &&
      sender.url?.split("?")[0] !== chrome.runtime.getURL("rename-tab.html")) return false;
  if (request.type === "tab-name" && sender.frameId !== 0) return false;
  route(request, sender.tab).then(sendResponse, (error) => {
    log.error("router", `${request.type} failed`, error);
    sendResponse(null);
  });
  return true; // keep the channel open for the async response
});

// Toolbar button and the optional shortcut from chrome://extensions/shortcuts.
chrome.action.onClicked.addListener((tab) => {
  log.debug("action", `toolbar button ${kv({ tab: tab.id, win: tab.windowId, state: windowState(tab.windowId) })}`);
  openBar(tab);
});
chrome.commands.onCommand.addListener((command, tab) => {
  log.debug("command", `${command} ${kv({ tab: tab?.id, win: tab?.windowId, state: windowState(tab?.windowId) })}`);
  if (command === "restore-tab") void restoreClosedTab();
  if (command === "open-bar") openBar(tab);
  if (command === "tab-switcher") openSwitcher(tab);
  if (command === "tab-switcher-back") openSwitcher(tab, -1);
  // The content script copies (it can show a toast on the page); chrome:// pages have none — ignore.
  if (command === "copy-url" && tab?.id) chrome.tabs.sendMessage(tab.id, { type: "copy-url" }, { frameId: 0 }).catch(() => {});
});

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  log.info("background", `installed ${kv({ reason })}`);
  // First install: the settings page explains the one-time ⌘T setup that removes the new tab flash.
  if (reason === chrome.runtime.OnInstalledReason.INSTALL) chrome.runtime.openOptionsPage();
  await injectIntoOpenTabs();
});
