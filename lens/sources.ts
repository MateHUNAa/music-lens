import fs from "node:fs";
import path from "node:path";
import NodeID3 from "node-id3";
import { FFMPEG, YTDLP } from "./bin";
import { LENS_DIR } from "./cache";

const AUDIO_EXT = new Set([".mp3", ".m4a", ".flac", ".wav", ".ogg", ".opus"]);

export interface SourceItem {
  label: string;
  file: string;
  title: string;
  artist: string;
  youtubeId?: string;
  /** Page URL yt-dlp downloads from, for remote (YouTube / SoundCloud) items. */
  remoteUrl?: string;
}

function metaFromFile(file: string): { title: string; artist: string } {
  const base = path.basename(file, path.extname(file));
  if (path.extname(file).toLowerCase() === ".mp3") {
    const tags = NodeID3.read(file, { include: ["TIT2", "TPE1"] });
    if (tags.title) return { title: tags.title, artist: tags.artist ?? "" };
  }
  const dash = base.indexOf(" - ");
  return dash > 0 ? { artist: base.slice(0, dash), title: base.slice(dash + 3) } : { title: base, artist: "" };
}

function localItem(file: string): SourceItem {
  return { label: path.basename(file), file, ...metaFromFile(file) };
}

function isYoutubeUrl(line: string): boolean {
  try {
    const host = new URL(line).hostname.replace(/^www\./, "");
    return ["youtube.com", "music.youtube.com", "m.youtube.com", "youtu.be"].includes(host);
  } catch {
    return false;
  }
}

function isSoundcloudUrl(line: string): boolean {
  try {
    const host = new URL(line).hostname.replace(/^(www|m)\./, "");
    return host === "soundcloud.com" || host === "on.soundcloud.com";
  } catch {
    return false;
  }
}

/** yt-dlp's last stderr line, made actionable for the common SoundCloud failure. */
function ytdlpError(err: string, code: number, url: string): Error {
  const msg = err.trim().split("\n").pop() || `yt-dlp exited with ${code}`;
  if (isSoundcloudUrl(url) && /404/.test(msg)) {
    return new Error(`${msg} — if this is a private SoundCloud set, use its "Copy link" share URL (ends in /s-XXXX)`);
  }
  return new Error(msg);
}

async function ytdlpOut(args: string[], url: string): Promise<string> {
  const proc = Bun.spawn([YTDLP, ...args, "--no-warnings", url], { stdout: "pipe", stderr: "pipe", windowsHide: true });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw ytdlpError(err, code, url);
  return out;
}

async function ytdlpJson(url: string): Promise<any> {
  return JSON.parse(await ytdlpOut(["--flat-playlist", "-J"], url));
}

/** Full per-track metadata (slower: one lookup per track), one JSON object per entry. */
async function ytdlpFullEntries(url: string): Promise<any[]> {
  const out = await ytdlpOut(["-j", "--skip-download"], url);
  return out.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

function artistOf(e: any): string {
  const raw: string = e.artists?.join(", ") ?? e.artist ?? e.uploader ?? e.channel ?? "";
  return raw.replace(/ - Topic$/, "");
}

export async function listYoutube(url: string): Promise<SourceItem[]> {
  const info = await ytdlpJson(url);
  const entries: any[] = info.entries ?? [info];
  return entries
    .filter((e) => e?.id && !/^\[(private|deleted)/i.test(e.title ?? ""))
    .map((e) => ({
      label: `${e.id}.mp3`,
      file: path.join(LENS_DIR, `${e.id}.mp3`),
      title: e.title ?? e.id,
      artist: artistOf(e),
      youtubeId: e.id,
      remoteUrl: `https://www.youtube.com/watch?v=${e.id}`,
    }));
}

export async function listSoundcloud(url: string): Promise<SourceItem[]> {
  const info = await ytdlpJson(url);
  let entries: any[] = (info.entries ?? [info]).filter((e: any) => e?.id && (e.url || e.webpage_url));
  // Private sets (secret-token links) list most tracks by ID only; fetch full metadata for those.
  if (entries.some((e) => !e.title)) entries = await ytdlpFullEntries(url);
  return entries
    .filter((e) => e?.id && (e.url || e.webpage_url))
    .map((e) => {
      // SoundCloud titles are often "Artist - Title"; prefer that split over the uploader.
      const raw: string = e.title ?? String(e.id);
      const dash = raw.indexOf(" - ");
      const artist: string = dash > 0 ? raw.slice(0, dash) : (e.artist ?? e.uploader ?? "");
      const title = dash > 0 ? raw.slice(dash + 3) : raw;
      const stem = `sc-${e.id}`;
      return {
        label: `${stem}.mp3`,
        file: path.join(LENS_DIR, `${stem}.mp3`),
        title,
        artist,
        remoteUrl: e.webpage_url ?? e.url,
      };
    });
}

export async function resolveInput(line: string): Promise<SourceItem[]> {
  if (isYoutubeUrl(line)) return listYoutube(line);
  if (isSoundcloudUrl(line)) return listSoundcloud(line);

  const p = line.replace(/^["']|["']$/g, "");
  if (!fs.existsSync(p)) throw new Error("not a folder, audio file, or YouTube / SoundCloud link");
  const st = fs.statSync(p);
  if (st.isFile()) {
    if (!AUDIO_EXT.has(path.extname(p).toLowerCase())) throw new Error("unsupported file type");
    return [localItem(p)];
  }
  return fs
    .readdirSync(p)
    // "._name" files are macOS metadata left on USB sticks, not audio.
    .filter((f) => !f.startsWith("._") && AUDIO_EXT.has(path.extname(f).toLowerCase()))
    .sort((a, b) => a.localeCompare(b))
    .map((f) => localItem(path.join(p, f)));
}

// YouTube intermittently answers 403 on media URLs; a fresh extraction usually succeeds.
async function retry403<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if (attempt >= 3 || signal?.aborted || !/403|Forbidden/.test((err as Error).message)) throw err;
      await Bun.sleep(1000 * attempt);
    }
  }
}

export async function ensureDownloaded(item: SourceItem, signal?: AbortSignal): Promise<void> {
  const url = item.remoteUrl;
  if (!url || fs.existsSync(item.file)) return;
  await retry403(() => downloadOnce(item, url, signal), signal);
}

/** Where a track can be fetched again, or null for the user's own local files. */
export function sourceUrl(file: string, url?: string): string | null {
  if (url && (isYoutubeUrl(url) || isSoundcloudUrl(url))) return url;
  if (path.resolve(path.dirname(file)) !== path.resolve(LENS_DIR)) return null;
  // Downloads are named by ID, so a folder-path input can still be traced back to its source.
  const stem = path.basename(file, path.extname(file));
  const sc = stem.match(/^sc-(\d+)$/);
  if (sc) return `https://api.soundcloud.com/tracks/${sc[1]}`;
  return /^[\w-]{11}$/.test(stem) ? `https://www.youtube.com/watch?v=${stem}` : null;
}

/** Downloads the best audio stream as served, with no re-encoding, into an empty folder. */
export async function downloadSourceAudio(url: string, dir: string, signal?: AbortSignal): Promise<string> {
  return retry403(async () => {
    const proc = Bun.spawn(
      [YTDLP, "-f", "ba/b", "--no-playlist", "-q", "--no-warnings", "-o", path.join(dir, "source.%(ext)s"), url],
      { stdout: "ignore", stderr: "pipe", signal, windowsHide: true },
    );
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    const file = fs.readdirSync(dir).find((f) => f.startsWith("source.") && !/\.(part|ytdl)$/.test(f));
    if (code !== 0 || !file) throw ytdlpError(err, code, url);
    return path.join(dir, file);
  }, signal);
}

async function downloadOnce(item: SourceItem, url: string, signal?: AbortSignal): Promise<void> {
  const proc = Bun.spawn(
    [
      YTDLP, "-x", "--audio-format", "mp3", "--no-playlist", "-q", "--no-warnings",
      "--ffmpeg-location", path.dirname(FFMPEG),
      // Name the output after item.file so YouTube and SoundCloud IDs can't collide.
      "-o", item.file.replace(/\.mp3$/, ".%(ext)s"),
      url,
    ],
    { stdout: "ignore", stderr: "pipe", signal, windowsHide: true },
  );
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0 || !fs.existsSync(item.file)) {
    throw ytdlpError(err, code, url);
  }
  NodeID3.update({ title: item.title, artist: item.artist }, item.file);
}
