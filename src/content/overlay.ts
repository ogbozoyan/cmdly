/**
 * Injected into a web page on demand (bar-service.showOverlay).
 * Draws the command bar inside a shadow root, so page styles can't break it and it can't break the page.
 * Running it again while the bar is open closes it (toggle).
 */
import { send } from "../shared/messages.ts";
import { CommandBar } from "../ui/command-bar.ts";
import { removeUi, showUi } from "../ui/mount.ts";
import { kv, log } from "../shared/log.ts";
import { initLogging } from "../shared/log-runtime.ts";
import css from "../../static/ui.css";

const HOST_ID = "cmdly-overlay";

type HostElement = HTMLElement & { cmdlyClose?: (reason: string) => void };
type OverlayWindow = Window & { __cmdlyToggleOverlay?: () => void };

function toggleOverlay(): void {
  const existing = document.getElementById(HOST_ID) as HostElement | null;
  if (existing) {
    log.debug("overlay", "injected again: toggle off");
    existing.cmdlyClose?.("toggle");
    return;
  }

  const previousFocus = document.activeElement as HTMLElement | null;
  const host: HostElement = document.createElement("div");
  host.id = HOST_ID;
  host.style.cssText = "all: initial; position: fixed; inset: 0; z-index: 2147483647;";

  // Inlined, not a <link> to the extension: the page would request it, and pages with a service worker fail that request.
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = css;
  shadow.append(style);

  // Keystrokes in the bar must not reach the page's own shortcuts (YouTube "k", GitHub "/"…).
  for (const type of ["keydown", "keyup", "keypress", "input"]) {
    host.addEventListener(type, (e) => e.stopPropagation());
  }

  let closed = false;
  let bar: CommandBar | undefined;
  const close = (restoreFocus = true, reason = "bar") => {
    if (closed) return;
    closed = true;
    bar?.dispose();
    log.debug("overlay", `closed ${kv({ reason, pageFullscreen: !!document.fullscreenElement, hidden: document.hidden })}`);
    removeUi(host);
    clearInterval(focusTimer);
    window.removeEventListener("blur", onBlur);
    document.removeEventListener("visibilitychange", onVisibility);
    clearTimeout(hiddenTimer);
    send({ type: "overlay-state", open: false });
    // Not when the user went to the address bar: that would pull the focus back from it.
    if (restoreFocus) previousFocus?.focus?.();
  };
  host.cmdlyClose = (reason) => close(true, reason);

  // Clicking the address bar or other browser UI leaves the page without any click on it. Only
  // counts once the page had focus: the bar may be opened while the address bar still holds it.
  let hadFocus = document.hasFocus();
  const checkFocus = () => {
    if (!chrome.runtime?.id) return close(false, "context-invalidated");
    if (document.hasFocus()) hadFocus = true;
    else if (hadFocus && !document.hidden) close(false, "focus-left-page");
  };
  const onBlur = () => setTimeout(checkFocus, 50);
  // Switching to another tab ends the bar's session: coming back must not show a stale bar. Only once
  // the page was visible — the ⌘T fallback injects the bar while the previous tab is still hidden.
  let seenVisible = !document.hidden;
  // A reload or navigation hides the page too, and the bar must come back after a reload (see
  // bar-state-service.ts): wait a moment — a page that is going away never gets to the timer.
  let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  const onVisibility = () => {
    clearTimeout(hiddenTimer);
    if (!document.hidden) seenVisible = true;
    else if (seenVisible) hiddenTimer = setTimeout(() => document.hidden && close(false, "page-hidden"), 150);
  };
  document.addEventListener("visibilitychange", onVisibility);
  const focusTimer = setInterval(checkFocus, 150);
  window.addEventListener("blur", onBlur);

  showUi(host);
  bar = new CommandBar(shadow, { overlay: true, close: () => close() });
  log.debug("overlay", `opened ${kv({
    pageFullscreen: !!document.fullscreenElement,
    // Window fullscreen can't be read from a page; a viewport as tall as the screen is a hint.
    screenHigh: window.innerHeight >= screen.height,
    visible: !document.hidden,
    focused: document.hasFocus(),
  })}`);
  send({ type: "overlay-state", open: true });
}

const overlayWindow = window as OverlayWindow;
if (!overlayWindow.__cmdlyToggleOverlay) {
  initLogging("overlay");
  overlayWindow.__cmdlyToggleOverlay = toggleOverlay;
  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message.type === "overlay-toggle") toggleOverlay();
    else if (message.type !== "overlay-ready") return;
    reply(true);
  });
}
overlayWindow.__cmdlyToggleOverlay();
