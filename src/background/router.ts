import { setLanguage } from "../i18n/index.ts";
import type { Request, ResponseMap } from "../shared/messages.ts";
import { settingsRepository } from "../shared/settings-repository.ts";
import { kv, log } from "../shared/log.ts";
import { dismissPalettePage, handleNewTab, openBar } from "./bar-service.ts";
import { clearLog, readLog, recordLog } from "./log-service.ts";
import { loadDraft, markOverlay, saveDraft } from "./bar-state-service.ts";
import { choiceKey, clearLearned, recordChoice } from "./choice-service.ts";
import { runCommand } from "./command-service.ts";
import { open } from "./navigation-service.ts";
import { search } from "./search-service.ts";
import { suggest } from "./suggest-service.ts";
import { setCtrlState, setSwitcherState, switchPrevious, switchTab, switcherTabs, switcherThumbnails } from "./switcher-service.ts";
import { nameForEntry, editTabName, editorTitle } from "./tab-name-service.ts";
import { restoreClosedTab } from "./tab-service.ts";

/**
 * Message router — the "controller" of the background.
 * Maps each request type (see src/shared/messages.ts) to a service call.
 * `sender` is the tab the message came from: the page with the overlay or the palette page.
 */
/** Requests sent on every keystroke or by the log itself: tracing them would drown everything else. */
const QUIET = new Set<Request["type"]>(["log", "log-get", "log-clear", "draft-save", "draft-get"]);

/** Every request with the tab it came from, how long it took and whether it failed. */
export async function route(request: Request, sender: chrome.tabs.Tab): Promise<ResponseMap[Request["type"]]> {
  if (QUIET.has(request.type)) return dispatch(request, sender);
  const started = performance.now();
  try {
    const result = await dispatch(request, sender);
    log.debug("router", `${request.type} ${kv({ tab: sender.id, win: sender.windowId, ms: Math.round(performance.now() - started) })}`);
    return result;
  } catch (error) {
    log.debug("router", `${request.type} failed ${kv({ tab: sender.id, ms: Math.round(performance.now() - started) })}`);
    throw error;
  }
}

async function dispatch(request: Request, sender: chrome.tabs.Tab): Promise<ResponseMap[Request["type"]]> {
  // The log is answered first: it must work even when settings can't be read.
  if (request.type === "tab-name") return nameForEntry(sender, request.entry);
  if (request.type === "log") return recordLog(request.entry);
  if (request.type === "log-get") return readLog();
  if (request.type === "log-clear") return clearLog();
  switch (request.type) {
    case "search": {
      const settings = await settingsRepository.get();
      setLanguage(settings.appearance.language);
      return search(request.query, sender, request.overlay, settings);
    }
    case "suggest": {
      const settings = await settingsRepository.get();
      setLanguage(settings.appearance.language);
      return suggest(request.query, sender, settings);
    }
    case "draft-save":
      return saveDraft(request.draft);
    case "draft-get":
      return loadDraft();
    case "overlay-state":
      return markOverlay(sender, request.open);
    // Running something ends the bar's session: a "Reload tab" must not bring it back.
    case "open":
      await markOverlay(sender, false);
      if (request.item) void recordChoice(request.text, choiceKey(request.item), sender); // off the Enter path
      return open(request, sender);
    case "command":
      setLanguage((await settingsRepository.get()).appearance.language);
      await markOverlay(sender, false);
      void recordChoice(request.query, "cmd:" + request.id, sender);
      return runCommand(request.id, sender, request.overlay);
    case "learned-clear":
      return clearLearned();
    case "newtab-opened":
      return handleNewTab(sender);
    case "dismiss-page":
      return dismissPalettePage(sender, request.toast);
    case "rename-tab":
      return editTabName(request.id ?? sender.id!, request.name);
    case "tab-name-edit":
      return editorTitle(request.id ?? sender.id!);
    case "restore-tab":
      return restoreClosedTab();
    case "open-bar":
      return openBar(sender, request.needsController);
    case "tab-url":
      return sender.url ?? null;
    case "switcher-tabs":
      return switcherTabs(sender);
    case "switch-previous":
      return switchPrevious(sender);
    case "switcher-thumbnails":
      return switcherThumbnails(sender, request.tabIds);
    case "switch-tab":
      return switchTab(request.tabId);
    case "ctrl-state":
      return setCtrlState(sender, request.held);
    case "switcher-state":
      return setSwitcherState(sender, request.open);
    default:
      return null; // log requests are answered above
  }
}
