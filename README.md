# SV Royale

*Cafe | Patisserie | Desserts | Bakery*: a calm, private family recipe library for **your own** cookbook PDFs.
Search recipes across every book, check them against the page, change the amounts, and watch recipe videos.
(The code folder and repository are still called `bake-reader`.)

- **Home page** with the SV Royale logo, a search box for every recipe in every book, and shortcuts: browse all recipes, continue reading, my books, checked recipes, add books, settings.
- **Recipe search across all books**: each result shows the recipe with its book in brackets, e.g. “Hard Rolls (Professional Baking) p. 126”, plus difficulty, ✓ checked and ▶ video. Filter by book or difficulty. Tapping a result opens that book at the recipe with its card on top. The first search builds the recipe list of any book that was never opened (once; then it's instant).
- **Comments** at the end of each recipe's Video page: add, edit or delete your own notes (e.g. “used less sugar”). Saved on this device per recipe; text you're typing is kept as a draft until you save it.

- **Library**: keep several books on a device. Add several PDFs at once, or a **ZIP of PDFs** (you see what's inside first; only PDFs are imported; exact copies are added once).
- **Recipe list first**: opening a book shows its recipe menu with a search box. Tapping a recipe opens its card (with the book page behind it); the card's tabs are **Recipe → Video → Check against the book**. The list comes from the book's own recipe index when it has one, otherwise it's found page by page. You can also add a recipe by hand from any page (needed for scanned books).
- **Change the amount**: before a video plays, a “How much do you want to make?” page lets you pick ½×, 1×, 1½×, 2×, 3× or any multiplier, or say how much of one ingredient you want (e.g. 1000 g of flour instead of 625 g), or how many servings. It shows the book's amounts beside yours, and the video uses yours (marked “AMOUNTS 1.6×” on screen). Amounts stay in the book's own units (grams stay grams; ounces past a pound become lb + oz) and are rounded to kitchen-friendly sizes; baker's percentages don't change. Amounts written inside method steps, times, temperatures and pan sizes are not changed, and the app says so.
- **Tappable page references**: every “p. 118” or “pages 141–142” opens beside the recipe.
- **Recipe cards**: title, book and page, yield and times (or “not stated”), ingredients, method, notes, and a **difficulty estimate** with its working shown.
- **Check against the book**: the page image sits next to an editable copy of the recipe. Tap a field to see where it came from on the page. Fractions, ranges, decimals, temperatures and times are flagged. Nothing is ever filled in, converted or “corrected” for you. Every row must be ticked before a recipe is confirmed. The first reading and every later change are kept.
- **Recipe videos**, only for confirmed recipes and only when you ask: chapters, captions and transcript, full recipe beside the player, optional gentle music with its own volume, speed, picture-in-picture, fullscreen and download. - **Stop-motion preview, free and instant, no setup**: any recipe plays straight away as a paper-cutout animation drawn on the device (8 drawings a second, with a hand-made wobble). Ingredients pop onto the counter as they're listed, and each step shows its action (stirring, whisking, kneading, rolling, chopping, frying, simmering, baking, rising, pouring, serving), chosen from the step's own words. Play/pause, seek, chapters, transcript, speed, music, full screen. Unchecked recipes play too, clearly marked “unchecked draft”. It can also be saved as a video file.
- Search inside books (one or all), contents, go-to-page, zoom, Light / Dark / Auto, works on phones, tablets and desktops, installable, reads offline.

## Privacy

- The site contains **no book content**. Books, checked recipes and videos are stored only in that browser's IndexedDB on that device. **Each phone or computer has its own library**; nothing syncs.
- Reading, checking recipes, difficulty and stop-motion previews never send anything anywhere.
- Making a real video sends **only** the checked recipe's title, ingredient names and method-step text (as scene descriptions) to **your own video server**, which forwards them to the video service you configured. You're asked first (once per service), and you can turn that off in Settings. The PDF, page images and ingredient quantities are never sent.
- No accounts, analytics or tracking.

## Architecture

Plain JavaScript modules; no build step and no runtime dependencies.

| File | What it does |
|---|---|
| `index.html`, `style.css`, `app.js` | Reader: library, viewer, recipe list, search, references, appearance |
| `parse.js` | Text lines, page references, recipe-index parsing |
| `recipe-extract.js` | Reads one recipe from its page(s) into a draft with page/region provenance and review flags; finds recipe titles in books without an index; measures text coverage |
| `difficulty.js` | Difficulty rules (thresholds and weights in one place) and scoring |
| `home.js` | Home page and the recipe search across all books |
| `logo.jpg` | The SV Royale logo |
| `kitchen.js` | Recipe card, check-against-the-book, difficulty filters, video jobs, player, settings, ZIP import, starter suggestions |
| `video-maker.js` | Storyboard from the confirmed recipe, audit, in-browser compositing with typeset captions, live preview player, quality review, WebVTT |
| `scale.js` | Scales ingredient amounts and yield in the book's own units |
| `stopmotion.js` | The paper-cutout kitchen: picks a picture for each ingredient and step from its words, and draws stop-motion frames |
| `zip-import.js` | Reads ZIP archives in the browser (built-in `DecompressionStream`), SHA-256 |
| `store.js` | IndexedDB schema and migrations |
| `sw.js`, `manifest.webmanifest` | Offline support (app files only) and install |
| `server/` | Optional video server (Node 20+, no dependencies) |
| `vendor/` | [PDF.js](https://mozilla.github.io/pdf.js/) 4.10.38 (Apache-2.0, see `vendor/PDFJS-LICENSE`) |

### How a video is made

1. The confirmed recipe becomes a **storyboard**: an opening card, ingredient cards (up to five ingredients each), one scene per method step, a notes scene and a closing scene. Every scene records which ingredient or step IDs it covers, and an audit checks that nothing is missing or altered.
2. With a video service, your server asks it for one **picture-only** clip per scene, with a fixed style description that asks for no text in the picture.
3. The browser lays the clips end to end and **typesets every caption from the confirmed recipe** (quantities, temperatures, times, step text) with normal fonts, recording at 1920×1080, 24 fps. It records in real time, so keep the page open and visible.
4. A **quality review** runs: every step and ingredient has a scene, captions match the recipe exactly, chapters use the recorded times, and the file opens and has the right length. A video that fails is saved but marked “needs review”.
5. Finished clips are saved on the device as they arrive, so a retry never pays twice. Nothing is retried automatically.

### Difficulty (an estimate)

| Factor | Low (1) | Medium (2) | High (3) | Weight |
|---|---:|---:|---:|---:|
| Distinct ingredients | 1–7 | 8–14 | 15+ | 35% |
| Stated total time | ≤ 30 min | 31–90 min | > 90 min | 25% |
| Procedure steps | 1–5 | 6–10 | 11+ | 40% |

The score is `((weighted − 1) / 2) × 100`: Easy 0–33, Moderate 34–66, Challenging 67–100.
A factor the book doesn't state is left out (never treated as zero), the other weights are rescaled, and the rating is marked **provisional** (\*). If only prep and cook times are given, their sum is used and the card says so. Ranges use the upper end. Ratings from unchecked recipes are also marked \*. Change the rules in `difficulty.js`.

### Storage (IndexedDB `bake-reader`)

| Version | Stores |
|---|---|
| 1 | `kv`: library list, book PDFs (`book:<id>`), recipe list cache (`recipes:<fp>`), search text cache, hand-added recipes (`custom:<fp>`), comments (`comments:<book key>|<recipe id>`), job markers |
| 2 | `recipes`, `videos`, `clips`, each keyed `<book key>|<recipe id>` with an index on the book key |

Upgrades only add stores; nothing is deleted. The book key is the PDF's fingerprint, or `sha:` plus its content hash when two different files share a fingerprint, so similarly named recipes in different books never mix. Removing a book keeps its checked recipes and videos (delete videos in Settings). Settings shows storage use and lets you delete single videos or all videos and clips without touching books. Only small settings live in localStorage.

## Running it

### Reading only (no server needed)

Any static web host works. The live copy is GitHub Pages. For local testing:

```bash
python3 -m http.server 8000
```

then open http://localhost:8000. Opening `index.html` as a file won't work.

### Tests

```bash
npm test
```

```bash
npm run check
```

### Video server

Needed only for real videos. It keeps the video service's API key on the server; the browser never sees it.

1. Copy `.env.example` to `.env` and fill it in. Never commit `.env`; it's already in `.gitignore`.
   - `FAMILY_ACCESS_CODE`: a long secret phrase. The family types it once per device in **Settings**. Five wrong tries lock an address out for 10 minutes.
   - `ALLOWED_ORIGINS`: where the app is served from, e.g. `https://your-name.github.io`.
   - `VIDEO_PROVIDER=veo` and `GEMINI_API_KEY`: Google Veo through the Gemini API. Check `VEO_MODEL`, the request format in `server/providers/veo.mjs` and pricing against Google's current documentation; this adapter could not be tested without a key.
   - `VIDEO_COST_PER_SECOND_USD`: your provider's current price, for estimates. Without it, the app says the cost is unknown and asks you to accept that.
   - `MAX_SPEND_PER_VIDEO_USD`, `MONTHLY_SPEND_LIMIT_USD`: optional hard limits (need the price). A per-device limit can also be set in Settings.
2. Start it:

   ```bash
   npm start
   ```

3. In SV Royale on each device: **Settings → Video server**, enter the server's https address and the family code, then **Test connection**.

To try everything on one computer, `npm run dev` also serves the app at http://localhost:8787.

**Deploying for phones.** Phones need an **https** address; `localhost` on a computer is not reachable from a phone. Run `server/` on any Node host with HTTPS (for example Render, Fly.io, Railway, Google Cloud Run or a small VPS behind Caddy). Set the environment variables there, set `DATA_DIR` to persistent storage, and put that host's address in Settings. Access is restricted by the family code plus `ALLOWED_ORIGINS`. Keep the code private and change it if it leaks. The server stores clips only until the browser has downloaded them (at most a day).

**Adding another video service.** Write a module with the shape described in `server/providers/index.mjs` (`start`, `poll`, `download`, plus model and quality fields) and register it there. The app needs no changes.

## Installing on a phone

Open the https address in Safari (iPhone/iPad: Share → Add to Home Screen) or Chrome (Android: menu → Install app). Then add books from the phone's own files. Reading and saved videos work offline; making a new video needs a connection.

## Supported formats and known limits

- PDFs, and ZIP files containing PDFs (not ZIP64, encrypted or nested archives).
- Recipe reading is a **draft**. Layouts vary a lot between books, so every recipe must be checked against the page before a video can be made.
- **Scanned pages have no text.** There is no built-in OCR yet, so recipes on scanned pages are typed in by hand on the check screen, next to the page image. Nothing is sent anywhere for recognition.
- Videos are recorded in real time in the browser (WebM on Chrome, Edge and Firefox; MP4 on Safari 16.4+). The tab must stay visible; it pauses while hidden.
- Video files are roughly 15–45 MB per minute. Browser storage is limited, especially on iPhone; Settings shows how much is used.
