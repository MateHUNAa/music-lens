# Music Lens

Paste a YouTube or SoundCloud playlist, or a folder of songs, and see the BPM, key (with Camelot code) and mood of every track. Save the set as a folder of MP3 or WAV files.

It runs on your own computer and opens in your web browser.

## Download

| Your computer | Download |
|---|---|
| Mac with an Apple chip (M1, M2, M3…) | [Music-Lens-Mac-Apple-Silicon.zip](https://github.com/MateHUNAa/music-lens/releases/latest/download/Music-Lens-Mac-Apple-Silicon.zip) |
| Mac with an Intel processor | [Music-Lens-Mac-Intel.zip](https://github.com/MateHUNAa/music-lens/releases/latest/download/Music-Lens-Mac-Intel.zip) |
| Windows 10 or 11 | [Music-Lens-Windows.zip](https://github.com/MateHUNAa/music-lens/releases/latest/download/Music-Lens-Windows.zip) |

Nothing else needs installing. On a Mac (macOS 13 or newer), unzip, drag the app into Applications and open it. On Windows, use "Extract All" and open `Music Lens.exe`.

The apps aren't signed with a paid developer certificate, so the first launch is blocked with a warning. On a Mac, open System Settings → Privacy & Security and click **Open Anyway**. On Windows, click **More info**, then **Run anyway**.

Only download music you have the right to. A WAV made from YouTube or SoundCloud keeps the quality of their compressed stream; it doesn't become lossless.

## Run from source

Needs [Bun](https://bun.sh), [yt-dlp](https://github.com/yt-dlp/yt-dlp), [FFmpeg](https://ffmpeg.org) and [Deno](https://deno.com).

```bash
bun install
bun run lens        # http://localhost:3000
```

## Build and release

`bun run build:app` builds all three apps into `dist/release` (on Windows, with Python).

Pushing a tag such as `v1.0.1` builds the apps on GitHub, opens each one on Apple Silicon, Intel Mac and Windows, and publishes them as a release if all three pass.

## What's bundled in the apps

[yt-dlp](https://github.com/yt-dlp/yt-dlp) (Unlicense), [Deno](https://github.com/denoland/deno) (MIT) and [FFmpeg](https://ffmpeg.org) (GPL; [source](https://ffmpeg.org/download.html)). The FFmpeg builds come from [Martin Riedl](https://ffmpeg.martin-riedl.de) (Mac) and [gyan.dev](https://www.gyan.dev/ffmpeg/builds/) (Windows). Audio analysis uses [essentia.js](https://github.com/MTG/essentia.js) (AGPL-3.0).

The `scripts/phone-dedupe` tool and the older `backend` / `exntension` experiments are not part of the apps.

## License

[AGPL-3.0](LICENSE).
