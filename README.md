# Bake Reader

A small web app for reading **your own** cookbook PDF in the browser:

- **Recipe list** built from the book's own recipe index — tap a recipe to jump to it (its title flashes).
- **Tappable page references** — every “p. 118”, “pp. 120–121” or “see pages 141–142” opens that page *beside* the recipe, so you never lose your place.
- **Full-text search**, table of contents, go-to-page, back button, zoom.
- **Library**: keep several books on a device, switch between them, search across all of them, remove ones you no longer need.
- **Light, Dark or Auto** appearance (Auto follows the device), with optional dark book pages for night reading.
- Works on phone, tablet and desktop; can be added to the home screen and works offline after the first visit.

## Your book stays on your device

This site contains **no book content**. The first time you open it on a device you pick the PDF;
it is stored in that browser's own storage (IndexedDB) and read there. Nothing is uploaded.

## Files

- `index.html`, `style.css`, `app.js` — the app
- `parse.js` — finds text lines, page references and recipe-index entries
- `sw.js`, `manifest.webmanifest` — offline support / install
- `vendor/` — [PDF.js](https://mozilla.github.io/pdf.js/) 4.10.38 (Apache-2.0, see `vendor/PDFJS-LICENSE`)
