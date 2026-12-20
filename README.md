# 🐎 horse-racing-formbook

Private SA horse-racing formbook: **8-factor + head-to-head** predictions, an
**auto-updating** results database, and a **password-gated, phone-friendly**
dashboard served from GitHub Pages.

**Cape circuit only** (Kenilworth · Durbanville). Other circuits' meetings are kept out so they don't skew strike rates, calibration or jockey/trainer records; Cape horses keep their runs elsewhere as form. `node scripts/keep-circuit.js` re-applies this (dry run first, `--apply` to commit).

---

## What it does (the dashboard shows all four)

1. **Comparison** — side-by-side runners: last-5 form, rating, draw, weight, and
   a bar per scoring factor.
2. **Educated Guess** — ranked picks with *visible reasoning per horse* (no
   black-box scores).
3. **Who Beat Who / Strongest** — head-to-head matrix + standings, with a clear
   🥇 "strongest by head-to-head" indicator for the field.
4. **Auto-updating database** — results and head-to-head update automatically
   after each race day; the phone view refreshes itself via auto-push.

---

## Quick start

```bash
npm install                 # optional: pulls pdf-parse for PDF racecards
export PATH="$PWD/bin:$PATH" # enables the `predict` command

# 1) predict a card  (PDF, or .txt/.json fallback — see data/racecards/EXAMPLE.txt)
predict data/racecards/turffontein-r5.pdf

# 1b) racecards don't print the going — pass the official going when you know it
predict data/racecards/turffontein-r5.pdf --going "Good to Soft"

# 2) after the races, log results  → updates head-to-head + strike rate
node scripts/fetch-results.js           # Sporting Life: everything since the last logged meeting
node scripts/fetch-results.js --from 2026-08-01 --to 2026-08-31 --track kenilworth
node scripts/import-results.js grid.txt --date 2026-07-05 --track Kenilworth   # pasted Computaform/Formgrids grid

# manual single result (original workflow, preserved):
node scripts/log-result.js result.json
```

Every command refreshes `docs/` and **git-commits + pushes automatically**, so
the phone dashboard stays current. Disable with `AUTO_PUSH=0` or `--no-push`.

---

## Phone-only workflow (no laptop needed) — GitHub Actions

**Where do I send the day's racecard?** → Upload it into **`data/racecards/`**.

On your phone: open the repo on github.com → `data/racecards/` → **Add file →
Upload files** → pick the TAB Computaform **PDF** (or a `.txt`/`.json` card) →
Commit. The **“Predict on racecard upload”** Action
(`.github/workflows/predict.yml`) runs automatically, generates the prediction,
and pushes it — the dashboard shows the new race a minute later. No git, no CLI.

**Results.** Paste the Computaform/Formgrids results grid into a `.txt`
and run `scripts/import-results.js` (or drop it in `data/results-inbox/`).

**Prices.** Copy the current prices from wherever you bet (TAB app,
bookmaker, oncourse board) into `data/odds/YYYY-MM-DD-<track>.txt` (format in
`data/odds/EXAMPLE.txt`) and upload it. The **“Import odds”** Action applies
them: win chances re-blend with the new market, scratchings drop out, and the
race page shows price moves (e.g. *10/1 → 6/1 · backed in*). Locally:
`node scripts/import-odds.js data/odds/2026-11-29-turffontein.txt`.

> **Data sources & terms.** Sporting Life, Gallop TV and Gallop.co.za all
> prohibit data mining / screen scraping in their terms of use, so nothing
> here scrapes them automatically. `scripts/fetch-results.js` (Sporting Life)
> is kept only as a manual tool and should not be run without their
> permission. Prices come from what you paste in.

---

## The dashboard (multi-page)

Served from `docs/`, behind the password gate (which lives on `index.html`;
other pages redirect there if the session isn't unlocked). Persistent top nav.

| Page | What it shows |
|------|---------------|
| `index.html` | **Race list + calendar.** Days across the top; tap a day to see its races as cards (track, R#, time, distance, class, runner count, top pick). Tap a race → detail. |
| `bets.html` | **Bets.** *Long-shot builder*: Pick 6, Jackpot, Place Accumulator, long-string fixed-odds win multi (target payout, e.g. R10 → R1M), Trifecta/Quartet boxes. Set budget, unit, pool size and goal (most likely / balanced / big payout); it builds the permutation ticket and shows cost, hit chance ("1 in N") and estimated payout (capped at the net pool). *Normal bets*: best win and place chances plus 8/1+ roughies the model rates above their price. *Ready-made long shots* per meeting. |
| `multi.html` | **Classic multis** (linked from Bets). Suggested accumulators for the day — win & place multis ranked by combined probability, "bankers" (strongest singles), and model-vs-market edges. Probabilities blend model score with market odds; place uses the Harville model. Confidence only — no stakes/payouts. |
| `race.html?id=…` | **Race detail.** Educated-guess reasoning per horse, **Model vs Market** (odds → market rank vs model rank, disagreements flagged), comparison table, and head-to-head (matchup grid + strongest call). Records under 5 meetings are tagged *small sample*. |
| `history.html` | **Strike rate + confidence calibration** (actual win rate by score tier) + settled-race list. |
| `horses.html` | **Database** — searchable horse list; each horse has a profile (notes, days since run, form trend, records by trip / going / track, wins at 10/1+), full run history with going, SP, draw and weight, plus H2H. Race pages show the same profile per runner, as known before that race. |

Prediction reasoning also surfaces **class movement** (e.g. "Dropping: Grade 3 →
MR 96 Handicap") and **jockey/trainer combo** strike rate when that data is
present. Predictions accumulate by day — old cards stay put, new cards appear
under their date, so the calendar is a growing archive.

### Password gate & data

- **Gate:** stores only the SHA-256 of your passphrase — the plain text is never
  in the source. To change it, hash a new phrase and replace `PASS_HASH` in
  `docs/assets/common.js`:
  ```bash
  printf '%s' 'your new passphrase' | sha256sum
  ```
  (Keeps it off Google and casual eyes; the real protection is the **private
  repo** — or, on free-tier public Pages, that the URL isn't shared.)
- Pages read `docs/data/manifest.json` (+ `days` index), `docs/data/predictions/*.json`,
  `docs/data/strike-rate.json` (+ calibration), and `docs/data/horses.json` — all generated for you.
- `docs/dashboard.html` now just redirects to `index.html` (old bookmarks still work).

### Enable GitHub Pages (one-time, manual)
Repo **Settings → Pages → Build and deployment → Deploy from a branch →
Branch: `main` / `/docs`**. Your dashboard is then at
`https://<user>.github.io/horse-racing-formbook/`.

---

## Data model

`data/formbook.json`
```jsonc
{
  "horses": {
    "EL BARB": { "name":"El Barb", "rating":96, "runs":[ /* per-race history */ ] }
  },
  "headToHead": {
    "EL BARB|SILVER HOST": [
      { "date":"2026-06-14","track":"Greyville","race":5,"distance":1600,
        "going":"Soft","marginLengths":1.25,"winner":"Silver Host" }
    ]
  },
  "predictionsLog": [ /* settled automatically for strike rate */ ]
}
```
Pair keys are order-independent (`A|B` === `B|A`) and auto-populated whenever a
result is logged for a race with 2+ shared runners. Helpers:
`strongestByHeadToHead(field)`, `headToHeadBetween(a,b)` in
`scripts/lib/formbook.js`.

### Porting your existing formbook
Put your current horse history under `horses` (keys = UPPERCASE names). Leave
`headToHead` empty `{}` and replay past results through `log-result` — the
head-to-head map rebuilds itself. Or just start logging from today.

---

## Scoring
See **`predict-race.md`**. 8 base factors + head-to-head vs today's field +
recency-weighted margins. All weights in `scripts/lib/scoring.js`.

## Results sources
- **Sporting Life** — ⚠ terms prohibit scraping; manual tool only (`scripts/fetch-results.js`, adapter in
  `scripts/lib/sportinglife.js`). Pages embed their data as JSON
  (`__NEXT_DATA__`), so there are no CSS selectors to break. Gives finishing
  order, beaten distances, draw, weight, jockey, trainer, SP, distance, going
  and class. Normalised meetings are cached in `data/results/sportinglife/`.
  For a meeting **already logged** it only fills gaps (distance, going, SP…);
  for a **new** meeting it backfills a walk-forward prediction per race
  (data dated before the race only, no odds fed in) and then settles it.
  It also **crawls for hidden meetings**: Sporting Life lists only some SA
  meetings in its daily index, but every runner links to its previous races,
  so the fetcher follows those links to find the rest (`--no-discover` to skip).
- **Horise** (`scripts/import-horise.js --date YYYY-MM-DD --track kenilworth`,
  adapter in `scripts/lib/horise.js`). Robots.txt allows crawling and results
  are offered as free public information: full finishing order, margins,
  jockeys, SP, distance and going. Settles your uploaded cards by runner
  overlap and backfills a walk-forward prediction for any race without one.
  Coverage of SA meetings is partial (e.g. it had 29 Nov but no December
  Kenilworth meetings).
- **Pasted grids** (`scripts/import-results.js`) — Computaform (with
  sectionals), Formgrids, or Raceform text. Same walk-forward backfill.
- Gold Circle / 4Racing (`scripts/pull-results.js`) are Cloudflare-protected
  and kept only as a legacy path.

## Win probabilities & calibration
Scores become win probabilities with a softmax at a **fitted temperature**
(`data/calibration.json`). `node scripts/calibrate.js` replays every logged race
walk-forward and reports how well the probabilities explain the real winners;
`--apply` writes the best temperature (gated: ≥100 races and must beat
"every runner equal"); `--reannotate` re-expresses stored predictions at it
(graded picks never change). The history page shows calibration both overall
and **since the last re-fit** — the out-of-sample check.

## Tests
```bash
npm test          # engine self-test (no network/git)
```
