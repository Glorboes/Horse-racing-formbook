#!/usr/bin/env node
'use strict';

// import-horise.js — log a Cape meeting's results from Horise.
//
//   node scripts/import-horise.js --date 2026-11-29 --track kenilworth [--no-push] [--no-backfill]
//
// Fetches www.horise.com/track/<track>/<date>/ (full finishing order, beaten
// margins, jockeys, SP, distance, going), matches each race to the card you
// predicted by runner overlap, backfills a walk-forward prediction for any
// race that has none, then logs + settles: form, head-to-head, strike rate,
// closing-line value. The parsed meeting is cached in data/results/horise/.

const fs = require('fs');
const path = require('path');
const fb = require('./lib/formbook');
const hz = require('./lib/horise');
const { normalizeName, sameTrack, canonicalTrack } = require('./lib/names');
const { backfillPredict } = require('./lib/backfill');
const { syncDashboard } = require('./lib/sync-dashboard');
const { autoPush } = require('./lib/autopush');

const CACHE = path.join(fb.ROOT, 'data', 'results', 'horise');

function predictionsOn(date, track) {
  const dir = path.join(fb.ROOT, 'data', 'predictions');
  return fs.readdirSync(dir).filter((f) => f.startsWith(date) && f.endsWith('.json')).map((f) => {
    const p = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    return { id: p.id, track: p.track, race: p.race, names: new Set((p.ranked || []).map((r) => normalizeName(r.name))) };
  }).filter((p) => sameTrack(p.track, track));
}
function bestOverlap(finishers, cands) {
  let best = null, score = 0;
  for (const c of cands) {
    const n = finishers.reduce((s, f) => s + (c.names.has(normalizeName(f.name)) ? 1 : 0), 0);
    if (n > score) { score = n; best = c; }
  }
  return score >= Math.min(3, Math.ceil(finishers.length / 2)) ? best : null;
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const date = opt('--date'), course = (opt('--track') || 'kenilworth').toLowerCase();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) { console.error('Usage: import-horise.js --date YYYY-MM-DD --track kenilworth|durbanville [--no-push]'); process.exit(1); }
  const track = canonicalTrack(course);

  const cacheFile = path.join(CACHE, `${date}-${course}.json`);
  let results;
  if (fs.existsSync(cacheFile) && !args.includes('--refresh')) results = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  else {
    const races = await hz.fetchMeeting(course, date);
    if (!races || !races.length) { console.error(`Horise has no results page for ${track} ${date}.`); process.exit(2); }
    results = races.filter((r) => r.rows.length).map((r) => hz.toResult(r, { date, track }));
    fs.mkdirSync(CACHE, { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(results, null, 2) + '\n');
  }

  const book = fb.load();
  const preds = predictionsOn(date, track);
  let logged = 0, backfilled = 0, settled = 0;
  console.log(`${track} ${date} — ${results.length} races${preds.length ? ` (matching ${preds.length} predictions)` : ''}`);
  for (const res of results) {
    const p = bestOverlap(res.finishers, preds);
    if (p) { res.track = p.track; res.race = p.race; } // settle against the card you predicted
    const id = fb.makePredId(res.date, res.track, res.race);
    let didBackfill = false;
    if (!args.includes('--no-backfill') && !fs.existsSync(path.join(fb.ROOT, 'data', 'predictions', `${id}.json`)) && res.finishers.length >= 4) {
      backfillPredict(book, res); didBackfill = true; backfilled++;
    }
    fb.logResult(book, res);
    logged++;
    const lg = book.predictionsLog.find((x) => x.id === id);
    const s = lg && lg.settled ? lg.result : null;
    if (s) settled++;
    const verdict = s ? (s.topPickScratched ? '⊘ pick scratched' : s.topPickWon ? '✓ WON' : s.topPickPlaced ? '~ placed' : '✗ missed') : '';
    const w = res.finishers.filter((f) => f.finish === 1).map((f) => f.name).join(' / dead heat / ');
    console.log(`  ${didBackfill ? '↺' : p ? '•' : ' '} R${res.race} ${res.distance || '?'}m ${res.going || ''} — ${w}${s ? `  | pick ${s.topPick} ${verdict}` : ''}`);
  }
  const clv = fb.recomputeClosingValues(book);
  fb.save(book);
  const sync = syncDashboard();
  const sr = sync.strikeRate;
  console.log(`\n✓ ${logged} races logged (${backfilled} backfilled, ${settled} settled); CLV on ${clv} races.`);
  console.log(`✓ strike rate ${sr.winPct}% win / ${sr.placePct}% place over ${sr.settled} settled.`);
  if (!args.includes('--no-push')) autoPush(`import-horise: ${track} ${date} (${logged} races)`);
}

main().catch((e) => { console.error('✗', e.message); process.exit(1); });
