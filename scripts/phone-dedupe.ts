// Finds duplicate songs (same recording, any file name or quality) and broken audio files in the phone's
// Music folder, keeps the best-quality copy and deletes the rest. Dry run unless --delete is passed.
//   bun run phone-dedupe             report only
//   bun run phone-dedupe --delete    delete the reported files from the phone (permanent)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FFMPEG, FFPROBE } from "../lens/bin";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(`Usage: bun run phone-dedupe [--delete] [--folder <name>] [--device <name>]

  (no flags)        scan and print what would be deleted, change nothing
  --delete          permanently delete the listed duplicates and broken files from the phone
  --include-possible  also treat "possible duplicates" (75–90% audio match) as duplicates
  --folder <name>   top-level folder on the phone to scan (default: Music)
  --device <name>   phone name as shown in "This PC", if more than one is connected`);
  process.exit(0);
}
const DELETE = args.includes("--delete");
const INCLUDE_POSSIBLE = args.includes("--include-possible");
const argValue = (flag: string) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const FOLDER = argValue("--folder") ?? "Music";
const DEVICE = argValue("--device") ?? "";

const AUDIO_EXT = new Set([".mp3", ".m4a", ".aac", ".flac", ".wav", ".ogg", ".opus", ".webm", ".wma", ".amr", ".3gp"]);
const MIN_SIMILARITY = 0.75;
// Same recording scores 0.94–1.0 in practice; 0.75–0.9 is usually the same song with a different master or edit.
const SURE_SIMILARITY = 0.9;
const MIN_OVERLAP = 0.5;
const ANALYZE_CONCURRENCY = 6;

const ROOT = path.join(import.meta.dir, "..");
const MTP_SCRIPT = path.join(import.meta.dir, "mtp.ps1");
const CACHE_FILE = path.join(ROOT, ".cache", "phone-fingerprints.json");

const tty = process.stdout.isTTY;
const c = (code: number) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const [green, red, yellow, dim, bold] = [c(32), c(31), c(33), c(2), c(1)];

// ---------- phone access (PowerShell helper, one JSON object per stdout line) ----------

type PsEvent = Record<string, any> & { type: string };

async function runMtp(action: string, extra: string[], onEvent: (e: PsEvent) => void): Promise<void> {
  const cmd = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", MTP_SCRIPT, "-Action", action, "-Folder", FOLDER];
  if (DEVICE) cmd.push("-Device", DEVICE);
  const proc = Bun.spawn([...cmd, ...extra], { stdout: "pipe", stderr: "pipe" });
  const stderr = new Response(proc.stderr).text();
  let failure: string | null = null;

  const reader = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).replace(/^﻿/, "").trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const e = JSON.parse(line) as PsEvent;
      if (e.type === "error") failure = e.message;
      else onEvent(e);
    }
  }
  const code = await proc.exited;
  if (failure) throw new Error(failure);
  if (code !== 0) throw new Error(`phone helper failed: ${(await stderr).trim() || `exit ${code}`}`);
}

// ---------- audio analysis ----------

interface Info {
  duration: number;
  bitrate: number;
  codec: string;
  fp: string;
  error?: string;
}

type Cache = Record<string, Info>;

function loadCache(): Cache {
  try {
    return JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveCache(cache: Cache) {
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
}

async function run(cmd: string[]): Promise<{ out: ArrayBuffer; err: string; code: number }> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

async function analyze(file: string): Promise<Info> {
  const probe = await run([
    FFPROBE, "-v", "error", "-select_streams", "a:0",
    "-show_entries", "format=duration,bit_rate:stream=codec_name,bit_rate", "-of", "json", file,
  ]);
  const broken = (error: string): Info => ({ duration: 0, bitrate: 0, codec: "", fp: "", error });
  if (probe.code !== 0) return broken("not a readable audio file");
  const meta = JSON.parse(new TextDecoder().decode(probe.out));
  const stream = meta.streams?.[0];
  if (!stream) return broken("no audio stream");
  const duration = Number(meta.format?.duration ?? 0);
  if (!(duration >= 1)) return broken("shorter than 1 second");

  const fp = await run([FFMPEG, "-v", "error", "-i", file, "-map", "0:a:0", "-f", "chromaprint", "-fp_format", "raw", "-"]);
  const usable = fp.out.byteLength - (fp.out.byteLength % 4);
  if (fp.code !== 0 || usable < 40) return broken("audio could not be decoded");

  return {
    duration,
    bitrate: Math.round(Number(stream.bit_rate ?? meta.format?.bit_rate ?? 0) / 1000),
    codec: stream.codec_name ?? "",
    fp: Buffer.from(fp.out, 0, usable).toString("base64"),
  };
}

// ---------- matching ----------

interface Track {
  rel: string;
  size: number;
  info: Info;
  fp: Uint32Array;
}

function popcount(x: number) {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function similarityAt(a: Uint32Array, b: Uint32Array, offset: number) {
  let bits = 0, n = 0;
  const start = Math.max(0, -offset), end = Math.min(b.length, a.length - offset);
  for (let j = start; j < end; j++) {
    bits += popcount(a[j + offset] ^ b[j]);
    n++;
  }
  return { sim: n ? 1 - bits / (32 * n) : 0, overlap: n / Math.min(a.length, b.length) };
}

const similarLength = (a: number, b: number) => Math.abs(a - b) <= Math.max(30, 0.15 * Math.max(a, b));

interface Match {
  a: number;
  b: number;
  sim: number;
}

// Candidate pairs come from an inverted index of fingerprint values voting on a time offset; each candidate
// is then verified by the bit-level similarity at its best offsets (same recording ≈ 0.9+, unrelated ≈ 0.5).
function findMatches(tracks: Track[]): Match[] {
  const index = new Map<number, number[]>();
  tracks.forEach((t, ti) => {
    t.fp.forEach((v, pos) => {
      const key = v >>> 8;
      let list = index.get(key);
      if (!list) index.set(key, (list = []));
      list.push(ti * 65536 + pos);
    });
  });

  const votes = new Map<number, Map<number, number>>();
  for (const list of index.values()) {
    if (list.length < 2 || list.length > 60) continue;
    for (let x = 0; x < list.length; x++) {
      const ta = Math.floor(list[x] / 65536), pa = list[x] % 65536;
      for (let y = x + 1; y < list.length; y++) {
        const tb = Math.floor(list[y] / 65536), pb = list[y] % 65536;
        if (ta === tb) continue;
        const [i, j, off] = ta < tb ? [ta, tb, pa - pb] : [tb, ta, pb - pa];
        const pairKey = i * 100000 + j;
        let m = votes.get(pairKey);
        if (!m) votes.set(pairKey, (m = new Map()));
        m.set(off, (m.get(off) ?? 0) + 1);
      }
    }
  }

  const matches: Match[] = [];
  for (const [pairKey, offsets] of votes) {
    const i = Math.floor(pairKey / 100000), j = pairKey % 100000;
    const A = tracks[i], B = tracks[j];
    if (!similarLength(A.info.duration, B.info.duration)) continue;
    const top = [...offsets].sort((x, y) => y[1] - x[1]).slice(0, 3);
    if (!top.length || top[0][1] < 8) continue;
    let best = { sim: 0, overlap: 0 };
    for (const [off] of top) {
      const r = similarityAt(A.fp, B.fp, off);
      if (r.sim > best.sim) best = r;
    }
    if (best.sim >= MIN_SIMILARITY && best.overlap >= MIN_OVERLAP) matches.push({ a: i, b: j, sim: best.sim });
  }
  return matches;
}

function groupMatches(n: number, matches: Match[]): number[][] {
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  for (const m of matches) parent[find(m.a)] = find(m.b);
  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    groups.set(r, [...(groups.get(r) ?? []), i]);
  }
  return [...groups.values()].filter((g) => g.length > 1);
}

// ---------- choosing the keeper ----------

const JUNK = /official|video|lyrics?|audio|visuali[sz]er|\bhd\b|\bhq\b|\b4k\b|\bm\/?v\b|upgrade|closed ?captioned|explicit|now on spotify|dir\./gi;

function nameNoise(rel: string): number {
  const base = path.basename(rel, path.extname(rel));
  return (base.match(JUNK)?.length ?? 0) * 10 + (base.match(/[\[(]/g)?.length ?? 0) * 3 + base.length / 100;
}

// Best quality first: bitrate (within 8 kbps counts as equal), then the cleaner file name, then the shorter path.
function pickKeeper(group: Track[]): Track {
  return [...group].sort(
    (x, y) =>
      Math.round(y.info.bitrate / 8) - Math.round(x.info.bitrate / 8) ||
      nameNoise(x.rel) - nameNoise(y.rel) ||
      x.rel.length - y.rel.length ||
      x.rel.localeCompare(y.rel),
  )[0];
}

// ---------- main ----------

const fmtDur = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
const fmtSize = (b: number) => (b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : b >= 1e3 ? `${(b / 1e3).toFixed(0)} KB` : `${b} B`);

async function main() {
  console.log(bold(`Scanning phone ${FOLDER} folder…`));
  let files: { rel: string; size: number }[] = [];
  let deviceLine = "";
  await runMtp("list", [], (e) => {
    if (e.type === "device") deviceLine = `${e.phone} › ${e.storage} › ${e.folder}`;
    if (e.type === "files") files = e.files;
  });
  const audio = files.filter((f) => AUDIO_EXT.has(path.extname(f.rel).toLowerCase()));
  console.log(`${deviceLine}: ${audio.length} audio files`);

  const cache = loadCache();
  const keyOf = (f: { rel: string; size: number }) => `${FOLDER}/${f.rel}|${f.size}`;
  const missing = audio.filter((f) => !cache[keyOf(f)]);

  if (missing.length) {
    const totalBytes = missing.reduce((s, f) => s + f.size, 0);
    console.log(`Copying ${missing.length} new files (${fmtSize(totalBytes)}) to the PC to fingerprint them…`);
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), "phone-dedupe-"));
    const listFile = path.join(staging, "pull.json");
    fs.writeFileSync(listFile, JSON.stringify(missing));
    const bySel = new Map(missing.map((f) => [f.rel, f]));

    let done = 0, running = 0;
    const waiters: (() => void)[] = [];
    const tasks: Promise<void>[] = [];
    const progress = () => tty && process.stdout.write(`\r  ${done}/${missing.length} fingerprinted`);

    const process1 = async (rel: string, file: string) => {
      while (running >= ANALYZE_CONCURRENCY) await new Promise<void>((r) => waiters.push(r));
      running++;
      try {
        cache[keyOf(bySel.get(rel)!)] = await analyze(file);
      } finally {
        running--;
        waiters.shift()?.();
        fs.rmSync(file, { force: true });
        done++;
        progress();
        if (done % 25 === 0) saveCache(cache);
      }
    };

    try {
      await runMtp("pull", ["-ListFile", listFile, "-Dest", staging], (e) => {
        if (e.type === "pulled") tasks.push(process1(e.rel, e.path));
        if (e.type === "pull-error") {
          done++;
          console.log(`\n  ${yellow("skipped")} ${e.rel}: ${e.message}`);
        }
      });
      await Promise.all(tasks);
    } finally {
      saveCache(cache);
      fs.rmSync(staging, { recursive: true, force: true });
    }
    if (tty) process.stdout.write("\n");
  }

  const tracks: Track[] = [];
  const broken: { rel: string; size: number; reason: string }[] = [];
  for (const f of audio) {
    const info = cache[keyOf(f)];
    if (!info) continue;
    if (info.error) broken.push({ rel: f.rel, size: f.size, reason: info.error });
    else {
      const b = Buffer.from(info.fp, "base64");
      tracks.push({ rel: f.rel, size: f.size, info, fp: new Uint32Array(b.buffer, b.byteOffset, b.byteLength / 4) });
    }
  }

  const unchecked = audio.length - tracks.length - broken.length;
  if (unchecked === audio.length) throw new Error("none of the files could be copied from the phone, so nothing was checked");

  const allMatches = findMatches(tracks);
  const matches = INCLUDE_POSSIBLE ? allMatches : allMatches.filter((m) => m.sim >= SURE_SIMILARITY);
  const simOf = new Map<string, number>();
  for (const m of matches) simOf.set(`${m.a}|${m.b}`, m.sim).set(`${m.b}|${m.a}`, m.sim);
  const groups = groupMatches(tracks.length, matches);
  const groupOf = new Map<number, number>();
  groups.forEach((g, gi) => g.forEach((i) => groupOf.set(i, gi)));
  const possible = allMatches.filter(
    (m) => !matches.includes(m) && (groupOf.get(m.a) === undefined || groupOf.get(m.a) !== groupOf.get(m.b)),
  );

  const toDelete: { rel: string; size: number }[] = [];
  console.log("");
  if (groups.length) console.log(bold(`Duplicates (${groups.length} songs with more than one copy):`));
  const trackIdx = new Map(tracks.map((t, i) => [t, i]));
  for (const g of groups) {
    const group = g.map((i) => tracks[i]);
    const keeper = pickKeeper(group);
    const k = trackIdx.get(keeper)!;
    console.log(`\n  ${bold(path.basename(keeper.rel, path.extname(keeper.rel)))} ${dim(`(${group.length} copies)`)}`);
    for (const t of [keeper, ...group.filter((x) => x !== keeper)]) {
      const detail = dim(`${t.info.bitrate} kbps · ${fmtDur(t.info.duration)} · ${fmtSize(t.size)}`);
      if (t === keeper) console.log(`    ${green("KEEP  ")}  ${t.rel}  ${detail}`);
      else {
        const sim = simOf.get(`${k}|${trackIdx.get(t)}`);
        console.log(`    ${red("DELETE")}  ${t.rel}  ${detail}${sim ? dim(` · ${Math.round(sim * 100)}% match`) : ""}`);
        toDelete.push({ rel: t.rel, size: t.size });
      }
    }
  }

  if (possible.length) {
    console.log(bold(`\nPossible duplicates (${possible.length}), not deleted — check by ear, or rerun with --include-possible:`));
    for (const m of possible) {
      const [a, b] = [tracks[m.a], tracks[m.b]];
      console.log(`\n    ${yellow("CHECK ")}  ${a.rel}  ${dim(`${a.info.bitrate} kbps · ${fmtDur(a.info.duration)}`)}`);
      console.log(`    ${yellow("      ")}  ${b.rel}  ${dim(`${b.info.bitrate} kbps · ${fmtDur(b.info.duration)} · ${Math.round(m.sim * 100)}% match`)}`);
    }
  }

  if (broken.length) {
    console.log(bold(`\nBroken files (${broken.length}):`));
    for (const b of broken) {
      console.log(`    ${red("DELETE")}  ${b.rel}  ${dim(`${fmtSize(b.size)} · ${b.reason}`)}`);
      toDelete.push({ rel: b.rel, size: b.size });
    }
  }

  const freed = toDelete.reduce((s, f) => s + f.size, 0);
  console.log("");
  if (unchecked) console.log(yellow(`${unchecked} files couldn't be copied from the phone and were not checked (listed above).`));
  if (!toDelete.length) {
    console.log(green("No duplicates or broken files found."));
    return;
  }
  console.log(
    bold(`${toDelete.length - broken.length} duplicates + ${broken.length} broken files → ${fmtSize(freed)} would be freed.`),
  );

  if (!DELETE) {
    console.log(yellow("Dry run: nothing was changed. Run `bun run phone-dedupe --delete` to delete these files from the phone."));
    return;
  }

  console.log(red(`Deleting ${toDelete.length} files from the phone (permanent)…`));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "phone-dedupe-rm-"));
  const listFile = path.join(work, "remove.json");
  fs.writeFileSync(listFile, JSON.stringify(toDelete));
  let removed = 0, failed = 0;
  try {
    await runMtp("remove", ["-ListFile", listFile, "-Dest", work], (e) => {
      if (e.type === "removed") {
        removed++;
        const f = toDelete.find((x) => x.rel === e.rel);
        if (f) delete cache[keyOf(f)];
        if (tty) process.stdout.write(`\r  ${removed}/${toDelete.length} deleted`);
      }
      if (e.type === "remove-error") {
        failed++;
        console.log(`\n  ${yellow("not deleted")} ${e.rel}: ${e.message}`);
      }
    });
  } finally {
    saveCache(cache);
    fs.rmSync(work, { recursive: true, force: true });
  }
  if (tty) process.stdout.write("\n");
  console.log(green(`Done: ${removed} files deleted${failed ? `, ${failed} failed` : ""}.`));
}

main().catch((err) => {
  console.error(red(`\nError: ${(err as Error).message}`));
  process.exit(1);
});
