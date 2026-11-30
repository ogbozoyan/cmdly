function connect(event: MessageEvent): void {
  if (event.source !== parent || !event.ports[0]) return;
  window.removeEventListener("message", connect);
  const worker = new Worker("analysis-worker.js", { type: "module" });
  worker.postMessage(null, [event.ports[0]]);
}

window.addEventListener("message", connect);
