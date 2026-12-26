import fs from "node:fs";
import path from "node:path";
import type { TrackAnalysis } from "./types";

// The packaged app can't write inside itself, so it is told where to keep the music.
export const LENS_DIR = process.env.LENS_DATA_DIR
  ? path.join(process.env.LENS_DATA_DIR, "library")
  : path.join(import.meta.dir, "..", "downloads", "lens");
fs.mkdirSync(LENS_DIR, { recursive: true });

const CACHE_FILE = path.join(LENS_DIR, ".analysis-cache.json");
const ANALYSIS_VERSION = 2;

type Entry = { v: number; key: string; data: TrackAnalysis };
let cache: Record<string, Entry> = {};
try {
  cache = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
} catch {}

function keyOf(file: string): string {
  const st = fs.statSync(file);
  return `${st.mtimeMs}:${st.size}`;
}

export function getCached(file: string): TrackAnalysis | null {
  const abs = path.resolve(file);
  const e = cache[abs];
  return e && e.v === ANALYSIS_VERSION && e.key === keyOf(abs) ? e.data : null;
}

export function putCached(file: string, data: TrackAnalysis): void {
  const abs = path.resolve(file);
  cache[abs] = { v: ANALYSIS_VERSION, key: keyOf(abs), data };
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
}
