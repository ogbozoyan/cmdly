/**
 * Options page. Every form control has data-path="section.key" pointing into Settings;
 * changes are saved immediately. Shortcuts are recorded by pressing keys.
 */
import { localizePage, setLanguage, t } from "../i18n/index.ts";
import { UUID_DESCRIPTIONS, isUuidVersion } from "../tools/uuid.ts";
import { DEFAULT_SETTINGS, fromImportFile, toExportFile, type Settings } from "../shared/settings.ts";
import { settingsRepository } from "../shared/settings-repository.ts";
import { bugReportUrl, describeEnvironment, featureRequestUrl } from "../shared/feedback.ts";
import { formatReport, logFileName } from "../shared/log.ts";
import { handleUndoClose } from "../ui/undo-close.ts";
import { LogView } from "./log-view.ts";
import { send } from "../shared/messages.ts";
import { IS_MAC } from "../shared/platform.ts";
import { formatShortcut, isValidShortcut, shortcutFromEvent } from "../shared/shortcuts.ts";
import { initLogging } from "../shared/log-runtime.ts";

type ShortcutName = keyof Settings["shortcuts"];

initLogging("options");

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

/** Translates the whole page; runs again when the language setting changes. */
let shownLanguage: string | null = null;
function applyLanguage(language: string): void {
  if (language === shownLanguage) return;
  shownLanguage = language;
  setLanguage(language);
  localizePage();
  document.title = t("optTitle");
  document.querySelectorAll<HTMLOptionElement>('[data-path="tools.uuidVersion"] option').forEach((option) => {
    if (isUuidVersion(option.value)) option.textContent = `${option.value} — ${t(UUID_DESCRIPTIONS[option.value])}`;
  });
  renderNativeShortcut();
  renderLogNotice();
  if (find.value) applyFilter(); // texts changed language
}

let settings: Settings;
let recording: { name: ShortcutName; button: HTMLButtonElement } | null = null;

// ---------- generic fields ----------

const fields = [...document.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-path]")];

function getPath(path: string, from: Settings = settings): unknown {
  return path.split(".").reduce<any>((obj, key) => obj[key], from);
}

function setPath(path: string, value: unknown): void {
  const keys = path.split(".");
  const last = keys.pop()!;
  keys.reduce<any>((obj, key) => obj[key], settings)[last] = value;
}

function readField(el: HTMLInputElement | HTMLSelectElement): unknown {
  if (el instanceof HTMLInputElement && el.type === "checkbox") return el.checked;
  if (el instanceof HTMLInputElement && (el.type === "number" || el.type === "range")) {
    const n = parseInt(el.value, 10);
    return Number.isNaN(n) ? null : Math.min(Math.max(n, +el.min), +el.max);
  }
  return el.value;
}

function fillForm(): void {
  applyLanguage(settings.appearance.language);
  for (const el of fields) {
    const value = getPath(el.dataset.path!);
    if (el instanceof HTMLInputElement && el.type === "checkbox") el.checked = value as boolean;
    else el.value = String(value);
  }
  for (const source of ["tabs", "bookmarks", "history"] as const) {
    $<HTMLInputElement>(`[data-path="limits.${source}"]`).disabled = !settings.sources[source];
  }
  // Rows that only matter while another switch is on (e.g. the suggestion engine).
  for (const row of document.querySelectorAll<HTMLElement>("[data-requires]")) {
    const on = getPath(row.dataset.requires!) === true;
    row.classList.toggle("off", !on);
    row.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-path]").forEach((el) => (el.disabled = !on));
  }
  $("[data-nav=diagnostics]").hidden = !settings.logs.panel;
  if (!settings.logs.panel && location.hash === "#diagnostics") location.hash = "#about";
  logView.setActive(notices.currentPanel === "diagnostics" && settings.logs.panel);
  $("#width-value").textContent = `${settings.appearance.width}px`;
  $("#radius-value").textContent = `${settings.appearance.radius}px`;
  fillShortcuts();
}

async function persist(message?: string): Promise<void> {
  await settingsRepository.save(settings);
  fillForm();
  flash(message ?? t("optSaved")); // after fillForm: a language change applies to the badge too
}

for (const el of fields) {
  el.addEventListener(el.type === "range" ? "input" : "change", () => {
    const value = readField(el);
    if (value === null) return;
    setPath(el.dataset.path!, value);
    // Turning learning off means "forget": nothing learned stays behind unused.
    if (el.dataset.path === "experimental.learned" && value === false) send({ type: "learned-clear" });
    persist();
  });
}

const logView = new LogView({
  view: $("#log-view"),
  status: $("#log-status"),
  level: $<HTMLSelectElement>("#log-level"),
  filter: $<HTMLInputElement>("#log-filter"),
  pause: $<HTMLButtonElement>("#log-pause"),
});

// ---------- navigation, search, section reset ----------

const panels = [...document.querySelectorAll<HTMLElement>(".panel")];
const navLinks = [...document.querySelectorAll<HTMLAnchorElement>("[data-nav]")];
const find = $<HTMLInputElement>("#find");

/** What the notices under a panel title say; filled in by renderNativeShortcut and renderLogNotice. */
const notices = { currentPanel: "", shortcutAssigned: null as boolean | null, errors: 0 };

/** "Make ⌘T instant" nags on every panel until done, then stays as a confirmation only under Shortcuts. */
function updateNotices(): void {
  const searching = document.body.classList.contains("searching");
  const { shortcutAssigned, errors, currentPanel } = notices;
  $("#native-shortcut").hidden = searching || shortcutAssigned === null || (shortcutAssigned && currentPanel !== "shortcuts");
  $("#log-notice").hidden = searching || !errors;
}

function showPanel(): void {
  const id = location.hash.slice(1);
  const current = panels.some((p) => p.id === id) ? id : panels[0].id;
  for (const panel of panels) panel.hidden = panel.id !== current;
  for (const link of navLinks) link.classList.toggle("active", link.dataset.nav === current);
  panels.find((p) => p.id === current)!.querySelector("h2")!.after($("#notices"));
  notices.currentPanel = current;
  logView.setActive(current === "diagnostics" && !!settings?.logs.panel);
  updateNotices();
}

/** Everything a row says, in the shown language, plus the values of its selects. */
function rowText(row: HTMLElement): string {
  return row.textContent!.toLowerCase();
}

function applyFilter(): void {
  const query = find.value.trim().toLowerCase();
  document.body.classList.toggle("searching", !!query);
  if (!query) {
    document.querySelectorAll<HTMLElement>(".row, .card, h3, .note, .panel-foot").forEach((el) => (el.hidden = false));
    showPanel();
    $("#no-matches").hidden = true;
    return;
  }
  updateNotices();
  let found = 0;
  for (const panel of panels) {
    let inPanel = 0;
    for (const card of panel.querySelectorAll<HTMLElement>(".card")) {
      const rows = [...card.querySelectorAll<HTMLElement>(".row")];
      const hits = rows.filter((row) => rowText(row).includes(query));
      rows.forEach((row) => (row.hidden = !hits.includes(row)));
      card.hidden = !hits.length;
      const heading = card.previousElementSibling;
      if (heading?.tagName === "H3") (heading as HTMLElement).hidden = !hits.length;
      inPanel += hits.length;
    }
    panel.querySelectorAll<HTMLElement>(".note, .panel-foot").forEach((el) => (el.hidden = true));
    panel.hidden = !inPanel;
    found += inPanel;
  }
  const empty = $("#no-matches");
  empty.hidden = found > 0;
  empty.textContent = t("optNoMatches", find.value.trim());
}

window.addEventListener("hashchange", () => !find.value && showPanel());
find.addEventListener("input", applyFilter);
document.addEventListener("keydown", (e) => {
  if (settings && !recording) handleUndoClose(e, settings.shortcuts.undoClose);
  const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement;
  if (e.key === "/" && !typing && !recording) {
    e.preventDefault();
    find.focus();
  } else if (e.key === "Escape" && e.target === find) {
    find.value = "";
    applyFilter();
    find.blur();
  }
});
showPanel();

/** Restores only what this panel shows: its fields and shortcuts. */
document.querySelectorAll<HTMLButtonElement>("[data-reset-section]").forEach((button) => {
  button.addEventListener("click", () => {
    if (!confirm(t("optResetSectionConfirm"))) return;
    const panel = button.closest(".panel")!;
    for (const el of panel.querySelectorAll<HTMLElement>("[data-path]")) {
      setPath(el.dataset.path!, getPath(el.dataset.path!, DEFAULT_SETTINGS));
    }
    for (const el of panel.querySelectorAll<HTMLElement>("[data-shortcut]")) {
      const name = el.dataset.shortcut as ShortcutName;
      settings.shortcuts[name] = DEFAULT_SETTINGS.shortcuts[name];
    }
    stopRecording();
    persist(t("optResetDone"));
  });
});

// ---------- shortcuts ----------

function fillShortcuts(): void {
  document.querySelectorAll<HTMLButtonElement>("[data-shortcut]").forEach((button) => {
    if (recording?.button === button) return;
    const value = settings.shortcuts[button.dataset.shortcut as ShortcutName];
    button.textContent = value ? formatShortcut(value) : t("optDisabled");
    button.classList.toggle("off", !value);
  });
}

function startRecording(name: ShortcutName, button: HTMLButtonElement): void {
  stopRecording();
  recording = { name, button };
  button.textContent = t("optPressKeys");
  button.classList.add("recording");
}

function stopRecording(): void {
  recording?.button.classList.remove("recording");
  recording = null;
  fillShortcuts();
}

document.addEventListener(
  "keydown",
  (e) => {
    if (!recording) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") return stopRecording();
    const shortcut = shortcutFromEvent(e);
    if (!shortcut) return; // only modifiers held so far
    if (!isValidShortcut(shortcut)) {
      recording.button.textContent = t("optAddModifier");
      return;
    }
    settings.shortcuts[recording.name] = shortcut;
    stopRecording();
    persist();
  },
  true
);

document.querySelectorAll<HTMLButtonElement>("[data-shortcut]").forEach((button) => {
  button.addEventListener("click", () => startRecording(button.dataset.shortcut as ShortcutName, button));
});

document.querySelectorAll<HTMLButtonElement>("[data-shortcut-reset]").forEach((button) => {
  button.addEventListener("click", () => {
    const name = button.dataset.shortcutReset as ShortcutName;
    settings.shortcuts[name] = DEFAULT_SETTINGS.shortcuts[name];
    stopRecording();
    persist();
  });
});

document.querySelectorAll<HTMLButtonElement>("[data-shortcut-clear]").forEach((button) => {
  button.addEventListener("click", () => {
    settings.shortcuts[button.dataset.shortcutClear as ShortcutName] = "";
    stopRecording();
    persist();
  });
});

$("#chrome-shortcuts").addEventListener("click", () => chrome.tabs.create({ url: "chrome://extensions/shortcuts" }));

/**
 * ⌘T without a flash needs a one-time step only the user can do: assign ⌘T to Cmdly's
 * "open-bar" command in Chrome (Chrome refuses it as a manifest default). Show where we are.
 */
async function renderNativeShortcut(): Promise<void> {
  const commands = await chrome.commands.getAll();
  const assigned = commands.find((c) => c.name === "open-bar")?.shortcut ?? "";
  const key = IS_MAC ? "⌘T" : "Ctrl+T";
  $("#native-shortcut").classList.toggle("ok", !!assigned);
  notices.shortcutAssigned = !!assigned;
  updateNotices();
  $("#chrome-shortcuts").textContent = t(assigned ? "optBannerChange" : "optBannerOpen");
  $("#native-shortcut .banner-title").textContent = assigned ? t("optBannerOkTitle", assigned) : t("optBannerSetupTitle", key);
  $("#native-shortcut .banner-text").textContent = assigned ? t("optBannerOkText") : t("optBannerSetupText", key);

  // The tab switcher exists only as a Chrome command (Ctrl+Tab is reserved), so its key lives there too.
  const switcher = commands.find((c) => c.name === "tab-switcher")?.shortcut ?? "";
  const button = $("#switcher-shortcut");
  button.textContent = switcher || t("optSwitcherNotSet");
  button.classList.toggle("off", !switcher);
  $("#switcher-hint").textContent = t("optSwitcherHint", switcher || (IS_MAC ? "⌃Q" : "Alt+Q"));
}

$("#switcher-shortcut").addEventListener("click", () => chrome.tabs.create({ url: "chrome://extensions/shortcuts" }));

// Re-check when the user comes back from chrome://extensions/shortcuts.
window.addEventListener("focus", renderNativeShortcut);
renderNativeShortcut();

/** Warnings and errors in the log get a notice on every panel, so the report is one click away (info/debug are routine). */
async function renderLogNotice(): Promise<void> {
  const entries = (await send({ type: "log-get" })) ?? [];
  notices.errors = entries.filter((e) => e.level === "warn" || e.level === "error").length;
  $("#log-notice .banner-title").textContent = t("optLogNoticeTitle", notices.errors);
  updateNotices();
}

window.addEventListener("focus", renderLogNotice);
renderLogNotice();

// ---------- export / import / reset ----------

$("#export").addEventListener("click", () => {
  const json = JSON.stringify(toExportFile(settings), null, 2);
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  link.download = `cmdly-settings-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  URL.revokeObjectURL(link.href);
});

$("#import").addEventListener("click", () => $<HTMLInputElement>("#import-file").click());

$<HTMLInputElement>("#import-file").addEventListener("change", async (e) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = ""; // allow importing the same file again
  if (!file) return;
  try {
    settings = fromImportFile(JSON.parse(await file.text()));
    await persist(t("optImported"));
  } catch (error) {
    alert(t("optImportFailed", error instanceof SyntaxError ? t("optInvalidJson") : (error as Error).message));
  }
});

$("#reset").addEventListener("click", async () => {
  if (!confirm(t("optResetConfirm"))) return;
  await settingsRepository.reset();
  settings = await settingsRepository.get();
  fillForm();
  flash(t("optResetDone"));
});

// ---------- feedback & credits ----------

const environment = {
  version: chrome.runtime.getManifest().version,
  userAgent: navigator.userAgent,
  platform: navigator.platform,
};
$<HTMLAnchorElement>("#report-bug").href = bugReportUrl(environment);
$<HTMLAnchorElement>("#request-feature").href = featureRequestUrl(environment);
$("#version").textContent = environment.version;

async function copyLog(): Promise<void> {
  const entries = (await send({ type: "log-get" })) ?? [];
  if (!entries.length) return flash(t("optDiagEmpty"));
  await navigator.clipboard.writeText(formatReport(describeEnvironment(environment), entries));
  flash(t("optDiagCopied"));
}

$("#clear-learned").addEventListener("click", async () => {
  await send({ type: "learned-clear" });
  flash(t("toastLearnedCleared"));
});

/** A file survives what the clipboard doesn't: long logs, and attaching to an issue later. */
async function saveLog(): Promise<void> {
  const entries = (await send({ type: "log-get" })) ?? [];
  if (!entries.length) return flash(t("optDiagEmpty"));
  const blob = new Blob([formatReport(describeEnvironment(environment), entries)], { type: "text/plain" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = logFileName(Date.now());
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
  flash(t("optDiagSaved"));
}

$("#copy-log").addEventListener("click", copyLog);
$("#log-copy").addEventListener("click", copyLog);
$("#log-save").addEventListener("click", saveLog);
$("#log-clear").addEventListener("click", () => send({ type: "log-clear" }));
$("#save-log").addEventListener("click", saveLog);
$("#log-notice-copy").addEventListener("click", copyLog);
$("#log-notice-clear").addEventListener("click", async () => {
  await send({ type: "log-clear" });
  renderLogNotice();
});

// ---------- misc ----------

let flashTimer: ReturnType<typeof setTimeout> | undefined;
function flash(message: string): void {
  const badge = $("#saved");
  badge.textContent = message;
  badge.hidden = false;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => (badge.hidden = true), 1400);
}

// Settings changed on another device or in another options tab.
settingsRepository.onChange((s) => {
  settings = s;
  fillForm();
});

settingsRepository.get().then((s) => {
  settings = s;
  fillForm();
});
