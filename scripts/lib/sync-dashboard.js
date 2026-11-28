'use strict';

const fs = require('fs');
const path = require('path');
const { load, strikeRate, calibration, closingLineValue, bettingReadiness } = require('./formbook');
const { normalizeName, circuitOf } = require('./names');
const { buildDayMultis } = require('./multibet');
const { load: loadCalibration } = require('./calibration');
const { buildProfile } = require('./profile');

const ROOT = path.resolve(__dirname, '..', '..');
const PRED_SRC = path.join(ROOT, 'data', 'predictions');
const DOCS_DATA = path.join(ROOT, 'docs', 'data');

// Runner with the highest blended win probability ("most likely to win").
function mostLikelyWinner(ranked) {
  if (!ranked || !ranked.length) return null;
  const ml = ranked.reduce((a, b) => ((b.pWin || 0) > (a.pWin || 0) ? b : a), ranked[0]);
  return { name: ml.name, pWin: +(((ml.pWin || 0)) * 100).toFixed(1), modelRank: ml.rank };
}

// GitHub Pages can only serve files under docs/, so the dashboard reads its
// data from docs/data/. This copies predictions there and builds:
//   docs/data/manifest.json  -> index the dashboard fetches on load
//   docs/data/strike-rate.json
// Called after every predict / pull-results run.
function syncDashboard() {
  fs.mkdirSync(path.join(DOCS_DATA, 'predictions'), { recursive: true });

  const files = fs.existsSync(PRED_SRC)
    ? fs.readdirSync(PRED_SRC).filter((f) => f.endsWith('.json'))
    : [];

  // drop dashboard copies of predictions that no longer exist in data/
  const keep = new Set(files);
  for (const f of fs.readdirSync(path.join(DOCS_DATA, 'predictions'))) {
    if (f.endsWith('.json') && !keep.has(f)) fs.unlinkSync(path.join(DOCS_DATA, 'predictions', f));
  }

  const fb = load();
  const entries = [];
  const predsByDay = {};
  for (const f of files) {
    const src = path.join(PRED_SRC, f);
    const dst = path.join(DOCS_DATA, 'predictions', f);
    try {
      const p = JSON.parse(fs.readFileSync(src, 'utf8'));
      // dashboard copy carries an as-of-race-day profile per runner (the
      // source prediction file is left exactly as it was generated)
      for (const r of p.ranked || []) {
        const h = fb.horses[normalizeName(r.name)];
        r.profile = buildProfile(h ? h.runs : [], { asOf: p.date, today: { distance: p.distance, going: p.going, track: p.track } });
      }
      fs.writeFileSync(dst, JSON.stringify(p) + '\n');
      entries.push({
        file: `data/predictions/${f}`,
        id: p.id, date: p.date, track: p.track, circuit: circuitOf(p.track), race: p.race, time: p.time || null,
        distance: p.distance, going: p.going, classLabel: p.classLabel || null,
        runners: (p.ranked || []).length,
        topPick: p.ranked && p.ranked[0] ? p.ranked[0].name : null, // model's top rating
        mostLikely: mostLikelyWinner(p.ranked),                     // highest win probability
        settled: !!p.settled,
        result: p.result || null,
      });
      (predsByDay[p.date] = predsByDay[p.date] || []).push({
        id: p.id, race: p.race, track: p.track, time: p.time || null, distance: p.distance ?? null,
        ranked: (p.ranked || []).map((r) => ({ ...r, no: r.no ?? ((p.comparison || []).find((c) => c.name === r.name) || {}).no ?? null })),
      });
    } catch { fs.copyFileSync(src, dst); /* malformed: copy as-is */ }
  }
  entries.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.race || 0) - (a.race || 0));

  // settled status is the source-of-truth in formbook.predictionsLog, not the
  // (immutable) prediction files — merge it into the manifest entries.
  const logById = Object.fromEntries((fb.predictionsLog || []).map((p) => [p.id, p]));
  for (const e of entries) {
    const lg = logById[e.id];
    if (lg && lg.settled) {
      e.settled = true;
      // manifest stays light: the per-runner CLV rows live in strike-rate stats
      e.result = lg.result ? (({ value, ...rest }) => rest)(lg.result) : null;
    }
  }

  const sr = strikeRate(fb);
  sr.calibration = calibration(fb);
  // Probability model + out-of-sample calibration: races AFTER the window the
  // temperature was fitted on are the honest test of the stated probabilities.
  const calInfo = loadCalibration();
  if (calInfo && calInfo.to) {
    const nextDay = new Date(`${calInfo.to}T12:00:00Z`); nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    const since = nextDay.toISOString().slice(0, 10);
    sr.probModel = { temp: calInfo.temp, fittedRaces: calInfo.races, fittedFrom: calInfo.from, fittedTo: calInfo.to, since };
    sr.calibrationOOS = calibration(fb, { from: since });
  }
  sr.clv = closingLineValue(fb);
  sr.readiness = bettingReadiness(fb);
  const horses = buildHorses(fb);

  // days index for the calendar view (most recent first)
  const byDay = {};
  for (const e of entries) (byDay[e.date] = byDay[e.date] || []).push(e);
  const days = Object.keys(byDay).sort((a, b) => b.localeCompare(a)).map((d) => ({
    date: d, races: byDay[d].length,
    tracks: [...new Set(byDay[d].map((e) => e.track).filter(Boolean))],
    circuit: [...new Set(byDay[d].map((e) => e.circuit).filter(Boolean))][0] || 'Other',
    settled: byDay[d].filter((e) => e.settled).length,
  }));

  fs.writeFileSync(path.join(DOCS_DATA, 'manifest.json'),
    JSON.stringify({ generated: new Date().toISOString(), count: entries.length, days, predictions: entries }) + '\n');
  fs.writeFileSync(path.join(DOCS_DATA, 'strike-rate.json'), JSON.stringify(sr, null, 2) + '\n');
  fs.writeFileSync(path.join(DOCS_DATA, 'horses.json'),
    JSON.stringify({ generated: new Date().toISOString(), count: horses.length, horses }) + '\n');

  // multi-bet suggestions per day
  // one file per day (docs/data/multis/<date>.json) + a small index, so the
  // Bets page loads only the day you look at
  const mdir = path.join(DOCS_DATA, 'multis');
  fs.mkdirSync(mdir, { recursive: true });
  for (const f of fs.readdirSync(mdir)) if (f.endsWith('.json') && !predsByDay[f.replace(/\.json$/, '')]) fs.unlinkSync(path.join(mdir, f));
  const index = {};
  for (const [date, races] of Object.entries(predsByDay)) {
    const m = buildDayMultis(races);
    fs.writeFileSync(path.join(mdir, `${date}.json`), JSON.stringify(m) + '\n');
    index[date] = { races: races.length, tracks: [...new Set(races.map((r) => r.track))] };
  }
  fs.writeFileSync(path.join(DOCS_DATA, 'multis.json'),
    JSON.stringify({ generated: new Date().toISOString(), index }, null, 2) + '\n');

  return { predictions: entries.length, horses: horses.length, strikeRate: sr };
}

// Flatten the formbook into a browsable horse database + per-horse H2H summary.
function buildHorses(fb) {
  const nameByKey = Object.fromEntries(Object.entries(fb.horses).map(([k, h]) => [k, h.name]));

  // aggregate head-to-head wins/losses per horse across all pairs
  const h2hAgg = {}; // key -> { beats:Set, losesTo:Set, wins, losses }
  const bump = (k) => (h2hAgg[k] = h2hAgg[k] || { beats: new Set(), losesTo: new Set(), wins: 0, losses: 0 });
  for (const [pair, meetings] of Object.entries(fb.headToHead || {})) {
    const [a, b] = pair.split('|');
    for (const m of meetings) {
      const wk = normalizeName(m.winner);
      const lk = wk === a ? b : a;
      bump(wk).wins++; bump(wk).beats.add(nameByKey[lk] || lk);
      bump(lk).losses++; bump(lk).losesTo.add(nameByKey[wk] || wk);
    }
  }

  return Object.entries(fb.horses).map(([key, h]) => {
    const runs = h.runs || [];
    const starts = runs.length;
    const wins = runs.filter((r) => r.finish === 1).length;
    const places = runs.filter((r) => r.finish <= 3).length;
    const lastFive = [...runs].sort((a, b) => (b.date || '').localeCompare(a.date || ''))
      .slice(0, 5).map((r) => (r.finish > 9 ? '0' : r.finish)).join('');
    const agg = h2hAgg[key] || { beats: new Set(), losesTo: new Set(), wins: 0, losses: 0 };

    // per-jockey record for this horse (the partnership breakdown)
    const jmap = {};
    for (const r of runs) {
      if (!r.jockey) continue;
      const jk = (jmap[r.jockey] = jmap[r.jockey] || { jockey: r.jockey, starts: 0, wins: 0, places: 0 });
      jk.starts++; if (r.finish === 1) jk.wins++; if (r.finish <= 3) jk.places++;
    }
    const jockeys = Object.values(jmap).sort((a, b) => b.starts - a.starts);

    return {
      key, name: h.name, rating: h.rating ?? null, trainer: h.trainer ?? null,
      starts, wins, places, jockeys,
      winPct: starts ? +((wins / starts) * 100).toFixed(0) : 0,
      placePct: starts ? +((places / starts) * 100).toFixed(0) : 0,
      lastFive: lastFive || '—',
      profile: (() => { const pr = buildProfile(runs); delete pr.lastRuns; return pr; })(),
      tracks: [...new Set(runs.map((r) => r.track).filter(Boolean))],
      // trimmed runs (no beaten-lists / sectionals) keep the file phone-sized
      runs: runs.map((r) => ({ date: r.date, track: r.track, race: r.race, distance: r.distance, going: r.going,
        classLabel: r.classLabel, finish: r.finish, field: r.field, marginBehindWinner: r.marginBehindWinner,
        wonBy: r.wonBy, jockey: r.jockey, weight: r.weight, draw: r.draw, sp: r.sp, rating: r.rating })),
      h2h: { wins: agg.wins, losses: agg.losses, beats: [...agg.beats], losesTo: [...agg.losesTo] },
    };
  }).sort((a, b) => b.starts - a.starts || a.name.localeCompare(b.name));
}

if (require.main === module) {
  const r = syncDashboard();
  console.log(`✓ synced ${r.predictions} prediction(s) to docs/data`);
}

module.exports = { syncDashboard };
