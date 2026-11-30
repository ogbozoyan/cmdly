import type { AnalysisRequest, prepare } from "../features/analysis.ts";
import type { Registry } from "../features/registry.ts";
import type { ResultItem } from "../shared/model.ts";
import { log } from "../shared/log.ts";

type AnalysisModule = typeof import("../features/analysis.ts");
type Output = NonNullable<ResultItem["dataOutput"]>;

let library: Promise<AnalysisModule> | undefined;
export function loadAnalysis(): Promise<AnalysisModule> {
  library ??= import(chrome.runtime.getURL("analysis.js")).catch((error) => {
    library = undefined;
    throw error;
  });
  return library;
}

const LARGE_INPUT = 8192;

export class InputAnalysis {
  private local?: ReturnType<typeof prepare>;
  private frame?: HTMLIFrameElement;
  private port?: MessagePort;
  private readyTimer?: ReturnType<typeof setTimeout>;
  private sequence = 0;
  private formats = new Map<Output, Promise<string>>();
  private replies = new Map<number, (value: ResultItem[] | string | null) => void>();
  private cancelled = false;

  async rows(request: AnalysisRequest, library: AnalysisModule, container: Node, registry: Registry): Promise<ResultItem[]> {
    if (request.text.length >= LARGE_INPUT) {
      const rows = await this.startWorker(request, container);
      if (Array.isArray(rows) || this.cancelled) return rows ?? [];
      this.stopWorker();
      log.warn("bar", "analysis worker unavailable");
    }
    this.local = library.prepare(request, registry);
    return this.local.rows;
  }

  format(output: Output): string | Promise<string> {
    if (this.local) return this.local.format(output);
    const pending = this.formats.get(output);
    if (pending) return pending;
    const formatted = this.request({ output }).then((result) => {
      if (typeof result !== "string") throw new Error("Formatting unavailable");
      return result;
    });
    this.formats.set(output, formatted);
    return formatted;
  }

  dispose(): void {
    this.cancelled = true;
    this.stopWorker();
    this.local = undefined;
    this.formats.clear();
  }

  private stopWorker(): void {
    clearTimeout(this.readyTimer);
    this.frame?.remove();
    this.port?.close();
    this.port = undefined;
    for (const resolve of this.replies.values()) resolve(null);
    this.replies.clear();
  }

  private async startWorker(request: AnalysisRequest, container: Node): Promise<ResultItem[] | null> {
    const channel = new MessageChannel();
    const frame = document.createElement("iframe");
    this.frame = frame;
    this.port = channel.port1;
    frame.hidden = true;
    frame.style.display = "none";
    frame.src = chrome.runtime.getURL("analysis-frame.html");
    const origin = new URL(frame.src).origin;
    channel.port1.onmessage = ({ data }) => {
      if (data.ready) {
        clearTimeout(this.readyTimer);
        return;
      }
      this.replies.get(data.id)?.(data.failed ? null : data.result);
      this.replies.delete(data.id);
    };
    frame.addEventListener("error", () => this.stopWorker(), { once: true });
    frame.addEventListener("load", () => frame.contentWindow?.postMessage(null, origin, [channel.port2]), { once: true });
    this.readyTimer = setTimeout(() => this.stopWorker(), 2000);
    container.appendChild(frame);
    const result = await this.request({ request });
    return Array.isArray(result) ? result : null;
  }

  private request(message: { request: AnalysisRequest } | { output: Output }): Promise<ResultItem[] | string | null> {
    if (!this.port) return Promise.resolve(null);
    const id = ++this.sequence;
    const port = this.port;
    return new Promise((resolve) => {
      this.replies.set(id, resolve);
      port.postMessage({ ...message, id });
    });
  }
}
