import type { LogEntry } from "./log.ts";
import type { CommandResult, Draft, ResultItem } from "./model.ts";
import type { SwitcherTab } from "./switcher.ts";

/**
 * Message contract between UI / content scripts and the background service worker.
 * Think of it as the REST API of the background: `type` is the endpoint,
 * the rest of the object is the request body. Handled in src/background/router.ts.
 */
export type Request =
  | { type: "search"; query: string; overlay: boolean }
  | { type: "suggest"; query: string }
  | { type: "draft-save"; draft: Draft | null }
  | { type: "draft-get" }
  | { type: "overlay-state"; open: boolean }
  | { type: "open"; item?: ResultItem; text: string; inBackground: boolean; overlay: boolean }
  | { type: "command"; id: string; overlay: boolean; query: string }
  | { type: "newtab-opened" }
  | { type: "dismiss-page"; toast?: string }
  | { type: "tab-name"; entry: string }
  | { type: "tab-name-edit"; id?: number }
  | { type: "rename-tab"; id?: number; name: string }
  | { type: "restore-tab" }
  | { type: "open-bar"; needsController?: boolean }
  | { type: "tab-url" }
  | { type: "switcher-tabs" }
  | { type: "switch-previous" }
  | { type: "switcher-thumbnails"; tabIds: number[] }
  | { type: "switch-tab"; tabId: number }
  | { type: "ctrl-state"; held: boolean }
  | { type: "switcher-state"; open: boolean }
  | { type: "log"; entry: LogEntry }
  | { type: "log-get" }
  | { type: "log-clear" }
  | { type: "learned-clear" };

/** Response type for each request type. */
export interface ResponseMap {
  search: ResultItem[];
  suggest: ResultItem[];
  "draft-save": void;
  "draft-get": Draft | null;
  "overlay-state": void;
  open: void;
  command: CommandResult;
  "newtab-opened": void;
  "dismiss-page": boolean;
  "tab-name": string;
  "tab-name-edit": { title: string; sessionOnly: boolean };
  "rename-tab": boolean;
  "restore-tab": void;
  "open-bar": void;
  "tab-url": string | null;
  "switcher-tabs": SwitcherTab[];
  "switch-previous": void;
  "switcher-thumbnails": Record<number, string>;
  "switch-tab": void;
  "ctrl-state": void;
  "switcher-state": void;
  log: void;
  "log-get": LogEntry[];
  "log-clear": void;
  "learned-clear": void;
}

/** Typed wrapper around chrome.runtime.sendMessage. Resolves to null if the background failed. */
export async function send<R extends Request>(request: R): Promise<ResponseMap[R["type"]] | null> {
  try {
    if (!chrome.runtime?.id) return null;
    return await chrome.runtime.sendMessage(request);
  } catch {
    return null;
  }
}
