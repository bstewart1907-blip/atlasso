# Atlasso (Geography Game)

A browser globe quiz. [README.md](README.md) covers how to play, the files and the patched globe library.

**This repo is public, and pushing to `main` updates the live site.** Never put private notes or keys here.

## Which file controls what
Search `game.js` for the section comment and read that part. Don't read it whole.

| To change | Open |
|---|---|
| Screens, questions, scoring | `game.js`: `Screens`, `Helpers` |
| "Find it" mode | `game.js`: `Find it` |
| Camera moves | `game.js`: `Camera` |
| Borders and highlights | `game.js`: `Country highlights`, `Borders, batched` |
| Photo sharpness and loading | `game.js`: `Photo streaming budget`, `Preloading` |
| Text on the page, or the look | `index.html`, `style.css` |
| Country names, capitals, fun facts | `assets/data/facts.js` |
| Camera spots, sizes, neighbors | rebuild with `python tools/build_data.py`; don't edit `meta.json` by hand |

## Watch out
- Test locally first: `python tools/serve.py`, then http://localhost:8765.
- `assets/lib/globe.gl.min.js` and the `ne_50m.geojson` map data are huge: never print them.
