"""Opens a packaged Music Lens the way a user would, and uses it: python scripts/smoke_test.py <release.zip>

The LENS_* environment variables the app understands can point it at throwaway folders.
"""

import json
import os
import struct
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile
from pathlib import Path

MAC = sys.platform == "darwin"
PORT = int(os.environ.get("LENS_PORT", "47821"))
ADDRESS = f"http://127.0.0.1:{PORT}"
HOME = Path.home()
APP_DATA = HOME / "Library" / "Application Support" if MAC else Path(os.environ.get("LOCALAPPDATA", ""))
SUPPORT = Path(os.environ.get("LENS_SUPPORT_DIR") or APP_DATA / "Music Lens")
DATA = Path(os.environ.get("LENS_DATA_DIR") or HOME / "Music" / "Music Lens")
EXE = "" if MAC else ".exe"


def request(path: str, body=None, timeout=300) -> bytes:
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(ADDRESS + path, data=data, headers={"Content-Type": "application/json"})
    if path == "/api/quit":
        req.method = "POST"
    with urllib.request.urlopen(req, timeout=timeout) as response:
        return response.read()


def events(path: str, body: dict) -> list[dict]:
    return [json.loads(line) for line in request(path, body).decode().splitlines() if line]


def running() -> bool:
    try:
        return json.loads(request("/api/ping", timeout=2))["app"] == "music-lens"
    except OSError:
        return False


def check(condition: bool, what: str) -> None:
    print(("ok   " if condition else "FAIL ") + what, flush=True)
    if not condition:
        raise SystemExit(1)


def open_app(folder: Path) -> None:
    if MAC:
        # "open" goes through the same system service as a double-click in Finder.
        subprocess.run(["open", "-n", str(folder / "Music Lens.app")], check=True)
    else:
        subprocess.run([str(folder / "Music Lens" / "Music Lens.exe")], check=True, timeout=180)


def main(archive: Path) -> None:
    folder = Path(tempfile.mkdtemp(prefix="lens-smoke-"))
    if MAC:
        # ditto unpacks like Finder does, keeping the permissions that make the app runnable.
        subprocess.run(["ditto", "-x", "-k", str(archive), str(folder)], check=True)
        verified = subprocess.run(["codesign", "--verify", "--deep", "--strict", "--verbose=2", str(folder / "Music Lens.app")])
        check(verified.returncode == 0, "macOS accepts the app's signature")
    else:
        with zipfile.ZipFile(archive) as z:
            z.extractall(folder)

    check(not running(), "nothing else is using the port")
    try:
        open_app(folder)
        for _ in range(240):
            if running():
                break
            time.sleep(0.5)
        check(running(), "opening the app starts it")

        page = request("/").decode()
        check("Music Lens" in page, "the page loads")
        script = page.split('src="')[1].split('"')[0]
        check(b"save-playlist" in request("/" + script.lstrip("./")), "the page's script loads")

        for tool in ("yt-dlp", "deno", "ffmpeg", "ffprobe"):
            flag = "-version" if tool.startswith("ff") else "--version"
            result = subprocess.run([str(SUPPORT / "bin" / (tool + EXE)), flag], capture_output=True, timeout=300)
            check(result.returncode == 0, f"bundled {tool} runs")

        songs = Path(tempfile.mkdtemp(prefix="lens-songs-"))
        subprocess.run(
            [str(SUPPORT / "bin" / ("ffmpeg" + EXE)), "-v", "error", "-f", "lavfi",
             "-i", "sine=frequency=440:duration=20", "-af", "tremolo=f=2.1:d=1", str(songs / "Smoke - Tone.mp3")],
            check=True,
        )
        found = events("/api/analyze", {"inputs": [str(songs)]})
        tracks = [e["data"] for e in found if e["type"] == "track"]
        errors = [e["message"] for e in found if e["type"] == "error"]
        check(len(tracks) == 1 and not errors, f"analyzes a file {errors or ''}")

        saved = events("/api/save-playlist", {
            "name": "Smoke test", "format": "wav", "numbered": True, "open": False,
            "tracks": [{"file": tracks[0]["file"], "title": "Tone", "artist": "Smoke"}],
        })[-1]
        wav = DATA / "playlists" / "Smoke test" / "01 Smoke - Tone.wav"
        header = wav.read_bytes()[:28] if wav.exists() else b""
        check(saved.get("type") == "saved" and header[:4] == b"RIFF", "saves a WAV")
        check(struct.unpack("<I", header[24:28])[0] == 44100, "the WAV is 44.1 kHz")

        # YouTube often refuses cloud servers, so this one only reports.
        video = events("/api/analyze", {"inputs": ["https://www.youtube.com/watch?v=jNQXAC9IVRw"]})
        downloaded = any(e["type"] == "track" for e in video)
        print(("ok   " if downloaded else "warn ") + "YouTube download", [e["message"] for e in video if e["type"] == "error"])

        open_app(folder)
        check(running(), "opening it again is fine")
        request("/api/quit")
        time.sleep(3)
        check(not running(), "Quit stops it")
    finally:
        try:
            request("/api/quit", timeout=2)
        except OSError:
            pass
        log = SUPPORT / "log.txt"
        print("--- log.txt")
        print(log.read_text(errors="replace") if log.exists() else "(none)")


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
