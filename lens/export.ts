import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FFMPEG } from "./bin";
import { LENS_DIR } from "./cache";
import { downloadSourceAudio, sourceUrl } from "./sources";
import type { SaveResult } from "./types";

export type ExportFormat = "original" | "wav";
export type ExportTrack = { file: string; title: string; artist: string; url?: string };

const PLAYLISTS_DIR = path.join(LENS_DIR, "..", "playlists");
const AUDIO_EXT = new Set([".mp3", ".m4a", ".flac", ".wav", ".ogg", ".opus"]);
const WAV_CONCURRENCY = 4;

export const safeName = (s: string) =>
  s.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/\s+/g, " ").replace(/[. ]+$/, "").trim().slice(0, 120);

// 16-bit / 44.1 kHz is the WAV flavour every DJ deck and program accepts.
async function toWav(input: string, output: string, t: ExportTrack, signal: AbortSignal): Promise<void> {
  const part = `${output}.part`;
  try {
    const proc = Bun.spawn(
      [
        FFMPEG, "-v", "error", "-y", "-i", input, "-map", "0:a:0", "-map_metadata", "-1",
        "-c:a", "pcm_s16le", "-ar", "44100",
        "-metadata", `title=${t.title}`, "-metadata", `artist=${t.artist}`,
        "-f", "wav", part,
      ],
      { stdout: "ignore", stderr: "pipe", signal, windowsHide: true },
    );
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(`ffmpeg failed: ${err.trim() || `exit ${code}`}`);
    // Renamed only once complete, so a stopped export never leaves a half file that looks finished.
    fs.renameSync(part, output);
  } finally {
    fs.rmSync(part, { force: true });
  }
}

/** Fetches the original stream again where possible, so the WAV isn't made from our re-encoded MP3. */
async function writeWav(t: ExportTrack, output: string, signal: AbortSignal): Promise<void> {
  const url = sourceUrl(t.file, t.url);
  if (!url) return toWav(t.file, output, t, signal);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-wav-"));
  try {
    await toWav(await downloadSourceAudio(url, tmp, signal), output, t, signal);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Writes the tracks into <playlists>/<folder>/ as "Artist - Title.ext" so the folder can be dragged straight onto a device. Duplicates are skipped.
export async function savePlaylist(
  folder: string,
  tracks: ExportTrack[],
  opts: { numbered: boolean; format: ExportFormat },
  signal: AbortSignal,
  onProgress: (done: number, n: number) => void,
): Promise<SaveResult> {
  const dir = path.resolve(PLAYLISTS_DIR, folder);
  fs.mkdirSync(dir, { recursive: true });
  const pad = Math.max(String(tracks.length).length, 2);
  const used = new Set<string>();
  const res: SaveResult = { dir, copied: 0, missing: [], skipped: [], failed: [] };
  const jobs: { track: ExportTrack; base: string; output: string }[] = [];

  tracks.forEach((track, i) => {
    const srcExt = path.extname(track.file).toLowerCase();
    if (!AUDIO_EXT.has(srcExt) || !fs.existsSync(track.file)) return void res.missing.push(track.title || track.file);
    const ext = opts.format === "wav" ? ".wav" : srcExt;
    const base = safeName(track.artist ? `${track.artist} - ${track.title}` : track.title) || path.basename(track.file, srcExt);
    const stem = opts.numbered ? `${String(i + 1).padStart(pad, "0")} ${base}` : base;
    const output = path.join(dir, stem + ext);
    const key = stem.toLowerCase();
    if (used.has(key) || fs.existsSync(output)) return void res.skipped.push(base);
    used.add(key);
    jobs.push({ track, base, output });
  });

  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < jobs.length && !signal.aborted) {
      const { track, base, output } = jobs[next++];
      try {
        if (opts.format === "wav") await writeWav(track, output, signal);
        else fs.copyFileSync(track.file, output);
        res.copied++;
      } catch (err) {
        res.failed.push({ name: base, message: (err as Error).message });
      }
      onProgress(++done, jobs.length);
    }
  };
  onProgress(0, jobs.length);
  await Promise.all(Array.from({ length: Math.min(WAV_CONCURRENCY, jobs.length) }, worker));
  return res;
}
