import { prepare } from "./analysis.js";

self.onmessage = ({ ports: [port] }) => {
  port.postMessage({ ready: true });
  let analysis;
  port.onmessage = ({ data }) => {
    try {
      if (data.request) analysis = prepare(data.request);
      port.postMessage({ id: data.id, result: data.request ? analysis.rows : analysis.format(data.output) });
    } catch {
      port.postMessage({ id: data.id, failed: true });
    }
  };
};
