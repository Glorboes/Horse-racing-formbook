#!/usr/bin/env node
'use strict';

// keep-circuit.js — focus the formbook on one circuit (default: Cape).
//
//   node scripts/keep-circuit.js                 # dry run: report what would go
//   node scripts/keep-circuit.js --apply         # do it
//   node scripts/keep-circuit.js --circuit KZN --apply
//
// Removes every meeting outside the circuit: its predictions, logged results,
// cached results and head-to-head records, plus every horse that has never
// run on the circuit. Horses that DO race on the circuit keep their runs
// elsewhere (e.g. a Cape horse's KZN winter campaign) — that's real form —
// and head-to-heads between two kept horses are kept wherever they met.
//
// With --rebuild (default on --apply) it then re-runs every BACKFILLED
// prediction on the circuit dated on/after --rebuild-from (default
// 2026-07-26) walk-forward against the cleaned book and re-settles it, so
// jockey/trainer records and probabilities no longer include other circuits.

const fs = require('fs');
const path = require('path');
const fb = require('./lib/formbook');
const { circuitOf, normalizeName } = require('./lib/names');
const { backfillPredict } = require('./lib/backfill');
const { syncDashboard } = require('./lib/sync-dashboard');

function main() {
  const args = process.argv.slice(2);
  const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
  const circuit = opt('--circuit', 'Cape');
  const apply = args.includes('--apply');
  const rebuild = apply && !args.includes('--no-rebuild');
  const rebuildFrom = opt('--rebuild-from', '2026-07-26');
  const keepTrack = (t) => circuitOf(t) === circuit;

  const book = fb.load();
  const predDir = path.join(fb.ROOT, 'data', 'predictions');
  const cacheDir = path.join(fb.ROOT, 'data', 'results', 'sportinglife');

  // horses with at least one run on the circuit stay (with all their runs)
  const keepHorse = new Set(Object.entries(book.horses).filter(([, h]) => (h.runs || []).some((r) => keepTrack(r.track))).map(([k]) => k));
  const dropHorses = Object.keys(book.horses).filter((k) => !keepHorse.has(k));
  const dropPairs = Object.keys(book.headToHead).filter((pk) => { const [a, b] = pk.split('|'); return !keepHorse.has(a) || !keepHorse.has(b); });
  const dropLog = book.predictionsLog.filter((p) => !keepTrack(p.track));
  const dropPredFiles = fs.readdirSync(predDir).filter((f) => {
    if (!f.endsWith('.json')) return false;
    try { return !keepTrack(JSON.parse(fs.readFileSync(path.join(predDir, f), 'utf8')).track); } catch { return false; }
  });
  const dropCache = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter((f) => !keepTrack(f.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.json$/, '').replace(/-/g, ' '))) : [];
  const awayRuns = [...keepHorse].reduce((n, k) => n + book.horses[k].runs.filter((r) => !keepTrack(r.track)).length, 0);

  console.log(`Keeping the ${circuit} circuit:`);
  console.log(`  horses: keep ${keepHorse.size}, remove ${dropHorses.length} (never ran on the ${circuit} circuit)`);
  console.log(`  kept horses' runs elsewhere (kept as form): ${awayRuns}`);
  console.log(`  head-to-head pairs removed: ${dropPairs.length} of ${Object.keys(book.headToHead).length}`);
  console.log(`  predictions removed: ${dropPredFiles.length} files, ${dropLog.length} log entries`);
  console.log(`  cached result meetings removed: ${dropCache.length}`);
  if (!apply) { console.log('\n(dry run — pass --apply to make the changes)'); return; }

  for (const k of dropHorses) delete book.horses[k];
  for (const pk of dropPairs) delete book.headToHead[pk];
  book.predictionsLog = book.predictionsLog.filter((p) => keepTrack(p.track));
  for (const f of dropPredFiles) fs.unlinkSync(path.join(predDir, f));
  for (const f of dropCache) fs.unlinkSync(path.join(cacheDir, f));
  book.meta = book.meta || {};
  book.meta.circuit = circuit;

  if (rebuild) {
    // Rebuild backfilled predictions on the circuit, oldest first, against the cleaned book.
    const races = {};
    for (const h of Object.values(book.horses)) {
      for (const r of h.runs || []) {
        if (!keepTrack(r.track) || (r.date || '') < rebuildFrom) continue;
        const id = fb.makePredId(r.date, r.track, r.race);
        (races[id] = races[id] || { id, date: r.date, track: r.track, race: r.race, distance: r.distance ?? null, going: r.going ?? null,
          classLabel: r.classLabel ?? null, classType: r.classType ?? null, classRank: r.classRank ?? null, rows: [] }).rows.push({ h, r });
      }
    }
    let rebuilt = 0;
    for (const rc of Object.values(races).sort((a, b) => a.date.localeCompare(b.date) || a.race - b.race)) {
      const pf = path.join(predDir, `${rc.id}.json`);
      let old = null; try { old = JSON.parse(fs.readFileSync(pf, 'utf8')); } catch { /* none */ }
      if (old && !old.backfilled) continue; // a live card prediction — never rewrite history
      const rows = rc.rows.sort((a, b) => a.r.finish - b.r.finish);
      const finishers = rows.map(({ h, r }, i) => ({
        name: h.name, finish: r.finish,
        marginLengths: i === 0 ? 0 : Math.max(0, +((r.marginBehindWinner || 0) - (rows[i - 1].r.marginBehindWinner || 0)).toFixed(2)),
        jockey: r.jockey ?? null, trainer: r.trainer ?? null, weight: r.weight ?? null, draw: r.draw ?? null,
        rating: r.rating ?? null, sp: r.sp ?? null, oddsDecimal: r.oddsDecimal ?? null,
      }));
      if (finishers.length < 4) continue;
      const race = { date: rc.date, track: rc.track, race: rc.race, distance: rc.distance, going: rc.going,
        classLabel: rc.classLabel, classType: rc.classType, classRank: rc.classRank, time: old ? old.time : null, source: old ? old.source : null, finishers };
      backfillPredict(book, race);
      const lg = book.predictionsLog.find((p) => p.id === rc.id);
      if (lg) { lg.settled = false; delete lg.result; }
      fb.logResult(book, race);
      rebuilt++;
    }
    console.log(`  rebuilt + re-settled ${rebuilt} backfilled predictions from ${rebuildFrom}`);
  }

  const clv = fb.recomputeClosingValues(book);
  fb.save(book);
  const sync = syncDashboard();
  const sr = sync.strikeRate;
  console.log(`\n✓ ${circuit}-only book saved (CLV on ${clv} races). Strike rate ${sr.winPct}% win / ${sr.placePct}% place over ${sr.settled} settled.`);
}

main();
