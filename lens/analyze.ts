import { FFMPEG } from "./bin";
import type { DynamicRange, Mood, Tone, TrackAnalysis } from "./types";

const esLib = require("essentia.js");
const essentia = new esLib.Essentia(esLib.EssentiaWASM);

const SR = 44100;
const FFT_SIZE = 2048;
const HOP = Math.round(SR * 0.25);

export async function decode(file: string): Promise<Float32Array> {
  const proc = Bun.spawn([FFMPEG, "-v", "error", "-i", file, "-ac", "1", "-ar", String(SR), "-f", "f32le", "-"], {
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [buf, err, code] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0 || buf.byteLength === 0) throw new Error(`ffmpeg failed: ${err.trim() || `exit ${code}`}`);
  return new Float32Array(buf);
}

function fftMagnitudes(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

function spectralStats(audio: Float32Array) {
  const hann = new Float64Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1));
  const binHz = SR / FFT_SIZE;
  const lowEnd = Math.floor(250 / binHz), midEnd = Math.floor(4000 / binHz);
  const re = new Float64Array(FFT_SIZE), im = new Float64Array(FFT_SIZE);
  let low = 0, mid = 0, high = 0, centroidSum = 0, centroidFrames = 0;

  for (let start = 0; start + FFT_SIZE <= audio.length; start += HOP) {
    let energy = 0;
    for (let i = 0; i < FFT_SIZE; i++) {
      const s = audio[start + i];
      energy += s * s;
      re[i] = s * hann[i];
      im[i] = 0;
    }
    if (energy / FFT_SIZE < 1e-6) continue;
    fftMagnitudes(re, im);
    let magSum = 0, weighted = 0;
    for (let k = 1; k < FFT_SIZE / 2; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      if (k < lowEnd) low += p;
      else if (k < midEnd) mid += p;
      else high += p;
      const m = Math.sqrt(p);
      magSum += m;
      weighted += m * k * binHz;
    }
    if (magSum > 0) {
      centroidSum += weighted / magSum;
      centroidFrames++;
    }
  }
  const total = low + mid + high || 1;
  return {
    bands: { low: low / total, mid: mid / total, high: high / total },
    centroid: centroidFrames ? centroidSum / centroidFrames : 0,
  };
}

function levelStats(audio: Float32Array) {
  let sumSq = 0, peak = 0;
  for (let i = 0; i < audio.length; i++) {
    const s = audio[i];
    sumSq += s * s;
    const a = Math.abs(s);
    if (a > peak) peak = a;
  }
  const db = (x: number) => 20 * Math.log10(Math.max(x, 1e-9));

  const win = Math.round(SR * 0.4);
  const shortTerm: number[] = [];
  for (let start = 0; start + win <= audio.length; start += win) {
    let s = 0;
    for (let i = start; i < start + win; i++) s += audio[i] * audio[i];
    const l = db(Math.sqrt(s / win));
    if (l > -60) shortTerm.push(l);
  }
  shortTerm.sort((a, b) => a - b);
  const pct = (p: number) => shortTerm[Math.min(shortTerm.length - 1, Math.floor(p * shortTerm.length))] ?? 0;

  return {
    rmsDb: db(Math.sqrt(sumSq / audio.length)),
    peakDb: db(peak),
    drDb: shortTerm.length ? pct(0.95) - pct(0.1) : 0,
  };
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

function classifyMood(bpm: number, rmsDb: number, danceability: number, major: boolean, centroid: number): Mood {
  // Ranges calibrated on a 48-track playlist: Danceability mostly lands in 0.9–1.4, RMS in -13…-5 dBFS.
  const arousal =
    0.35 * clamp01((bpm - 80) / 80) + 0.35 * clamp01((rmsDb + 13) / 8) + 0.3 * clamp01((danceability - 0.9) / 0.5);
  const valence = (major ? 0.65 : 0.3) + 0.25 * clamp01((centroid - 2000) / 2500);
  if (arousal >= 0.45) return valence < 0.5 ? "aggressive / intense" : "energetic / uplifting";
  return valence >= 0.5 ? "relaxed / happy" : "melancholic / chill";
}

const toneOf = (centroid: number): Tone => (centroid < 2900 ? "dark/warm" : centroid < 3800 ? "balanced" : "bright");
const drOf = (drDb: number): DynamicRange => (drDb < 7 ? "compressed" : drDb < 12 ? "moderate DR" : "wide DR");

export async function analyzeFile(file: string, meta: { title: string; artist: string }): Promise<TrackAnalysis> {
  const audio = await decode(file);
  if (audio.length < SR) throw new Error("audio shorter than 1 second");

  const vec = essentia.arrayToVector(audio);
  let bpm: number, keyName: string, scale: string, danceability: number;
  try {
    const rhythm = essentia.RhythmExtractor2013(vec, 208, "degara", 40);
    bpm = rhythm.bpm;
    for (const v of [rhythm.ticks, rhythm.estimates, rhythm.bpmIntervals]) v?.delete?.();

    const key = essentia.KeyExtractor(vec);
    keyName = key.key;
    scale = key.scale;

    const dance = essentia.Danceability(vec);
    danceability = dance.danceability;
    dance.dfa?.delete?.();
  } finally {
    vec.delete();
  }

  const { bands, centroid } = spectralStats(audio);
  const { rmsDb, peakDb, drDb } = levelStats(audio);
  const major = scale === "major";

  return {
    file,
    title: meta.title,
    artist: meta.artist,
    duration: audio.length / SR,
    bpm: Math.round(bpm * 2) / 2,
    key: `${keyName} ${scale}`,
    mood: classifyMood(bpm, rmsDb, danceability, major, centroid),
    bands,
    rmsDb: Math.round(rmsDb * 10) / 10,
    peakDb: Math.round(peakDb * 10) / 10,
    drDb: Math.round(drDb * 10) / 10,
    dr: drOf(drDb),
    centroid: Math.round(centroid),
    tone: toneOf(centroid),
    danceability: Math.round(danceability * 100) / 100,
  };
}
