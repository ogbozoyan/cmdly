import { showNameEditor } from "../ui/rename-editor.ts";
import { showUi, removeUi } from "../ui/mount.ts";

if (!document.querySelector("#cmdly-rename")) {
  const previous = document.activeElement;
  const host = document.createElement("div");
  host.id = "cmdly-rename";
  const shadow = host.attachShadow({ mode: "closed" });
  showUi(host);
  void showNameEditor(shadow, () => {
    removeUi(host);
    if (previous instanceof HTMLElement) previous.focus();
  });
}
