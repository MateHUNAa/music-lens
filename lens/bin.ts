import fs from "node:fs";
import path from "node:path";

// winget adds these to PATH, but shells started before the install don't see it yet.
function findInWinget(exe: string): string | null {
  const root = path.join(process.env.LOCALAPPDATA ?? "", "Microsoft", "WinGet", "Packages");
  if (!fs.existsSync(root)) return null;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name.toLowerCase() === exe) return p;
    }
  }
  return null;
}

function resolveBin(name: string): string {
  // The packaged app ships its own copies.
  const bundled = process.env.LENS_BIN_DIR;
  if (bundled) return path.join(bundled, process.platform === "win32" ? `${name}.exe` : name);
  const found = Bun.which(name) ?? findInWinget(`${name}.exe`);
  if (!found) throw new Error(`${name} not found. Install it (winget install yt-dlp.yt-dlp) and restart the shell.`);
  return found;
}

export const YTDLP = resolveBin("yt-dlp");
export const FFMPEG = resolveBin("ffmpeg");
export const FFPROBE = resolveBin("ffprobe");
