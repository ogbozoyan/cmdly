import { send } from "../shared/messages.ts";
import { matchesShortcut } from "../shared/shortcuts.ts";

export function handleUndoClose(event: KeyboardEvent, shortcut: string): void {
  if (event.repeat || event.isComposing || !matchesShortcut(event, shortcut) || isTextFieldFocused()) return;
  setTimeout(() => {
    if (!event.defaultPrevented) void send({ type: "restore-tab" });
  }, 0);
}

function isTextFieldFocused(): boolean {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  if (!el) return false;
  if ((el as HTMLElement).isContentEditable) return true;
  if (el.tagName === "TEXTAREA" || el.tagName === "SELECT") return true;
  if (el.tagName === "INPUT") {
    const nonText = ["button", "checkbox", "radio", "submit", "reset", "image", "file", "range", "color"];
    return !nonText.includes((el as HTMLInputElement).type);
  }
  return false;
}
