#!/usr/bin/env node
'use strict';

// import-odds.js — update a day's predictions with current prices you paste in.
//
//   node scripts/import-odds.js data/odds/2026-11-29-turffontein.txt [--track Turffontein] [--date 2026-11-29] [--no-push]
//
// Copy the prices from wherever you bet (TAB app, a bookmaker, the oncourse
// board) into a plain text file — no scraping involved. Flexible format:
//
//   Race 3                      (or "R3")
//   1 Gold Index 5/1            saddle no. optional
//   Smart Horse 9-2             fractional with / or -
//   Master Coiner 4.50          decimal odds (incl. stake)
//   Avignon Evs
//   Scratched Horse SCR         SCR / NR = non-runner
//
// Date and track default from the file name (YYYY-MM-DD-<track>.txt).
// For every matched runner it: stores the price, keeps a price history
// (card price → each update) so steamers/drifters show on the race page,
// re-blends the win probability with the new market, and re-syncs the
// dashboard. Upload the file into data/odds/ on GitHub and the
// "Import odds" Action does the rest.

const fs = require('fs');
const path = require('path');
const fb = require('./lib/formbook');
const { normalizeName, bestMatch, sameTrack } = require('./lib/names');
const { annotatePrediction } = require('./lib/multibet');
const { syncDashboard } = require('./lib/sync-dashboard');
const { autoPush } = require('./lib/autopush');

// → fractional VALUE (5/1 → 5), the convention racecard odds use in predictions
function parsePrice(tok) {
  const t = String(tok || '').trim().toLowerCase();
  if (/^(evs|evens|even)$/.test(t)) return { frac: 'Evs', value: 1 };
  if (/^(scr|nr|scratched|w\/d|wd)$/.test(t)) return { scratched: true };
  let m = t.match(/^(\d+(?:\.\d+)?)\s*[/-]\s*(\d+(?:\.\d+)?)$/);
  if (m && +m[2] > 0) return { frac: `${m[1]}/${m[2]}`, value: +m[1] / +m[2] };
  m = t.match(/^(\d+(?:\.\d+)?)$/);
  if (m && +m[1] > 1 && m[1].includes('.')) return { frac: toFrac(+m[1] - 1), value: +m[1] - 1 }; // decimal incl. stake
  if (m && +m[1] >= 1 && !m[1].includes('.')) return { frac: `${m[1]}/1`, value: +m[1] };          // bare "12" = 12/1
  return null;
}
function toFrac(v) {
  if (v >= 2 && Math.abs(v * 2 - Math.round(v * 2)) < 1e-9 && !Number.isInteger(v)) return `${Math.round(v * 2)}/2`; // 4.5 → 9/2
  if (v >= 3) return `${Math.round(v)}/1`;
  const nice = [[1, 5], [1, 4], [2, 7], [1, 3], [2, 5], [1, 2], [4, 7], [8, 13], [4, 6], [8, 11], [4, 5], [5, 6], [10, 11], [1, 1], [11, 10], [6, 5], [5, 4], [11, 8], [6, 4], [13, 8], [7, 4], [15, 8], [2, 1], [9, 4], [5, 2], [11, 4]];
  let best = nice[0];
  for (const n of nice) if (Math.abs(n[0] / n[1] - v) < Math.abs(best[0] / best[1] - v)) best = n;
  return best[0] === best[1] ? 'Evs' : `${best[0]}/${best[1]}`;
}

function parseFile(text) {
  const races = {}; let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\t/g, ' ').trim();
    if (!line || line.startsWith('#')) continue;
    // "Race 3", "R3", "Race 3 14:20 MR 80 Handicap" — no horse name starts like this
    const rh = line.match(/^(?:race|r)\s*(\d{1,2})(?![\d/.-])\b/i);
    if (rh) { cur = +rh[1]; races[cur] = races[cur] || []; continue; }
    if (cur == null) continue;
    const toks = line.split(/\s+/);
    const price = parsePrice(toks[toks.length - 1]);
    if (!price) continue;
    let nameToks = toks.slice(0, -1);
    let no = null;
    if (/^\d{1,2}\.?$/.test(nameToks[0] || '')) { no = parseInt(nameToks[0], 10); nameToks = nameToks.slice(1); }
    const name = nameToks.join(' ').replace(/\(.*?\)/g, '').trim();
    if (name) races[cur].push({ no, name, ...price });
  }
  return races;
}

function marketRanks(ranked) {
  const priced = ranked.filter((r) => r.oddsDecimal != null && !r.scratched).sort((a, b) => a.oddsDecimal - b.oddsDecimal);
  ranked.forEach((r) => { delete r.marketRank; r.marketDisagree = false; });
  priced.forEach((r, i) => { r.marketRank = i + 1; r.marketDisagree = Math.abs(r.rank - r.marketRank) >= 3; });
}

function main() {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const valued = new Set(['--date', '--track']);
  const file = args.find((a, i) => !a.startsWith('--') && !valued.has(args[i - 1]));
  if (!file || !fs.existsSync(file)) { console.error('Usage: import-odds.js <odds.txt> [--date YYYY-MM-DD] [--track Name] [--no-push]'); process.exit(1); }
  const base = path.basename(file).replace(/\.[^.]+$/, '');
  const date = opt('--date') || (base.match(/\d{4}-\d{2}-\d{2}/) || [])[0];
  const track = opt('--track') || base.replace(/^\d{4}-\d{2}-\d{2}-?/, '').replace(/[-_]+/g, ' ').trim();
  if (!date) { console.error('No date — name the file YYYY-MM-DD-<track>.txt or pass --date.'); process.exit(1); }

  const odds = parseFile(fs.readFileSync(file, 'utf8'));
  const dir = path.join(fb.ROOT, 'data', 'predictions');
  const preds = fs.readdirSync(dir).filter((f) => f.startsWith(date) && f.endsWith('.json'))
    .map((f) => ({ f, p: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) }))
    .filter(({ p }) => !track || sameTrack(p.track, track) || normalizeName(p.track).includes(normalizeName(track)));
  if (!preds.length) { console.error(`No predictions for ${date}${track ? ' at ' + track : ''}. Upload the racecard first.`); process.exit(1); }

  const stamp = new Date().toISOString();
  let updated = 0, unmatched = [];
  for (const { f, p } of preds) {
    const rows = odds[p.race];
    if (!rows || !rows.length) continue;
    const keys = (p.ranked || []).map((r) => normalizeName(r.name));
    for (const row of rows) {
      let idx = -1;
      if (row.name) { const m = bestMatch(row.name, keys, 0.8); if (m) idx = keys.indexOf(m.key); }
      if (idx < 0 && row.no != null) idx = (p.ranked || []).findIndex((r) => r.no === row.no || ((p.comparison || []).find((c) => c.name === r.name) || {}).no === row.no);
      if (idx < 0) { unmatched.push(`R${p.race} ${row.name || '#' + row.no}`); continue; }
      const r = p.ranked[idx];
      r.priceHistory = r.priceHistory || (r.odds ? [{ at: p.generated || null, odds: r.odds, value: r.oddsDecimal, source: 'card' }] : []);
      if (row.scratched) { r.scratched = true; r.priceHistory.push({ at: stamp, odds: 'SCR', value: null, source: 'import' }); updated++; continue; }
      r.odds = row.frac; r.oddsDecimal = +row.value.toFixed(3);
      r.priceHistory.push({ at: stamp, odds: row.frac, value: r.oddsDecimal, source: 'import' });
      const c = (p.comparison || []).find((x) => x.name === r.name); if (c) c.odds = row.frac;
      updated++;
    }
    // scratched runners drop out of the probability calculation
    const live = p.ranked.filter((r) => !r.scratched);
    const out = p.ranked.filter((r) => r.scratched);
    p.ranked = live;
    annotatePrediction(p);
    out.forEach((r) => { r.pWin = 0; r.pPlace = 0; });
    p.ranked = [...live, ...out];
    marketRanks(p.ranked);
    p.marketPriced = p.ranked.some((r) => r.marketRank != null);
    p.oddsUpdated = stamp;
    fs.writeFileSync(path.join(dir, f), JSON.stringify(p, null, 2) + '\n');
    console.log(`  R${p.race}: prices for ${rows.length} runner(s)`);
  }
  if (unmatched.length) console.log(`⚠ couldn't match: ${unmatched.join(', ')}`);
  const sync = syncDashboard();
  console.log(`✓ ${updated} prices applied across ${preds.length} race(s); dashboard synced (${sync.predictions} cards).`);
  if (!args.includes('--no-push')) autoPush(`import-odds: ${track || ''} ${date} (${updated} prices)`);
}

if (require.main === module) main();
module.exports = { parsePrice, parseFile };
