import { analyzeFile } from "./analyze";

declare var self: Worker;

self.onmessage = async (e: MessageEvent<{ id: number; file: string; meta: { title: string; artist: string } }>) => {
  const { id, file, meta } = e.data;
  try {
    postMessage({ id, data: await analyzeFile(file, meta) });
  } catch (err) {
    postMessage({ id, error: (err as Error).message });
  }
};
