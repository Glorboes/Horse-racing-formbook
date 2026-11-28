#!/usr/bin/env node
'use strict';

// calibrate.js — fit the score→probability temperature from logged results.
//
//   node scripts/calibrate.js                 # report only
//   node scripts/calibrate.js --apply         # write data/calibration.json (gated)
//   node scripts/calibrate.js --to 2026-07-31 # fit on races up to a date (keep later ones out-of-sample)
//   node scripts/calibrate.js --reannotate    # rewrite every stored prediction's win/place
//                                             # probabilities at the current temperature
//                                             # (graded picks are NOT changed) + rebuild CLV
//
// Walk-forward: every race is re-scored using only earlier data, then the
// temperature that best explains the actual winners is chosen. Applied only
// with ≥100 races and only if it beats "every runner equal" (uniform).

const fs = require('fs');
const path = require('path');
const fb = require('./lib/formbook');
const { normalizeName } = require('./lib/names');
const { replay } = require('./lib/replay');
const cal = require('./lib/calibration');

const MIN_RACES = 100;

// Re-express every stored prediction's probabilities at temperature T. The
// graded pick of a settled race stays what it was; only its stated probability
// (pickPWin) and the closing-line rows are refreshed.
function reannotate(T) {
  const { annotatePrediction } = require('./lib/multibet');
  const { syncDashboard } = require('./lib/sync-dashboard');
  const dir = path.join(fb.ROOT, 'data', 'predictions');
  const book = fb.load();
  const logById = Object.fromEntries(book.predictionsLog.map((p) => [p.id, p]));
  let n = 0;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const file = path.join(dir, f);
    const p = JSON.parse(fs.readFileSync(file, 'utf8'));
    annotatePrediction(p, { temp: T });
    fs.writeFileSync(file, JSON.stringify(p, null, 2) + '\n');
    const lg = logById[p.id];
    if (lg && lg.settled && lg.result && lg.result.topPick) {
      const r = (p.ranked || []).find((x) => normalizeName(x.name) === normalizeName(lg.result.topPick));
      if (r && r.pWin != null) lg.result.pickPWin = +(+r.pWin).toFixed(4);
    }
    n++;
  }
  const clv = fb.recomputeClosingValues(book);
  fb.save(book);
  syncDashboard();
  console.log(`✓ re-annotated ${n} predictions at T=${T}; CLV rebuilt on ${clv} races; dashboard synced.`);
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--reannotate') && !args.includes('--apply')) { reannotate(cal.temperature()); return; }
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const book = fb.load();
  const rows = replay(book, { from: opt('--from'), to: opt('--to') });
  if (!rows.length) { console.log('No replayable races.'); return; }

  const current = cal.temperature();
  const fit = cal.fitTemperature(rows);
  const uni = cal.uniformLoss(rows);
  const topWins = rows.filter((r) => r.winIdx === 0).length;
  console.log(`Replayed ${rows.length} races (${rows[0].date} → ${rows[rows.length - 1].date}), walk-forward.`);
  console.log(`  top-rated runner won ${topWins} (${(100 * topWins / rows.length).toFixed(1)}%)`);
  console.log(`  log-loss  uniform ${uni.toFixed(4)}  |  current T=${current}: ${cal.logLoss(rows, current).toFixed(4)}  |  fitted T=${fit.temp}: ${fit.logLoss.toFixed(4)}`);
  for (const T of [4, 6, 8, 10, 12, 15, 20, 25, 30]) console.log(`    T=${String(T).padStart(2)}  ${cal.logLoss(rows, T).toFixed(4)}`);

  if (!args.includes('--apply')) { console.log('\n(report only — pass --apply to write data/calibration.json)'); return; }
  if (rows.length < MIN_RACES && !args.includes('--force')) { console.log(`\n✗ not applied: ${rows.length} < ${MIN_RACES} races.`); return; }
  if (!(fit.logLoss < uni)) { console.log('\n✗ not applied: fitted model does not beat uniform.'); return; }
  const out = { temp: fit.temp, races: rows.length, from: rows[0].date, to: rows[rows.length - 1].date,
    logLoss: +fit.logLoss.toFixed(4), uniformLogLoss: +uni.toFixed(4), fitted: new Date().toISOString() };
  fs.writeFileSync(cal.CAL_FILE, JSON.stringify(out, null, 2) + '\n');
  console.log(`\n✓ wrote data/calibration.json (T=${fit.temp})`);
  if (args.includes('--reannotate')) reannotate(fit.temp);
}

main();
