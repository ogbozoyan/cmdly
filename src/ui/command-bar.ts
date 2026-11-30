import { setLanguage, t } from "../i18n/index.ts";
import type { Draft, ResultItem } from "../shared/model.ts";
import { send } from "../shared/messages.ts";
import { DEFAULT_SETTINGS, type Settings } from "../shared/settings.ts";
import { settingsRepository } from "../shared/settings-repository.ts";
import { navigationUrl } from "../shared/url.ts";
import { withSuggestions } from "../shared/suggestions.ts";
import { reduce, type BarEvent, type Step } from "../features/bar-state.ts";
import type { Registry } from "../features/registry.ts";
import { COMMON, type BarState, type Feature, type FeatureContext, type RowInfo } from "../features/types.ts";
import { PALETTE_VARS, type Palette } from "../shared/palette.ts";
import { InputAnalysis, loadAnalysis } from "./analysis.ts";
import { copyText } from "./clipboard.ts";
import { escapeHtml, highlight } from "./highlight.ts";
import { ARROW_ICON, EXPAND_ICON, GLYPHS, SEARCH_ICON } from "./icons.ts";
import { withWebSearch } from "./results.ts";
import { showPageToast } from "./toast.ts";
import { kv, log } from "../shared/log.ts";

export interface CommandBarOptions {
  /** true = drawn over a web page (shadow DOM), false = standalone palette page. */
  overlay: boolean;
  /** Removes the bar (overlay) or closes the palette tab. */
  close: () => void;
}

const TOAST_MS = 1800;

/**
 * The command bar UI: input + result list + preview panel.
 * Results come from two places: localResults() (instant, computed right here)
 * and the background "search" request (tabs, bookmarks, history, commands).
 * Rows with a `preview` (JSON, YAML, JWT) can be expanded into a viewer with Tab.
 */
const KEY_NAMES: Record<string, string> = { Enter: "enter", Entrée: "enter", Tab: "tab", Esc: "esc" };

/** Draws the key names in a hint ("Enter copy · Tab collapse") as keycaps. The text is escaped first. */
function keyHints(text: string): string {
  return escapeHtml(text).replace(/\b(Enter|Entrée|Tab|Esc)\b/g, (key) => `<kbd data-key="${KEY_NAMES[key]}">${key}</kbd>`);
}

export class CommandBar {
  readonly input: HTMLInputElement;

  private readonly root: HTMLElement;
  private readonly panel: HTMLElement;
  private readonly list: HTMLUListElement;
  private readonly previewPanel: HTMLElement;
  private readonly chip: HTMLButtonElement;
  private readonly options: CommandBarOptions;

  private settings: Settings = DEFAULT_SETTINGS;
  private items: ResultItem[] = [];
  private active = 0;
  /** Drops responses of outdated searches when the user types fast. */
  private requestId = 0;
  private previewOpen = false;
  /** Common, or inside one feature ("html" / "md" / "swagger" + Tab): then everything typed or pasted belongs to it. */
  private state: BarState = COMMON;
  private registry?: Registry;
  private analysis?: InputAnalysis;
  private waiting = true;
  private deferredKey?: () => void;
  private disposed = false;
  private readonly initialized: Promise<void>;
  private morphTimer: ReturnType<typeof setTimeout> | undefined;
  private draftTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * The <input> is single-line and drops line breaks on paste, which breaks YAML.
   * We keep the original pasted text while the input still shows it.
   */
  private pasted: { raw: string; shown: string } | null = null;

  constructor(container: Node, options: CommandBarOptions) {
    this.options = options;
    const recent = send({ type: "search", query: "", overlay: options.overlay });
    this.root = document.createElement("div");
    this.root.className = options.overlay ? "wrap overlay" : "wrap";
    this.root.innerHTML = `
      <div class="bar">
        <div class="input-row">
          <span class="loupe">${SEARCH_ICON}</span>
          <button class="mode-chip" hidden></button>
          <input type="text" placeholder="${escapeHtml(t("barPlaceholder"))}" autocomplete="off" spellcheck="false">
        </div>
        <ul class="results"></ul>
        <div class="preview" hidden>
          <div class="preview-head">
            <span class="preview-lang"></span>
            <span class="preview-rule"></span>
            <span class="preview-hint">${keyHints(t("previewHint"))}</span>
          </div>
          <pre class="code"></pre>
          <div class="preview-notes"></div>
        </div>
      </div>`;
    container.appendChild(this.root);

    this.panel = this.root.querySelector(".bar")!;
    this.input = this.root.querySelector("input")!;
    this.list = this.root.querySelector(".results")!;
    this.previewPanel = this.root.querySelector(".preview")!;
    this.chip = this.root.querySelector(".mode-chip")!;

    this.bindEvents();
    this.applyAppearance();
    this.initialized = Promise.all([settingsRepository.get(), send({ type: "draft-get" })]).then(([settings, draft]) => {
      if (this.disposed) return;
      this.settings = settings;
      this.applyLanguage();
      this.applyAppearance();
      if (!this.requestId) {
        this.restoreDraft(draft);
        void this.render(false, recent);
      }
    });
    this.input.focus();
  }

  /** Texts drawn before settings loaded used Chrome's language; redo them in the chosen one. */
  private applyLanguage(): void {
    setLanguage(this.settings.appearance.language);
    this.input.placeholder = this.placeholder();
    this.updateHint();
  }

  // ---------- draft (survives close / reload until something is run) ----------

  /** Restored text is selected: typing replaces it, arrows/Enter continue where the user stopped. */
  private restoreDraft(draft: Draft | null): void {
    if (!draft || !this.settings.bar.restoreDraft || this.input.value) return; // the user already started typing
    this.input.value = draft.text;
    if (draft.pasted) this.pasted = { raw: draft.pasted, shown: draft.text };
    this.input.select();
  }

  private saveDraftSoon(): void {
    clearTimeout(this.draftTimer);
    this.draftTimer = setTimeout(() => this.saveDraft(), 150);
  }

  private saveDraft(): void {
    this.draftTimer = undefined;
    const text = this.input.value;
    const keep = text.trim() && this.settings.bar.restoreDraft;
    send({ type: "draft-save", draft: keep ? { text, pasted: this.pasted?.raw } : null });
  }

  private clearDraft(): void {
    clearTimeout(this.draftTimer);
    this.draftTimer = undefined;
    send({ type: "draft-save", draft: null });
  }

  // ---------- rendering ----------

  /** Text to analyze: the original paste (with line breaks) if the input still shows it. */
  private rawQuery(): string {
    return this.pasted && this.input.value === this.pasted.shown ? this.pasted.raw : this.input.value;
  }

  private featureContext(): FeatureContext {
    return { features: this.settings.features, tools: this.settings.tools };
  }

  /** The feature the bar is inside, if any. */
  private feature(): Feature | null {
    return this.state.kind === "feature" ? (this.registry?.get(this.state.id) ?? null) : null;
  }

  private async render(keepActive = false, recent?: Promise<ResultItem[] | null>): Promise<void> {
    const id = ++this.requestId;
    this.analysis?.dispose();
    this.analysis = undefined;
    if (!recent) this.deferredKey = undefined;
    this.waiting = true;
    const raw = this.rawQuery();
    const query = this.input.value.trim();
    const feature = this.state.kind === "feature" ? this.state.id : undefined;
    const url = feature ? null : navigationUrl(query);
    if (url) {
      this.draw([{ kind: "url", title: query, url, action: t("actionOpen") }], 0);
      return;
    }
    const previous = keepActive ? this.active : 0;
    this.items = [];
    this.active = 0;
    this.list.inert = true;
    await this.initialized;
    if (id !== this.requestId) return;

    const remote = feature ? null : (!query && recent) || send({ type: "search", query, overlay: this.options.overlay });
    let local: ResultItem[] = [];
    let analyzed = !raw;
    if (raw) {
      try {
        const library = await loadAnalysis();
        if (id !== this.requestId) return;
        const language = t("localeCode").replace("-", "_");
        library.setLanguage(language);
        this.registry ??= library.createRegistry(this.settings.features);
        const analysis = new InputAnalysis();
        this.analysis = analysis;
        local = await analysis.rows({ text: raw, context: this.featureContext(), language, feature }, library, this.root, this.registry);
        analyzed = true;
      } catch (error) {
        log.warn("bar", "local analysis unavailable", error);
      }
      if (id !== this.requestId) return;
    }
    if (feature) {
      this.previewOpen = !!local[0]?.preview;
      this.draw(local, 0);
      return;
    }
    if (local.length) this.draw(local, Math.min(previous, local.length - 1), "all");
    if (id !== this.requestId) return;
    const suggestions = analyzed && !local.length && query && this.settings.sources.suggestions ? this.suggest(query, id) : null;
    const results = (await remote) ?? [];
    if (id !== this.requestId) return;
    const items = withWebSearch([...local, ...results], query);
    if (local.length) {
      this.items = items;
      while (this.list.children.length > local.length) this.list.lastElementChild!.remove();
      this.list.append(...items.slice(local.length).map((item, index) => this.renderRow(item, local.length + index)));
    } else {
      this.draw(items, Math.min(previous, Math.max(items.length - 1, 0)), suggestions ? "suggestions" : undefined);
    }

    // Suggestions arrive later (network); tabs and history are already on screen.
    const rows = (await suggestions) ?? [];
    if (id !== this.requestId) return;
    if (!rows.length) {
      this.list.querySelectorAll("li[inert]").forEach(row => row.remove());
      return;
    }
    const selected = this.items[this.active];
    const merged = withSuggestions(this.items, rows, this.settings.suggest.position);
    this.draw(merged, this.active === 0 ? 0 : Math.max(merged.indexOf(selected), 0));
  }

  private draw(items: ResultItem[], active: number, keepTail?: "all" | "suggestions"): void {
    this.items = items;
    const rows = items.map((item, index) => this.renderRow(item, index));
    if (keepTail) {
      const remaining = Array.from(this.list.querySelectorAll<HTMLLIElement>("li")).slice(rows.length)
        .filter(row => keepTail === "all" || row.hasAttribute("data-suggestion"));
      for (const row of remaining) {
        row.inert = true;
        row.classList.remove("active");
      }
      this.list.replaceChildren(...rows, ...remaining);
    } else {
      this.list.replaceChildren(...rows);
    }
    this.list.inert = false;
    this.setActive(active);
    this.waiting = false;
    const pending = this.deferredKey;
    this.deferredKey = undefined;
    pending?.();
  }

  dispose(): void {
    this.disposed = true;
    ++this.requestId;
    this.analysis?.dispose();
    this.deferredKey = undefined;
    clearTimeout(this.morphTimer);
    if (this.draftTimer !== undefined) {
      clearTimeout(this.draftTimer);
      this.saveDraft();
    }
  }

  /** Short pause first: fast typing sends only the last query, not every letter. */
  private async suggest(query: string, id: number): Promise<ResultItem[] | null> {
    await new Promise((resolve) => setTimeout(resolve, 120));
    if (id !== this.requestId) return null;
    return send({ type: "suggest", query });
  }

  private renderRow(item: ResultItem, index: number): HTMLLIElement {
    const li = document.createElement("li");
    li.toggleAttribute("data-suggestion", !!item.suggestion);
    li.append(this.renderIcon(item), this.renderTitle(item));

    if (item.variant) {
      const chip = document.createElement("button");
      chip.className = "variant";
      chip.title = t("variantSwitch", item.variant.next);
      chip.textContent = `${item.variant.value} ⇥`;
      chip.addEventListener("click", (e) => {
        e.stopPropagation();
        this.setActive(index);
        this.cycleVariant();
      });
      li.append(chip);
    }

    if (item.preview) {
      const expand = document.createElement("button");
      expand.className = "expand";
      expand.title = t("expand");
      expand.innerHTML = EXPAND_ICON;
      expand.addEventListener("click", (e) => {
        e.stopPropagation();
        this.setActive(index);
        this.togglePreview();
      });
      li.append(expand);
    }

    if (item.action) {
      const action = document.createElement("span");
      action.className = "action";
      action.textContent = item.action;
      const arrow = document.createElement("span");
      arrow.className = "arrow";
      arrow.innerHTML = ARROW_ICON;
      action.append(arrow);
      li.append(action);
    }

    li.addEventListener("mousemove", () => this.active !== index && this.setActive(index));
    li.addEventListener("click", (e) => this.choose(item, e.metaKey));
    return li;
  }

  private renderIcon(item: ResultItem): HTMLElement {
    const icon = document.createElement("span");
    icon.className = "icon";
    if (item.kind === "search") {
      icon.innerHTML = SEARCH_ICON;
    } else if (item.glyph) {
      icon.classList.add("glyph");
      icon.innerHTML = GLYPHS[item.glyph];
    } else if (item.icon) {
      const img = document.createElement("img");
      img.src = item.icon;
      img.onerror = () => {
        log.warn("bar", "result icon did not load");
        img.remove();
      };
      icon.append(img);
    }
    return icon;
  }

  private renderTitle(item: ResultItem): HTMLElement {
    const title = document.createElement("span");
    title.className = "title";
    title.textContent = item.title;
    if (item.meta) {
      const meta = document.createElement("span");
      meta.className = "meta";
      meta.textContent = "— " + item.meta;
      title.append(meta);
    }
    return title;
  }

  private setActive(index: number): void {
    this.list.children[this.active]?.classList.remove("active");
    if (!this.items.length) {
      this.renderPreview();
      return;
    }
    this.active = (index + this.items.length) % this.items.length;
    this.list.children[this.active]?.classList.add("active");
    this.list.children[this.active]?.scrollIntoView({ block: "nearest" });
    this.renderPreview();
  }

  private placeholder(): string {
    const label = this.feature()?.presentation?.label();
    return label ? t("markupPlaceholder", label) : t("barPlaceholder");
  }

  /** Moves into a feature (empty input) or back to the common bar; leaving keeps the text. */
  private enter(next: BarState, keepText = false): void {
    const inside = next.kind === "feature";
    this.state = next;
    const feature = this.feature();
    this.previewOpen = false;
    // A typed trigger word starts an empty mode; a hint row carries the text it noticed into the mode.
    if (inside && !keepText) {
      this.input.value = "";
      this.pasted = null;
      this.clearDraft();
    }
    const label = feature?.presentation?.label();
    this.chip.hidden = !feature;
    this.chip.textContent = label ?? "";
    this.input.placeholder = this.placeholder();
    this.applyFeatureTheme(feature);
    this.updateHint();
    this.render();
  }

  private featurePalette(feature: Feature | null): Palette | null {
    const theme = feature?.presentation?.theme;
    if (!theme) return null;
    return this.root.classList.contains("light") ? theme.light : theme.dark;
  }

  /** Recolors the bar for the feature and replays the transition: colors fade, the chip springs out, the bar breathes once. */
  private applyFeatureTheme(feature: Feature | null): void {
    const palette = this.featurePalette(feature);
    for (const [key, name] of Object.entries(PALETTE_VARS) as [keyof Palette, string][]) {
      if (palette) this.root.style.setProperty(name, palette[key]);
      else this.root.style.removeProperty(name);
    }
    // The accent is a user setting: keep it when leaving a feature.
    if (!palette) this.root.style.setProperty("--accent", this.settings.appearance.accent);
    if (feature) this.root.dataset.mode = feature.id;
    else delete this.root.dataset.mode;

    this.root.classList.remove("morph");
    void this.root.offsetWidth; // restart the animations
    this.root.classList.add("morph");
    clearTimeout(this.morphTimer);
    this.morphTimer = setTimeout(() => this.root.classList.remove("morph"), 900);
  }

  // ---------- keys: the reducer decides, this runs the outcome ----------

  private rowInfo(): RowInfo | null {
    const row = this.items[this.active];
    return row ? { feature: row.feature, enters: !!row.enters, hasPreview: !!row.preview, hasVariant: !!row.variant } : null;
  }

  private dispatch(event: BarEvent): Step {
    const step = reduce(this.state, event, this.registry);
    const changed = step.state.kind !== this.state.kind || (step.state.kind === "feature" && this.state.kind === "feature" && step.state.id !== this.state.id);
    if (changed) this.enter(step.state, event.type === "tab" && !!event.row?.enters);
    for (const effect of step.effects) {
      if (effect.type === "toggle-preview") this.togglePreview();
      else if (effect.type === "cycle-variant") this.cycleVariant();
      else if (effect.type === "clear-input") {
        this.input.value = "";
        this.clearDraft();
        this.render();
      } else this.options.close();
    }
    return step;
  }

  /** Tab on a row with a variant (UUID version): switch, remember in settings, regenerate. */
  private async cycleVariant(): Promise<void> {
    const variant = this.items[this.active]?.variant;
    if (!variant) return;
    this.settings = { ...this.settings, tools: { ...this.settings.tools, [variant.setting]: variant.next } };
    await this.render(true);
    await settingsRepository.save(this.settings);
  }

  private pressHint(e: KeyboardEvent): void {
    if (this.previewPanel.hidden || e.shiftKey) return;
    const name = KEY_NAMES[e.key === "Escape" ? "Esc" : e.key];
    if (!name || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const cap = this.previewPanel.querySelector<HTMLElement>(`kbd[data-key="${name}"]`);
    if (cap) {
      cap.classList.add("hit");
      cap.addEventListener("animationend", () => cap.classList.remove("hit"), { once: true });
    }
  }

  private whenReady(action: () => void): void {
    if (this.waiting) this.deferredKey = action;
    else action();
  }

  private caretAtEnd(): boolean {
    const { selectionStart, selectionEnd, value } = this.input;
    return selectionStart === value.length && selectionEnd === value.length;
  }

  /** Tab / → on a search suggestion copies it into the input so it can be extended. */
  private completeSuggestion(): boolean {
    const row = this.items[this.active];
    if (!row?.suggestion || row.title === this.input.value) return false;
    this.input.value = row.title;
    this.pasted = null;
    this.input.setSelectionRange(row.title.length, row.title.length);
    this.saveDraftSoon();
    this.render();
    return true;
  }

  private updateHint(): void {
    this.root.querySelector(".preview-hint")!.innerHTML = keyHints(t(this.feature()?.presentation?.hint ?? "previewHint"));
  }

  private togglePreview(): void {
    this.previewOpen = !this.previewOpen;
    this.renderPreview();
  }

  /** Shows the active row's preview while the panel is open; hides it for rows without one. */
  private renderPreview(): void {
    const row = this.items[this.active];
    const preview = row?.preview;
    const visible = this.previewOpen && !!preview;
    this.previewPanel.hidden = !visible;
    this.root.classList.toggle("previewing", visible);
    this.list.querySelectorAll(".expand").forEach((b) => b.classList.toggle("open", this.previewOpen));
    if (!visible || !preview) return;
    if (row.dataOutput) {
      this.previewPanel.querySelector("pre")!.textContent = "";
      void this.materialize(row).then((ok) => {
        if (ok && this.items[this.active] === row && this.previewOpen) this.renderPreview();
      });
      return;
    }

    this.previewPanel.querySelector(".preview-lang")!.textContent = preview.label ?? preview.language.toUpperCase();
    const code = this.previewPanel.querySelector("pre")!;
    code.hidden = preview.language === "html";
    const frame = this.previewPanel.querySelector("iframe");
    if (preview.language === "html") {
      const shown = this.previewFrame();
      shown.hidden = false;
      // sandbox="" = no scripts, forms, popups or same-origin; the document's own CSP blocks the network.
      if (shown.srcdoc !== preview.content) shown.srcdoc = preview.content;
    } else {
      if (frame) frame.hidden = true;
      code.innerHTML = highlight(preview.content, preview.language);
      code.scrollTop = 0;
    }
    const notes = this.previewPanel.querySelector(".preview-notes")!;
    notes.replaceChildren(
      ...(preview.notes ?? []).map((text) => {
        const note = document.createElement("div");
        note.textContent = text;
        return note;
      })
    );
  }

  /** Made on the first HTML preview, not with the bar: an empty sandboxed frame on every open is needless work. */
  private previewFrame(): HTMLIFrameElement {
    let frame = this.previewPanel.querySelector("iframe");
    if (!frame) {
      frame = document.createElement("iframe");
      frame.className = "frame";
      frame.setAttribute("sandbox", "");
      frame.referrerPolicy = "no-referrer";
      this.previewPanel.querySelector(".preview-notes")!.before(frame);
    }
    return frame;
  }

  private applyAppearance(): void {
    const a = this.settings.appearance;
    const dark = a.theme === "dark" || (a.theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
    this.root.classList.toggle("light", !dark);
    this.root.classList.toggle("top", a.position === "top");
    this.root.style.setProperty("--accent", a.accent);
    this.root.style.setProperty("--width", `${a.width}px`);
    this.root.style.setProperty("--radius", `${a.radius}px`);
  }

  /** The toast is not part of the bar: the overlay closes at once (⌘T works right away), the toast stays. */
  private async showToast(text: string, previousTabText = text): Promise<void> {
    if (this.options.overlay) {
      showPageToast(text, TOAST_MS);
      this.options.close();
    } else if (!(await send({ type: "dismiss-page", toast: previousTabText }))) {
      showPageToast(text, TOAST_MS);
    }
  }

  // ---------- actions ----------

  private async materialize(item: ResultItem): Promise<boolean> {
    if (!item.dataOutput || !this.analysis) return false;
    const id = this.requestId;
    try {
      const formatted = await this.analysis.format(item.dataOutput);
      if (id !== this.requestId) return false;
      item.copy = formatted;
      if (item.preview) item.preview.content = formatted;
      delete item.dataOutput;
      return true;
    } catch (error) {
      if (id === this.requestId) log.warn("bar", "formatting unavailable", error);
      return false;
    }
  }

  private async choose(item: ResultItem | undefined, inBackground: boolean): Promise<void> {
    const text = this.input.value.trim();
    if (!item && !text) return;
    log.debug("bar", `choose ${kv({ kind: item?.kind ?? "typed", row: item ? this.items.indexOf(item) : -1, feature: item?.feature, background: inBackground, overlay: this.options.overlay })}`);

    if (item?.enters) return this.enter({ kind: "feature", id: item.enters }, true);

    if (item?.dataOutput && !(await this.materialize(item))) return;
    this.clearDraft(); // the work is done — next time the bar opens empty
    if (item?.kind === "command") return this.runCommand(item);

    if (item?.copy != null) {
      await copyText(item.copy, this.root);
      const preview = item.copy.length > 40 ? item.copy.slice(0, 40) + "…" : item.copy;
      return this.showToast(t("copied", preview.replace(/\s+/g, " ")), t("clipboardCopied"));
    }

    const hidePalette = !this.options.overlay && !inBackground;
    if (this.options.overlay) this.options.close();
    if (hidePalette) this.panel.hidden = true;
    try {
      await send({ type: "open", item, text, inBackground, overlay: this.options.overlay });
    } finally {
      if (hidePalette) {
        this.panel.hidden = false;
        this.input.focus();
      }
    }
  }

  private async runCommand(item: ResultItem): Promise<void> {
    const result = (await send({ type: "command", id: item.commandId!, overlay: this.options.overlay, query: this.input.value })) ?? {};
    if (result.copy) await copyText(result.copy, this.root);
    if (result.toast) this.showToast(result.toast);
    else if (this.options.overlay || result.closePalette) this.options.close();
  }

  // ---------- events ----------

  private bindEvents(): void {
    this.chip.addEventListener("click", () => {
      this.enter(COMMON);
      this.input.focus();
    });

    this.input.addEventListener("input", () => {
      if (this.pasted && this.input.value !== this.pasted.shown) this.pasted = null;
      this.saveDraftSoon();
      this.render();
    });

    this.input.addEventListener("paste", (e) => {
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (!text.includes("\n")) return; // single line — let the input handle it normally
      e.preventDefault();
      const shown = text.replace(/\s*\n\s*/g, " ").trim();
      this.pasted = { raw: text, shown };
      this.input.value = shown;
      this.input.setSelectionRange(shown.length, shown.length);
      this.saveDraftSoon();
      this.render();
    });

    const escape = () => this.dispatch({ type: "escape", input: this.input.value, row: this.rowInfo(), previewOpen: this.previewOpen });
    let escapePressed = false;
    this.input.addEventListener("blur", () => { escapePressed = false; });
    this.input.addEventListener("keyup", (e) => {
      if (e.key !== "Escape" || !escapePressed) return;
      escapePressed = false;
      e.preventDefault();
      escape();
    });
    this.input.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      const key = e.key;
      this.pressHint(e);
      if (key === "ArrowDown" || (e.ctrlKey && key === "n")) {
        e.preventDefault();
        this.setActive(this.active + 1);
      } else if (key === "ArrowUp" || (e.ctrlKey && key === "p")) {
        e.preventDefault();
        this.setActive(this.active - 1);
      } else if (key === "Enter") {
        e.preventDefault();
        this.whenReady(() => this.choose(this.items[this.active], e.metaKey));
      } else if (key === "Backspace") {
        const step = this.dispatch({ type: "backspace", input: this.input.value });
        if (step.handled) e.preventDefault();
      } else if ((key === "Tab" && !e.shiftKey && this.completeSuggestion()) || (key === "ArrowRight" && this.caretAtEnd() && this.completeSuggestion())) {
        e.preventDefault();
      } else if (key === "Tab" && !e.shiftKey) {
        e.preventDefault();
        this.whenReady(() => this.dispatch({ type: "tab", input: this.input.value, row: this.rowInfo() }));
      } else if (key === "Escape") {
        e.preventDefault();
        if (!e.repeat) escapePressed = true;
      }
    });

    // Click outside the panel closes the overlay.
    this.root.addEventListener("mousedown", (e) => {
      if (this.options.overlay && !this.panel.contains(e.target as Node)) {
        e.preventDefault();
        this.options.close();
      }
    });
  }
}
