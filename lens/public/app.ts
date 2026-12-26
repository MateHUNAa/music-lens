import type {
  AnalyzeEvent,
  SaveEvent,
  TrackAnalysis,
} from "../types";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const inputsEl = $<HTMLTextAreaElement>("inputs");
const analyzeBtn = $<HTMLButtonElement>("analyze");
const statusEl = $("status");
const errorsEl = $("errors");
const gridEl = $("grid");
const tableWrap = $("table-wrap");
const summaryEl = $("summary");
const progressEl = $("progress");
const progressFill = $("progress-fill");
const errorsBox = $("errors-box");
const emptyEl = $("empty");

const saveRow = $("save-row");
const nameEl = $<HTMLInputElement>("playlist-name");
const numberedEl = $<HTMLInputElement>("numbered");
const saveBtn = $<HTMLButtonElement>("save-playlist");
const saveNote = $("save-note");
const selectedFormat = () => document.querySelector<HTMLInputElement>('input[name="format"]:checked')!.value;

const STORAGE_KEY = "music-lens:inputs";

type Entry = { data: TrackAnalysis; row: HTMLElement; added: number };
let entries: Entry[] = [];
let runTotal = 0;
let runDone = 0;
let controller: AbortController | null = null;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function autoGrow() {
  inputsEl.style.height = "auto";
  inputsEl.style.height = `${inputsEl.scrollHeight + 2}px`;
}

const fmtTime = (s: number) => {
  const t = Math.round(s);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
};
const fmtLength = (s: number) => {
  const min = Math.round(s / 60);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
};
const PITCH: Record<string, number> = {
  C: 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, F: 5, "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11,
};

/** Camelot wheel position of a key such as "F# minor": neighbouring numbers mix harmonically. */
function camelot(key: string): { n: number; letter: "A" | "B" } | null {
  const [note = "", scale] = key.split(" ");
  const pitch = PITCH[note];
  if (pitch === undefined) return null;
  // A minor key shares its number with its relative major, three semitones up.
  const major = scale === "major" ? pitch : (pitch + 3) % 12;
  return { n: ((major * 7 + 7) % 12) + 1, letter: scale === "major" ? "B" : "A" };
}

function camelotBadge(key: string): HTMLElement {
  const c = camelot(key);
  const badge = el("span", "camelot", c ? `${c.n}${c.letter}` : "?");
  badge.style.setProperty("--hue", String(c ? (c.n - 1) * 30 : 220));
  badge.title = key;
  return badge;
}

function cell(cls: string, ...children: (Node | string)[]) {
  const td = el("td", cls);
  td.append(...children);
  return td;
}

function renderRow(t: TrackAnalysis): HTMLElement {
  const row = el("tr");

  const title = el("div", "title", t.title);
  title.title = t.title;
  const artist = el("div", "artist", t.artist);
  artist.title = t.artist;

  const bar = el("div", "bar");
  const balance = `low ${Math.round(t.bands.low * 100)}% · mid ${Math.round(t.bands.mid * 100)}% · high ${Math.round(t.bands.high * 100)}%`;
  bar.title = balance;
  bar.setAttribute("role", "img");
  bar.setAttribute("aria-label", balance);
  for (const band of ["low", "mid", "high"] as const) {
    const seg = el("span", band);
    seg.style.flexGrow = String(t.bands[band]);
    bar.append(seg);
  }
  const tone = el("div", "tone", `${t.tone} · ${t.dr}`);
  tone.title = `spectral centroid ${t.centroid} Hz · ${t.drDb} dB loudness spread`;

  const level = cell("c-level", `${t.rmsDb} dB`);
  level.title = `average ${t.rmsDb} dBFS · peak ${t.peakDb} dBFS`;

  row.append(
    cell("c-num"),
    cell("c-track", title, artist),
    cell("c-bpm", String(t.bpm)),
    cell("c-key", camelotBadge(t.key), el("span", "key-name", t.key)),
    cell("c-mood", el("span", `mood mood-${t.mood.split(" ")[0]}`, t.mood)),
    cell("c-sound", bar, tone),
    level,
    cell("c-time", fmtTime(t.duration)),
  );
  return row;
}

function updateSummary() {
  if (!entries.length) return;
  const tracks = entries.map((e) => e.data);
  const bpms = tracks.map((t) => Math.round(t.bpm));
  const [lo, hi] = [Math.min(...bpms), Math.max(...bpms)];
  const keys = new Map<string, number>();
  for (const t of tracks) {
    const c = camelot(t.key);
    if (c) keys.set(`${c.n}${c.letter}`, (keys.get(`${c.n}${c.letter}`) ?? 0) + 1);
  }
  $("sum-count").textContent = String(tracks.length);
  $("sum-length").textContent = fmtLength(tracks.reduce((sum, t) => sum + t.duration, 0));
  $("sum-bpm").textContent = lo === hi ? String(lo) : `${lo}–${hi}`;
  $("sum-key").textContent = [...keys].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "–";
}

// ---- Sorting ----

const keyRank = (t: TrackAnalysis) => {
  const c = camelot(t.key);
  return c ? c.n * 2 + (c.letter === "B" ? 1 : 0) : 99;
};

const SORTS: Record<string, (a: Entry, b: Entry) => number> = {
  added: (a, b) => a.added - b.added,
  title: (a, b) => a.data.title.localeCompare(b.data.title),
  bpm: (a, b) => a.data.bpm - b.data.bpm,
  key: (a, b) => keyRank(a.data) - keyRank(b.data),
  mood: (a, b) => a.data.mood.localeCompare(b.data.mood),
  level: (a, b) => a.data.rmsDb - b.data.rmsDb,
  time: (a, b) => a.data.duration - b.data.duration,
};

const sortButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-sort]")];

function clearSortMarks() {
  for (const b of sortButtons) b.closest("th")!.removeAttribute("aria-sort");
}

/** The on-screen order is also the order tracks are numbered in when saved. */
function setOrder(next: Entry[]) {
  entries = next;
  gridEl.replaceChildren(...entries.map((e) => e.row));
}

for (const btn of sortButtons) {
  btn.addEventListener("click", () => {
    const th = btn.closest("th")!;
    const descending = th.getAttribute("aria-sort") === "ascending";
    clearSortMarks();
    th.setAttribute("aria-sort", descending ? "descending" : "ascending");
    const compare = SORTS[btn.dataset.sort!]!;
    setOrder([...entries].sort((a, b) => (descending ? compare(b, a) : compare(a, b))));
  });
}

// ---- Status ----

function setStatus(text: string | null) {
  statusEl.hidden = !text;
  statusEl.textContent = text ?? "";
}

/** null shows an indeterminate bar, for while the playlist is still being read. */
function setProgress(done: number | null, total = 0) {
  progressEl.hidden = false;
  progressEl.classList.toggle("indeterminate", done === null);
  if (done === null) {
    progressFill.style.transform = "";
    progressEl.removeAttribute("aria-valuenow");
    return;
  }
  progressFill.style.transform = `scaleX(${total ? done / total : 0})`;
  progressEl.setAttribute("aria-valuemax", String(total));
  progressEl.setAttribute("aria-valuenow", String(done));
}

function addError(input: string, message: string) {
  errorsEl.append(el("li", "", `${input}: ${message}`));
  const n = errorsEl.children.length;
  $("errors-title").textContent = n === 1 ? "1 problem" : `${n} problems`;
  errorsBox.hidden = false;
}

function clearErrors() {
  errorsEl.replaceChildren();
  errorsBox.hidden = true;
}
$("errors-close").addEventListener("click", clearErrors);

function addTrack(data: TrackAnalysis) {
  const row = renderRow(data);
  entries.push({ data, row, added: entries.length });
  emptyEl.hidden = true;
  saveRow.hidden = false;
  tableWrap.hidden = false;
  summaryEl.hidden = false;
  gridEl.append(row);
  clearSortMarks();
  updateSummary();
}

function handle(e: AnalyzeEvent) {
  switch (e.type) {
    case "total":
      runTotal = e.n;
      runDone = 0;
      if (e.n === 0) setStatus("Nothing to analyze");
      else setProgress(0, runTotal);
      break;
    case "progress":
      setStatus(`${e.stage === "downloading" ? "Downloading" : "Analyzing"} ${e.i} of ${e.n}: ${e.file}`);
      break;
    case "track":
      addTrack(e.data);
      if (runTotal) setProgress(++runDone, runTotal);
      break;
    case "error":
      addError(e.input, e.message);
      // Errors before "total" are inputs that couldn't be read, not tracks.
      if (runTotal) setProgress(++runDone, runTotal);
      break;
    case "done":
      setStatus(`Done: ${entries.length} tracks`);
      break;
  }
}

async function readLines<T>(body: NonNullable<Response["body"]>, onEvent: (e: T) => void) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line) onEvent(JSON.parse(line));
    }
  }
}

async function run(inputs: string[]) {
  if (!inputs.length || controller) return;

  entries = [];
  gridEl.replaceChildren();
  clearErrors();
  clearSortMarks();
  saveRow.hidden = true;
  tableWrap.hidden = true;
  summaryEl.hidden = true;
  saveNote.textContent = "";
  emptyEl.hidden = true;
  setStatus("Reading the playlist…");
  runTotal = 0;
  setProgress(null);
  controller = new AbortController();
  analyzeBtn.textContent = "Stop";
  analyzeBtn.classList.add("stop");

  try {
    const res = await fetch("/api/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inputs }),
      signal: controller.signal,
    });
    if (!res.ok || !res.body) throw new Error((await res.json().catch(() => null))?.error ?? `HTTP ${res.status}`);

    await readLines(res.body, handle);
  } catch (err) {
    if ((err as Error).name === "AbortError") setStatus(`Stopped: ${entries.length} tracks`);
    else {
      setStatus(null);
      addError("request", (err as Error).message);
    }
  } finally {
    controller = null;
    progressEl.hidden = true;
    analyzeBtn.textContent = "Analyze";
    analyzeBtn.classList.remove("stop");
    if (!entries.length) emptyEl.hidden = false;
  }
}

function runFromInput() {
  const inputs = inputsEl.value.split("\n").map((s) => s.trim()).filter(Boolean);
  try {
    localStorage.setItem(STORAGE_KEY, inputsEl.value);
  } catch {}
  run(inputs);
}

async function savePlaylist() {
  const name = nameEl.value.trim();
  if (!name) {
    saveNote.textContent = "Give the playlist a name first.";
    nameEl.focus();
    return;
  }
  saveBtn.disabled = true;
  const format = selectedFormat();
  const wav = format === "wav";
  saveNote.textContent = wav ? "Downloading source audio…" : "Copying…";
  try {
    const res = await fetch("/api/save-playlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        numbered: numberedEl.checked,
        format,
        tracks: entries.map((e) => ({ file: e.data.file, title: e.data.title, artist: e.data.artist, url: e.data.url })),
      }),
    });
    if (!res.ok || !res.body) throw new Error((await res.json().catch(() => null))?.error ?? `HTTP ${res.status}`);
    let finished = false;
    await readLines<SaveEvent>(res.body, (e) => {
      if (e.type === "error") throw new Error(e.message);
      if (e.type === "progress") {
        saveNote.textContent = `${wav ? "Making WAV" : "Copying"} ${e.done}/${e.n}…`;
        return;
      }
      finished = true;
      saveNote.textContent =
        `Saved ${e.copied} tracks to ${e.dir}` +
        (e.skipped.length ? ` · ${e.skipped.length} duplicates skipped` : "") +
        (e.missing.length ? ` · ${e.missing.length} missing` : "") +
        (e.failed.length ? ` · ${e.failed.length} failed` : "");
      for (const f of e.failed) addError(f.name, f.message);
    });
    if (!finished) throw new Error("connection closed before the export finished");
  } catch (err) {
    saveNote.textContent = `Couldn't save: ${(err as Error).message}`;
  } finally {
    saveBtn.disabled = false;
  }
}
saveBtn.addEventListener("click", savePlaylist);
nameEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") savePlaylist();
});

analyzeBtn.addEventListener("click", () => (controller ? controller.abort() : runFromInput()));
inputsEl.addEventListener("input", autoGrow);
inputsEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) runFromInput();
});

// ---- Packaged app ----

const quitBtn = $<HTMLButtonElement>("quit");

async function initApp() {
  const info = await fetch("/api/ping").then((r) => r.json()).catch(() => null);
  if (info?.platform === "darwin") {
    inputsEl.placeholder = "https://music.youtube.com/playlist?list=...   or   /Users/you/Music/Playlist";
    $("inputs-hint").textContent =
      "One per line: YouTube, YouTube Music, SoundCloud or a folder on this Mac. ⌘+Enter to start.";
  }
  if (!info?.desktop) return;
  quitBtn.hidden = false;
  // The app quits by itself when no page has checked in for a while, so keep checking in.
  setInterval(() => {
    fetch("/api/ping").catch(() => setStatus("Music Lens isn't running. Open the app again."));
  }, 20_000);
}

quitBtn.addEventListener("click", async () => {
  await fetch("/api/quit", { method: "POST" }).catch(() => {});
  document.body.replaceChildren(el("p", "stopped", "Music Lens has quit. Open the app to start it again."));
});
initApp();

try {
  inputsEl.value = localStorage.getItem(STORAGE_KEY) ?? "";
} catch {}
autoGrow();

