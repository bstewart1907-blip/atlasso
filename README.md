# Atlasso

*Rope the world.*

A satellite-globe quiz: the globe spins to a random country, lights up its border in cyan, and you pick its name from 4 close choices.

**Play:** double-click `Play Atlasso.bat` (needs Python). It runs `tools/serve.py` (a local server that always sends fresh files) and opens http://localhost:8765. Close the black window to stop.

- Modes: Quick Round (10 countries) and Endless (3 lives). Difficulty: Easy / Medium / Hard.
- 197 countries (193 UN + Vatican, Palestine, Taiwan, Kosovo), no repeats until all have been shown.
- Keys: 1-4 answer, Space/Enter next, Esc menu. Auto-move waits 4 seconds; touching the globe pauses it.
- After answering, hover over countries to see their names.

## Files
- `index.html`, `style.css`, `game.js`: the game.
- `assets/data/facts.js`: name, capital and fun fact per country (edit here).
- `assets/data/meta.json`: camera spots, sizes, neighbors. Rebuild with `python tools/build_data.py`.
- Satellite photos: Esri World Imagery tiles, loaded live and sharper as you zoom (needs internet; credit shown bottom-left). Offline it falls back to the built-in NASA image.
- `assets/lib/globe.gl.min.js` (globe.gl 2.46.2, MIT), `assets/img/` (NASA Blue Marble via three-globe examples), `assets/data/ne_50m.geojson` (Natural Earth, public domain), `assets/flags/` (flag-icons 7.2.3, MIT).

## Note: patched globe library
`assets/lib/globe.gl.min.js` has one small edit (search for `GG patch`): the photo-tile
engine builds the nearest tiles first, at most `tileBuildBudget` per frame. This keeps
flights smooth at full photo sharpness. If you ever update globe.gl, re-apply it.

## Copyright

© 2026 Boone Stewart. All rights reserved. You may play Atlasso, but not copy, change or re-host it without permission. Third-party parts (globe.gl, flag-icons, Natural Earth, NASA pictures, Esri imagery) keep their own licenses; see `LICENSE`.
