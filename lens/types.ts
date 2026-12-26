export type Mood =
  | "relaxed / happy"
  | "aggressive / intense"
  | "melancholic / chill"
  | "energetic / uplifting";

export type Tone = "dark/warm" | "balanced" | "bright";
export type DynamicRange = "compressed" | "moderate DR" | "wide DR";

export interface TrackAnalysis {
  file: string;
  title: string;
  artist: string;
  duration: number;
  bpm: number;
  key: string;
  mood: Mood;
  bands: { low: number; mid: number; high: number };
  rmsDb: number;
  peakDb: number;
  drDb: number;
  dr: DynamicRange;
  centroid: number;
  tone: Tone;
  danceability: number;
  /** YouTube / SoundCloud page the track came from. */
  url?: string;
}

export interface SaveResult {
  dir: string;
  copied: number;
  missing: string[];
  skipped: string[];
  failed: { name: string; message: string }[];
}

export type SaveEvent =
  | { type: "progress"; done: number; n: number }
  | ({ type: "saved" } & SaveResult)
  | { type: "error"; message: string };

export type AnalyzeEvent =
  | { type: "total"; n: number }
  | { type: "progress"; i: number; n: number; file: string; stage: "downloading" | "analyzing" }
  | { type: "track"; data: TrackAnalysis }
  | { type: "error"; input: string; message: string }
  | { type: "done" };
