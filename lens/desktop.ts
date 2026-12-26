/**
 * Entry point of the packaged app. Opening it starts the server in the background (unless it is
 * already running) and shows the page in the browser, so there is no terminal or window to manage.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PORT = Number(process.env.LENS_PORT ?? 47821);
const ADDRESS = `http://127.0.0.1:${PORT}`;
const WINDOWS = process.platform === "win32";
const APP_DATA = WINDOWS
  ? (process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"))
  : path.join(os.homedir(), "Library", "Application Support");
const SUPPORT = process.env.LENS_SUPPORT_DIR ?? path.join(APP_DATA, "Music Lens");
const DATA = process.env.LENS_DATA_DIR ?? path.join(os.homedir(), "Music", "Music Lens");
const BIN = path.join(SUPPORT, "bin");
const LOG = path.join(SUPPORT, "log.txt");
// Mac: the program is Contents/MacOS/MusicLens and its helpers are in Contents/Resources.
// Windows: the helpers are in a "resources" folder next to the program.
const RESOURCES =
  process.env.LENS_RESOURCES ??
  path.join(path.dirname(process.execPath), ...(WINDOWS ? ["resources"] : ["..", "Resources"]));
const EXE = WINDOWS ? ".exe" : "";
const TOOLS = ["yt-dlp", "ffmpeg", "ffprobe", "deno"];

/** Helpers run from Application Support: yt-dlp updates itself, which would break the signed app. */
function installTools() {
  fs.mkdirSync(BIN, { recursive: true });
  const build = fs.readFileSync(path.join(RESOURCES, "build.txt"), "utf8");
  const stamp = path.join(BIN, "build.txt");
  const current = fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8") === build;
  for (const tool of TOOLS) {
    const dest = path.join(BIN, tool + EXE);
    if (current && fs.existsSync(dest)) continue;
    // Written under a temporary name, so an interrupted first launch never leaves half a program.
    fs.writeFileSync(`${dest}.part`, fs.readFileSync(path.join(RESOURCES, "bin", tool + EXE)), { mode: 0o755 });
    fs.renameSync(`${dest}.part`, dest);
  }
  fs.writeFileSync(stamp, build);
}

async function isRunning(): Promise<boolean> {
  try {
    const res = await fetch(`${ADDRESS}/api/ping`, { signal: AbortSignal.timeout(1000) });
    return ((await res.json()) as { app?: string }).app === "music-lens";
  } catch {
    return false;
  }
}

async function launch() {
  if (!(await isRunning())) {
    installTools();
    const log = fs.openSync(LOG, "w");
    // Windows spells it "Path", and adding a second spelling would leave it to chance which one wins.
    const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    // Detached, so the server keeps running after this launcher has exited.
    const server = spawn(process.execPath, ["--serve"], {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log, log],
      env: {
        ...process.env,
        NODE_ENV: "production",
        LENS_DESKTOP: "1",
        LENS_PORT: String(PORT),
        LENS_DATA_DIR: DATA,
        LENS_BIN_DIR: BIN,
        // Lets yt-dlp find deno, and apps opened from Finder get a nearly empty PATH.
        [pathKey]: `${BIN}${path.delimiter}${process.env[pathKey] ?? ""}`,
      },
    });
    server.unref();
    for (let tries = 0; !(await isRunning()); tries++) {
      if (server.exitCode !== null || tries > 120) throw new Error(`Details are in ${LOG}`);
      await Bun.sleep(500);
    }
  }
  if (!process.env.LENS_NO_BROWSER) {
    Bun.spawn([WINDOWS ? "explorer.exe" : "open", ADDRESS]);
  }
}

if (process.argv.includes("--serve")) {
  // YouTube changes often enough that an old yt-dlp stops working within weeks.
  if (!process.env.LENS_NO_UPDATE) {
    const ytdlp = path.join(process.env.LENS_BIN_DIR!, `yt-dlp${EXE}`);
    Bun.spawn([ytdlp, "-U"], { stdout: "inherit", stderr: "inherit", windowsHide: true });
  }
  await import("./server");
} else {
  try {
    await launch();
    process.exit(0);
  } catch (err) {
    const message = (err as Error).message;
    console.error(message);
    // There is no console to read, so the reason has to be shown in a dialog.
    if (process.platform === "darwin") {
      Bun.spawnSync(["osascript", "-e", `display alert "Music Lens couldn't start" message ${JSON.stringify(message)}`]);
    } else if (WINDOWS) {
      const show =
        "Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show($env:LENS_ERROR, 'Music Lens')";
      Bun.spawnSync(["powershell", "-NoProfile", "-Command", show], {
        env: { ...process.env, LENS_ERROR: `Music Lens couldn't start. ${message}` },
        windowsHide: true,
      });
    }
    process.exit(1);
  }
}
