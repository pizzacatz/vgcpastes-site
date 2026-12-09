# VGCPastes Team Explorer

A fast, searchable single-page explorer for every team in the
[VGCPastes repository spreadsheet](https://docs.google.com/spreadsheets/d/1axlwmzPA49rYkqXh7zHvAtSP-TKbM0ijGYBPRflLSWw/edit),
across every regulation it tracks (Champions M-D, M-C, M-B, M-A, SV Regulation I, …).
New regulation tabs are picked up automatically.

**Live site:** https://pizzacatz.github.io/vgcpastes-site/

## Features

- Regulation switcher; each regulation's data loads on demand
- Every team with sprites, held items, event placement, replica code (click to copy) and source links
- Collapsible full team sheet: abilities, natures (+/−), moves, Stat Point / EV spreads, the source post's
  text and team images, video titles, and the Showdown export
- Instant search across players, teams, Pokémon, items, moves, abilities, events and post text
- Filter chips for Pokémon / item / move / ability / player / event — pick from the search suggestions,
  or click any sprite, move, item or ability. Click a chip to flip it to **exclude**
- Toggles: placed at an event, replica code available, owner's paste, has video
- Sort by newest, oldest, best placement, most liked, or player
- Pokémon usage panel for whatever is currently filtered
- Filters live in the URL hash, so any view is shareable

## How it works

`scripts/scrape.mjs` (Node 18+, zero dependencies) runs daily in GitHub Actions:

1. Discovers the sheet's tabs and pulls every repository tab as CSV (any tab with the repository
   layout; the "Featured Teams" tabs are skipped because they duplicate rows)
2. Fetches each linked pokepast.es paste (`/json`) and parses the sets
3. Fetches the linked X/Twitter posts (text, likes, team images) and YouTube video titles
4. Resolves a working Showdown sprite for every species (falls back for brand-new Megas)
5. Writes `data/index.json` (the regulation list) and `data/regs/<regulation>.json`; immutable sources are cached in `data/cache.json`, so only new teams are fetched

The workflow commits the refreshed data and deploys the static site to GitHub Pages.

## Local development

```sh
node scripts/scrape.mjs        # refresh data/index.json + data/regs/*.json
python3 -m http.server 8000    # then open http://localhost:8000
```

Set `TABS` to a regex to scrape only matching tabs, e.g. `TABS="Champions" node scripts/scrape.mjs`.

Data belongs to VGCPastes and the original team authors. Sprites © Pokémon Showdown. Unofficial fan project.
