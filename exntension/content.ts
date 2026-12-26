
function getNowPlaying() {
    const titleEl = document.querySelector<HTMLElement>(".middle-controls .title")
    const artistEl = document.querySelector<HTMLElement>(".middle-controls .byline a")
    const imgEl = document.querySelector<HTMLImageElement>(".middle-controls img.image")


    const title = titleEl?.innerText || null
    const artist = artistEl?.innerText || null
    const thumbnail = imgEl?.src || null

    if (title && artist) {
        const payload = { title, artist, thumbnail }
        console.log("Now Playing:", payload)

        fetch("http://localhost:5000/now-playing", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        }).catch((err) => console.error("Error while seing now playing:", err))
    }

}

setInterval(getNowPlaying, 5000)