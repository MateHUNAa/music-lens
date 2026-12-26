"""Builds the Music Lens apps on Windows: python scripts/build.py [mac-arm] [mac-intel] [windows]

Output: one zip per platform in dist/release. Everything an app needs is inside, so the person
running it installs nothing. Downloads are kept in .cache/build; delete that folder to pick up
newer versions of the bundled programs.
"""

import hashlib
import io
import os
import shutil
import struct
import subprocess
import sys
import time
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / ".cache" / "build"
STAGE = ROOT / "dist" / "stage"
OUT = ROOT / "dist" / "release"
# A release is built from a tag such as v1.2.0; anything else counts as 1.0.0.
TAG = os.environ.get("VERSION", "")
VERSION = TAG[1:] if TAG.startswith("v") else "1.0.0"

CHIPS = {
    "Apple-Silicon": {"bun": "bun-darwin-aarch64", "target": "bun-darwin-arm64", "deno": "aarch64", "ffmpeg": "arm64", "cpu": 0x0100000C},
    "Intel": {"bun": "bun-darwin-x64", "target": "bun-darwin-x64", "deno": "x86_64", "ffmpeg": "amd64", "cpu": 0x01000007},
}
RCODESIGN = "apple-codesign-0.29.0-x86_64-pc-windows-msvc"

MAC_README = """MUSIC LENS

1. Drag "Music Lens" into your Applications folder.
2. Double-click it. The first time, your Mac will say it can't check the app. Click "Done".
3. Open System Settings > Privacy & Security, scroll down and click "Open Anyway" next to Music Lens.
4. Double-click Music Lens again. It opens in your web browser.

After that, just double-click it.

- The first start takes a little longer than usual.
- Your music is saved in your Music folder, under "Music Lens". Saved playlists are in "playlists".
- To close it, click "Quit Music Lens" at the top of the page. It also closes itself
  about ten minutes after you close the page.
- You need an internet connection for YouTube and SoundCloud links.
"""

WINDOWS_README = """MUSIC LENS

1. Right-click the downloaded zip and choose "Extract All". It won't work from inside the zip.
2. Open the "Music Lens" folder and double-click "Music Lens".
3. The first time, Windows may say it protected your PC. Click "More info", then "Run anyway".

It opens in your web browser. After that, just double-click it.

- The first start takes a little longer than usual.
- Your music is saved in your Music folder, under "Music Lens". Saved playlists are in "playlists".
- To close it, click "Quit Music Lens" at the top of the page. It also closes itself
  about ten minutes after you close the page.
- You need an internet connection for YouTube and SoundCloud links.
"""


def fetch(url: str) -> tuple[bytes, str]:
    request = urllib.request.Request(url, headers={"User-Agent": "music-lens-build"})
    with urllib.request.urlopen(request, timeout=600) as response:
        return response.read(), response.geturl()


def download(name: str, url: str, checksum_url=None) -> bytes:
    """Downloads once into its own folder and checks the publisher's SHA-256."""
    target = CACHE / name / url.rsplit("/", 1)[1]
    if target.exists():
        return target.read_bytes()
    print(f"downloading {name}")
    data, final_url = fetch(url)
    listed = fetch(checksum_url(final_url))[0]
    # Some publishers write their checksum files with PowerShell, which uses UTF-16.
    sums = listed.decode("utf-16" if listed[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8-sig")
    digest = hashlib.sha256(data).hexdigest()
    if digest not in sums.lower():
        sys.exit(f"checksum mismatch for {name} ({final_url})")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
    return data


def member(archive: bytes, filename: str) -> bytes:
    with zipfile.ZipFile(io.BytesIO(archive)) as z:
        return z.read(next(n for n in z.namelist() if n.rsplit("/", 1)[-1] == filename))


def mac_tools(chip: dict) -> dict[str, bytes]:
    github = "https://github.com"
    deno_url = f"{github}/denoland/deno/releases/latest/download/deno-{chip['deno']}-apple-darwin.zip"
    found = {
        "yt-dlp": download(
            "yt-dlp",
            f"{github}/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos",
            lambda _: f"{github}/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS",
        ),
        "deno": member(download(f"deno-{chip['deno']}", deno_url, lambda _: deno_url + ".sha256sum"), "deno"),
    }
    for tool in ("ffmpeg", "ffprobe"):
        url = f"https://ffmpeg.martin-riedl.de/redirect/latest/macos/{chip['ffmpeg']}/release/{tool}.zip"
        found[tool] = member(download(f"{tool}-{chip['ffmpeg']}", url, lambda final: final + ".sha256"), tool)
    return found


def windows_tools() -> dict[str, bytes]:
    github = "https://github.com"
    deno_url = f"{github}/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip"
    ffmpeg_url = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
    ffmpeg = download("ffmpeg-windows", ffmpeg_url, lambda _: ffmpeg_url + ".sha256")
    return {
        "yt-dlp.exe": download(
            "yt-dlp-windows",
            f"{github}/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe",
            lambda _: f"{github}/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS",
        ),
        "deno.exe": member(download("deno-windows", deno_url, lambda _: deno_url + ".sha256sum"), "deno.exe"),
        "ffmpeg.exe": member(ffmpeg, "ffmpeg.exe"),
        "ffprobe.exe": member(ffmpeg, "ffprobe.exe"),
    }


def rcodesign() -> Path:
    url = f"https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign/0.29.0/{RCODESIGN}.zip"
    archive = download("rcodesign", url, lambda _: url + ".sha256")
    exe = CACHE / "rcodesign" / "rcodesign.exe"
    if not exe.exists():
        exe.write_bytes(member(archive, "rcodesign.exe"))
    return exe


def bun_runtime(name: str) -> Path:
    """The Mac build of this PC's Bun version. Bun's own download of it fails on Windows."""
    version = subprocess.run(["bun", "--version"], capture_output=True, text=True, check=True).stdout.strip()
    release = f"https://github.com/oven-sh/bun/releases/download/bun-v{version}"
    folder = f"{name}-{version}"
    archive = download(folder, f"{release}/{name}.zip", lambda _: f"{release}/SHASUMS256.txt")
    exe = CACHE / folder / "bun"
    if not exe.exists():
        exe.write_bytes(member(archive, "bun"))
    return exe


def check_signature(data: bytes, cpu: int, what: str, jit: bool = False) -> None:
    """A Mac kills a program whose signature doesn't match its bytes, so recompute every page hash."""
    if data[:4] == b"\xca\xfe\xba\xbe":  # universal binary: check the slice for this chip
        for i in range(struct.unpack(">I", data[4:8])[0]):
            kind, _, offset, size, _ = struct.unpack(">5I", data[8 + i * 20 : 28 + i * 20])
            if kind == cpu:
                return check_signature(data[offset : offset + size], cpu, what, jit)
        sys.exit(f"{what}: no code for this chip")
    magic, kind, _, _, commands = struct.unpack("<5I", data[:20])
    if magic != 0xFEEDFACF or kind != cpu:
        sys.exit(f"{what}: not a Mac program for this chip")
    offset, signature = 32, None
    for _ in range(commands):
        command, size = struct.unpack("<2I", data[offset : offset + 8])
        if command == 0x1D:  # LC_CODE_SIGNATURE
            signature = struct.unpack("<2I", data[offset + 8 : offset + 16])
        offset += size
    if not signature:
        sys.exit(f"{what}: unsigned")
    blob = data[signature[0] : signature[0] + signature[1]]
    checked = 0
    for i in range(struct.unpack(">I", blob[8:12])[0]):
        where = struct.unpack(">I", blob[16 + i * 8 : 20 + i * 8])[0]
        if blob[where : where + 4] != b"\xfa\xde\x0c\x02":  # CodeDirectory
            continue
        fields = struct.unpack(">9I4B", blob[where : where + 40])
        hashes, slots, limit = fields[4], fields[7], fields[8]
        width, hash_type, page = fields[9], fields[10], 1 << fields[12]
        # Bun generates code as it runs. A "hardened" signature forbids that unless it grants allow-jit.
        if jit and fields[3] & 0x10000 and b"com.apple.security.cs.allow-jit" not in blob:
            sys.exit(f"{what}: hardened signature without permission to run")
        algorithm = {1: hashlib.sha1, 2: hashlib.sha256}[hash_type]
        for n in range(slots):
            expected = blob[where + hashes + n * width : where + hashes + (n + 1) * width]
            actual = algorithm(data[n * page : min((n + 1) * page, limit)]).digest()[:width]
            if actual != expected:
                sys.exit(f"{what}: signature does not match at page {n}")
        checked += 1
    if not checked:
        sys.exit(f"{what}: signature has no page hashes")


def icns(png: bytes) -> bytes:
    entry = b"ic10" + struct.pack(">I", len(png) + 8) + png
    return b"icns" + struct.pack(">I", len(entry) + 8) + entry


def plist() -> str:
    keys = {
        "CFBundleName": "Music Lens",
        "CFBundleDisplayName": "Music Lens",
        "CFBundleIdentifier": "local.musiclens.app",
        "CFBundleExecutable": "MusicLens",
        "CFBundleIconFile": "icon",
        "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": VERSION,
        "CFBundleVersion": "1",
        "LSMinimumSystemVersion": "13.0",
    }
    body = "".join(f"  <key>{k}</key><string>{v}</string>\n" for k, v in keys.items())
    # LSUIElement: no Dock icon, because the window is the browser tab.
    body += "  <key>LSUIElement</key><true/>\n"
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
        f'<plist version="1.0">\n<dict>\n{body}</dict>\n</plist>\n'
    )


def zip_for_mac(folder: Path, destination: Path, executables: set[Path]) -> None:
    """Windows zip tools drop Unix permissions, without which the Mac can't run the app."""
    with zipfile.ZipFile(destination, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for path in sorted(folder.rglob("*")):
            name = path.relative_to(folder).as_posix() + ("/" if path.is_dir() else "")
            info = zipfile.ZipInfo(name, time.localtime()[:6])
            info.create_system = 3  # Unix
            if path.is_dir():
                info.external_attr = (0o40755 << 16) | 0x10
                z.writestr(info, b"")
            else:
                info.external_attr = (0o100755 if path in executables else 0o100644) << 16
                info.compress_type = zipfile.ZIP_DEFLATED
                z.writestr(info, path.read_bytes(), compresslevel=9)


def compile_app(program: Path, *options: str) -> None:
    subprocess.run(
        ["bun", "build", "--compile", "--minify", *options,
         "./lens/desktop.ts", "./lens/analyze-worker.ts", "--outfile", str(program)],
        cwd=ROOT, check=True,
    )


def report(destination: Path) -> None:
    print(f"{destination}  {destination.stat().st_size / 1e6:.0f} MB")


def build_windows() -> None:
    print("== Windows")
    stage = STAGE / "Windows"
    shutil.rmtree(stage, ignore_errors=True)
    app = stage / "Music Lens"
    bin_dir = app / "resources" / "bin"
    bin_dir.mkdir(parents=True)
    compile_app(app / "Music Lens.exe", "--windows-hide-console", "--windows-icon=lens/app-icon.ico")
    for name, data in windows_tools().items():
        (bin_dir / name).write_bytes(data)
    (app / "resources" / "build.txt").write_text(f"{time.time_ns()}\n", newline="\n")
    (app / "READ ME FIRST.txt").write_text(WINDOWS_README, encoding="utf-8", newline="\r\n")
    destination = OUT / "Music-Lens-Windows.zip"
    with zipfile.ZipFile(destination, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for path in sorted(stage.rglob("*")):
            if path.is_file():
                z.write(path, path.relative_to(stage).as_posix())
    report(destination)


def build_mac(label: str, chip: dict, signer: Path) -> None:
    print(f"== Mac, {label}")
    stage = STAGE / label
    shutil.rmtree(stage, ignore_errors=True)
    app = stage / "Music Lens.app"
    contents = app / "Contents"
    program = contents / "MacOS" / "MusicLens"
    bin_dir = contents / "Resources" / "bin"
    bin_dir.mkdir(parents=True)
    program.parent.mkdir(parents=True)

    compile_app(program, f"--target={chip['target']}", f"--compile-executable-path={bun_runtime(chip['bun'])}")
    helpers = mac_tools(chip)
    for name, data in helpers.items():
        (bin_dir / name).write_bytes(data)
    (contents / "Info.plist").write_text(plist(), encoding="utf-8", newline="\n")
    (contents / "Resources" / "icon.icns").write_bytes(icns((ROOT / "lens" / "app-icon.png").read_bytes()))
    # Tells the app to reinstall its helpers after an update.
    (contents / "Resources" / "build.txt").write_text(f"{time.time_ns()}\n", newline="\n")

    # Ad-hoc signature: free, and enough for a Mac to run it. The helpers keep their publishers' own.
    subprocess.run([str(signer), "sign", "--exclude", "Contents/Resources/bin/**", str(app)], check=True)
    check_signature(program.read_bytes(), chip["cpu"], "MusicLens", jit=True)
    for name in helpers:
        data = (bin_dir / name).read_bytes()
        if data != helpers[name]:
            sys.exit(f"{name} was changed while signing")
        check_signature(data, chip["cpu"], name)
    print("signatures match")

    (stage / "READ ME FIRST.txt").write_text(MAC_README, encoding="utf-8", newline="\n")
    destination = OUT / f"Music-Lens-Mac-{label}.zip"
    zip_for_mac(stage, destination, {program, *(bin_dir / name for name in helpers)})
    report(destination)


if __name__ == "__main__":
    wanted = sys.argv[1:] or ["mac-arm", "mac-intel", "windows"]
    unknown = set(wanted) - {"mac-arm", "mac-intel", "windows"}
    if unknown:
        sys.exit(f"unknown platform: {', '.join(unknown)}")
    OUT.mkdir(parents=True, exist_ok=True)
    for platform, label in (("mac-arm", "Apple-Silicon"), ("mac-intel", "Intel")):
        if platform in wanted:
            build_mac(label, CHIPS[label], rcodesign())
    if "windows" in wanted:
        build_windows()
