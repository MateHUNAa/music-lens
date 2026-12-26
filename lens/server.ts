import fs from "node:fs";
import index from "./public/index.html";
import { ANALYZER_COUNT, analyzeInPool } from "./pool";
import { getCached, putCached } from "./cache";
import { ensureDownloaded, resolveInput, type SourceItem } from "./sources";
import { safeName, savePlaylist, type ExportFormat, type ExportTrack } from "./export";
import type { AnalyzeEvent, SaveEvent } from "./types";

const str = (v: unknown) => (typeof v === "string" ? v.slice(0, 200) : "");
const PORT = Number(process.env.LENS_PORT ?? 3000);
const DOWNLOAD_CONCURRENCY = Number(process.env.LENS_DOWNLOADS ?? 10);

// The packaged app has no window, so it quits by itself once no page has been open for a while.
const DESKTOP = process.env.LENS_DESKTOP === "1";
const IDLE_QUIT_MS = Number(process.env.LENS_IDLE_MS ?? 10 * 60_000);
let lastSeen = Date.now();
let busy = 0;

/** Stops other websites in the browser from sending commands to the app. */
function foreignRequest(req: Request): boolean {
  const origin = req.headers.get("origin");
  return DESKTOP && !!origin && origin !== `http://127.0.0.1:${PORT}` && origin !== `http://localhost:${PORT}`;
}
const forbidden = () => Response.json({ error: "forbidden" }, { status: 403 });

function analyzeStream(inputs: string[], signal: AbortSignal): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      busy++;
      const send = (e: AnalyzeEvent) => {
        if (!signal.aborted) controller.enqueue(enc.encode(JSON.stringify(e) + "\n"));
      };

      const items: SourceItem[] = [];
      for (const input of inputs) {
        try {
          items.push(...(await resolveInput(input)));
        } catch (err) {
          send({ type: "error", input, message: (err as Error).message });
        }
      }
      const n = items.length;
      send({ type: "total", n });

      let finished = 0;
      const analyze = async (item: SourceItem) => {
        try {
          const meta = { title: item.title, artist: item.artist };
          let data = getCached(item.file);
          if (data) data = { ...data, ...meta };
          else if (!signal.aborted) {
            send({ type: "progress", i: finished + 1, n, file: item.label, stage: "analyzing" });
            data = await analyzeInPool(item.file, meta);
            putCached(item.file, data);
          }
          if (data) send({ type: "track", data: { ...data, url: item.remoteUrl } });
        } catch (err) {
          send({ type: "error", input: item.label, message: (err as Error).message });
        }
        finished++;
      };

      // Download slots hand each track to the analysis pool and move straight on to the next download.
      const analyses: Promise<void>[] = [];
      let nextIdx = 0;
      const downloader = async () => {
        while (nextIdx < n && !signal.aborted) {
          const item = items[nextIdx++];
          if (!fs.existsSync(item.file)) {
            send({ type: "progress", i: finished + 1, n, file: item.label, stage: "downloading" });
          }
          try {
            await ensureDownloaded(item, signal);
            analyses.push(analyze(item));
          } catch (err) {
            if (!signal.aborted) send({ type: "error", input: item.title, message: (err as Error).message });
            finished++;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, n) }, downloader));
      await Promise.all(analyses);
      send({ type: "done" });
      busy--;
      lastSeen = Date.now();
      if (!signal.aborted) controller.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-cache" } });
}

// Streams progress because a WAV export downloads every track again.
function saveStream(
  folder: string,
  tracks: ExportTrack[],
  opts: { numbered: boolean; format: ExportFormat; open: boolean },
  signal: AbortSignal,
): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      busy++;
      const send = (e: SaveEvent) => {
        if (!signal.aborted) controller.enqueue(enc.encode(JSON.stringify(e) + "\n"));
      };
      try {
        const res = await savePlaylist(folder, tracks, opts, signal, (done, n) => send({ type: "progress", done, n }));
        const opener = { win32: "explorer.exe", darwin: "open" }[process.platform as string];
        if (opts.open && !signal.aborted && opener) Bun.spawn([opener, res.dir]);
        send({ type: "saved", ...res });
      } catch (err) {
        send({ type: "error", message: (err as Error).message });
      }
      busy--;
      lastSeen = Date.now();
      if (!signal.aborted) controller.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-cache" } });
}

const server = Bun.serve({
  port: PORT,
  // The app is for this computer only, not everyone on the same Wi-Fi.
  hostname: DESKTOP ? "127.0.0.1" : undefined,
  idleTimeout: 0,
  development: process.env.NODE_ENV !== "production",
  routes: {
    "/": index,
    "/api/ping": () => {
      lastSeen = Date.now();
      return Response.json({ app: "music-lens", desktop: DESKTOP, platform: process.platform });
    },
    "/api/quit": {
      POST: (req) => {
        if (!DESKTOP || foreignRequest(req)) return forbidden();
        setTimeout(() => process.exit(0), 200);
        return Response.json({ ok: true });
      },
    },
    "/api/analyze": {
      POST: async (req) => {
        if (foreignRequest(req)) return forbidden();
        const body = (await req.json().catch(() => null)) as { inputs?: unknown } | null;
        const inputs = Array.isArray(body?.inputs)
          ? body.inputs.filter((x): x is string => typeof x === "string").map((s) => s.trim()).filter(Boolean)
          : [];
        if (!inputs.length) return Response.json({ error: "inputs must be a non-empty string array" }, { status: 400 });
        return analyzeStream(inputs, req.signal);
      },
    },
    "/api/save-playlist": {
      POST: async (req) => {
        if (foreignRequest(req)) return forbidden();
        const body = (await req.json().catch(() => null)) as { name?: unknown; tracks?: unknown; numbered?: unknown; format?: unknown; open?: unknown } | null;
        const tracks = Array.isArray(body?.tracks)
          ? body.tracks
              .map((t: any) => ({ file: str(t?.file) && String(t.file), title: str(t?.title), artist: str(t?.artist), url: str(t?.url) }))
              .filter((t) => t.file)
          : [];
        const folder = typeof body?.name === "string" ? safeName(body.name) : "";
        if (!folder || !tracks.length) {
          return Response.json({ error: "name and a non-empty tracks list are required" }, { status: 400 });
        }
        return saveStream(folder, tracks, {
          numbered: body?.numbered === true,
          format: body?.format === "wav" ? "wav" : "original",
          open: body?.open !== false,
        }, req.signal);
      },
    },
  },
});

if (DESKTOP) {
  const every = Math.min(15_000, IDLE_QUIT_MS / 2);
  let lastTick = Date.now();
  setInterval(() => {
    const now = Date.now();
    // After the computer sleeps, give an open page the chance to check in before judging it gone.
    if (now - lastTick > every + 45_000) lastSeen = now;
    lastTick = now;
    if (!busy && now - lastSeen > IDLE_QUIT_MS) process.exit(0);
  }, every);
}

console.log(`Music Lens running at ${server.url} (${DOWNLOAD_CONCURRENCY} parallel downloads, ${ANALYZER_COUNT} analyzers)`);
