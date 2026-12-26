
import express, { Request, Response } from 'express';
import { spawn } from "child_process";
import fs from "fs"
import path from "path"
import fetch from "node-fetch"
import NodeID3 from 'node-id3';
import cors from "cors"

const app = express();
app.use(cors({
    origin: "*"
}))


const DOWNLOAD_DIR = path.join(__dirname, "..", "downloads")
if (!fs.existsSync(DOWNLOAD_DIR)) fs.mkdirSync(DOWNLOAD_DIR);


async function downloadImage(url: string, filepath: string): Promise<string> {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`Failed to download image: ${res.statusText}`);

    const buffer = Buffer.from(await res.arrayBuffer())
    fs.writeFileSync(filepath, buffer)
    return filepath
}


app.post("/now-playing", async (req: Request, res: Response) => {
    const { title, artist, thumbnail } = req.body

    if (!title || !artist) {
        return res.status(400).json({ error: "Title and artist are required" })
    }

    const query = `${artist} - ${title}`
    console.log(`🎵 Now playing -> ${query}`)

    const outputTempalte = path.join(DOWNLOAD_DIR, `%(title)s.%(ext)s`)

    const ytdlp = spawn("yt-dlp", [
        "-x", "--audio-format", "mp3",
        "-o", outputTempalte,
        `ytsearch1:${query}`
    ])

    ytdlp.stdout.on("data", (data) => console.error(`yt-dlp: ${data}`))

    ytdlp.on("close", async (code) => {
        if (code !== 0) {
            console.error(`yt-dlp process exited with code ${code}`);
        }

        console.log(`✅ Downloaded: ${query}`)

        const files = fs.readdirSync(DOWNLOAD_DIR)
            .filter(f => f.endsWith(".mp3"))
            .map(f => ({
                f, time: fs.statSync(path.join(DOWNLOAD_DIR, f)).mtime.getTime()
            }))
            .sort((a, b) => b.time - a.time)

        if (files.length > 0) {
            const latestFile = path.join(DOWNLOAD_DIR, files[0].f)
            console.log(`ℹ️ Latest file: ${latestFile}`)

            const tags: NodeID3.Tags = {
                title,
                artist
            }

            if (thumbnail) {
                try {
                    const imgPath = path.join(DOWNLOAD_DIR, "cover.jpg")
                    await downloadImage(thumbnail, imgPath)
                    tags.image = imgPath
                } catch (err) {
                    console.error("Failed to download thumbnail:", err)
                }
            }

            NodeID3.update(tags, latestFile)
        } else {
            console.error("No mp3 files found in download directory")
        }
    })

    res.json({ status: "Downloading", query })

})

app.listen(5000, () => {
    console.log("Server listening on http://localhost:5000")
});