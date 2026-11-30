/** Standalone command bar page — used where scripts can't be injected (chrome:// pages). */
import { send } from "../shared/messages.ts";
import { CommandBar } from "../ui/command-bar.ts";
import { initLogging } from "../shared/log-runtime.ts";

initLogging("palette");

const dialog = document.querySelector("dialog")!;
dialog.addEventListener("cancel", event => event.preventDefault());
dialog.showModal();
const bar = new CommandBar(dialog, {
  overlay: false,
  close: () => send({ type: "dismiss-page" }),
});

window.addEventListener("focus", () => bar.input.focus());
