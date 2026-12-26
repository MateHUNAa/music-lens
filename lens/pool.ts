import os from "node:os";
import type { TrackAnalysis } from "./types";

type Job = {
  id: number;
  file: string;
  meta: { title: string; artist: string };
  resolve: (d: TrackAnalysis) => void;
  reject: (e: Error) => void;
};

const SIZE = Number(process.env.LENS_ANALYZERS ?? Math.max(1, Math.min(6, Math.floor(os.cpus().length / 2))));

const queue: Job[] = [];
const running = new Map<number, Job>();
const idle: Worker[] = [];
let nextId = 0;

function pump() {
  while (idle.length && queue.length) {
    const job = queue.shift()!;
    running.set(job.id, job);
    idle.pop()!.postMessage({ id: job.id, file: job.file, meta: job.meta });
  }
}

// The compiled app finds its worker by plain name; run from source, the path is relative to this file.
const WORKER = process.env.LENS_DESKTOP ? "./analyze-worker.ts" : new URL("./analyze-worker.ts", import.meta.url);

for (let i = 0; i < SIZE; i++) {
  const w = new Worker(WORKER);
  w.onmessage = (e: MessageEvent<{ id: number; data?: TrackAnalysis; error?: string }>) => {
    const job = running.get(e.data.id);
    running.delete(e.data.id);
    idle.push(w);
    if (job) e.data.error ? job.reject(new Error(e.data.error)) : job.resolve(e.data.data!);
    pump();
  };
  idle.push(w);
}

export const ANALYZER_COUNT = SIZE;

export function analyzeInPool(file: string, meta: { title: string; artist: string }): Promise<TrackAnalysis> {
  return new Promise((resolve, reject) => {
    queue.push({ id: nextId++, file, meta, resolve, reject });
    pump();
  });
}
