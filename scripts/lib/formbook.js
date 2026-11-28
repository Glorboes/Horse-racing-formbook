'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeName, pairKey, personKey } = require('./names');

const ROOT = path.resolve(__dirname, '..', '..');
const FORMBOOK_PATH = path.join(ROOT, 'data', 'formbook.json');

function load(p = FORMBOOK_PATH) {
  if (!fs.existsSync(p)) {
    return { meta: { version: 2, updated: null, tracks: [] }, horses: {}, headToHead: {}, predictionsLog: [] };
  }
  const fb = JSON.parse(fs.readFileSync(p, 'utf8'));
  fb.horses = fb.horses || {};
  fb.headToHead = fb.headToHead || {};
  fb.predictionsLog = fb.predictionsLog || [];
  fb.meta = fb.meta || { version: 2, tracks: [] };
  return fb;
}

function save(fb, p = FORMBOOK_PATH) {
  fb.meta = fb.meta || {};
  fb.meta.updated = new Date().toISOString();
  fs.writeFileSync(p, JSON.stringify(fb, null, 2) + '\n');
  return p;
}

function ensureHorse(fb, name) {
  const key = normalizeName(name);
  if (!fb.horses[key]) {
    fb.horses[key] = { name: name.trim(), rating: null, runs: [] };
  }
  return key;
}

// ---------------------------------------------------------------------------
// Result logging + head-to-head auto-population
// ---------------------------------------------------------------------------

// A result: {
//   date, track, race, distance, going,
//   finishers: [ { name, finish, marginLengths, weight, jockey, trainer, draw } ]
// }
// marginLengths on each finisher = lengths behind the horse in front (0 for winner).
// We derive cumulative margins to compute pairwise beaten-by distances.
function logResult(fb, result) {
  const { date, track, race, distance, going } = result;
  const classLabel = result.classLabel ?? result.class ?? null;
  const classType = result.classType ?? null;
  const classRank = result.classRank ?? null;
  const finishers = [...result.finishers].sort((a, b) => a.finish - b.finish);

  // cumulative lengths behind winner
  let cum = 0;
  const enriched = finishers.map((f) => {
    cum += Number(f.marginLengths || 0);
    return { ...f, cumBehind: f.finish === 1 ? 0 : cum };
  });

  const predId = result.predictionId || makePredId(date, track, race);
  // winning margin = how far the runner-up finished behind the winner
  const runnerUp = enriched.find((f) => f.finish === 2);
  const winMargin = runnerUp ? +runnerUp.cumBehind.toFixed(2) : null;

  // Results feeds (e.g. Raceform) give the jockey but not the trainer. The
  // racecard we predicted from DOES have trainers, so cross-fill from it.
  const cardTrainer = {};
  const cardJockey = {};
  let predFile = null;
  try {
    const pf = path.join(ROOT, 'data', 'predictions', `${predId}.json`);
    if (fs.existsSync(pf)) {
      predFile = JSON.parse(fs.readFileSync(pf, 'utf8'));
      for (const r of predFile.ranked || []) {
        const k = normalizeName(r.name);
        if (r.trainer) cardTrainer[k] = r.trainer;
        if (r.jockey) cardJockey[k] = r.jockey;
      }
    }
  } catch { /* no card — fine */ }

  // 1) append to each horse's run history
  for (const f of enriched) {
    const key = ensureHorse(fb, f.name);
    const beaten = enriched
      .filter((o) => o.finish > f.finish)
      .map((o) => o.name);
    const jockey = f.jockey ?? cardJockey[key] ?? null;
    const trainer = f.trainer ?? cardTrainer[key] ?? null;
    const run = {
      date, track, race, distance, going,
      classLabel, classType, classRank,
      finish: f.finish,
      field: enriched.length,
      marginBehindWinner: +f.cumBehind.toFixed(2),
      wonBy: f.finish === 1 ? winMargin : null, // lengths the winner won by
      beaten,
      weight: f.weight ?? null,
      jockey,
      trainer,
      draw: f.draw ?? null,
      rating: f.rating ?? null,    // merit rating carried INTO this race (for as-of views)
      sp: f.sp ?? null,
      oddsDecimal: f.oddsDecimal ?? null,
      time: f.time ?? null,        // finishing time (s)
      s800: f.s800 ?? null,        // sectional splits — raw, for future speed figures
      s400: f.s400 ?? null,
      sDist: f.sDist ?? null,
    };
    // idempotent: re-importing the same meeting updates the run in place
    // (backfilling new fields like SP/sectionals) instead of duplicating it.
    const existing = fb.horses[key].runs.find((r) => r.date === date && r.track === track && r.race === race);
    if (existing) { for (const [k, v] of Object.entries(run)) if (v != null) existing[k] = v; }
    else fb.horses[key].runs.push(run);
    if (trainer && !fb.horses[key].trainer) fb.horses[key].trainer = trainer; // remember stable
    if (f.rating != null) fb.horses[key].rating = f.rating;
  }

  // 2) head-to-head for every pair sharing this race (2+ shared runners)
  let pairsAdded = 0;
  for (let i = 0; i < enriched.length; i++) {
    for (let j = i + 1; j < enriched.length; j++) {
      const a = enriched[i], b = enriched[j];
      const key = pairKey(a.name, b.name);
      const winner = a.finish < b.finish ? a.name.trim() : b.name.trim();
      const margin = +Math.abs(a.cumBehind - b.cumBehind).toFixed(2);
      fb.headToHead[key] = fb.headToHead[key] || [];
      // de-dupe: same date+track+race already recorded
      const dup = fb.headToHead[key].some(
        (m) => m.date === date && m.track === track && m.race === race
      );
      if (!dup) {
        fb.headToHead[key].push({ date, track, race, distance, going, marginLengths: margin, winner });
        pairsAdded++;
      }
    }
  }

  // 3) settle any matching prediction in the log
  const pred = fb.predictionsLog.find((p) => p.id === predId);
  if (pred && !pred.settled) {
    const winnerName = enriched.find((f) => f.finish === 1);
    const finKeys = enriched.map((f) => normalizeName(f.name));
    const placed = enriched.filter((f) => f.finish <= 3).map((f) => normalizeName(f.name));
    // Graded pick = the "most likely to win" we headline (highest win probability),
    // not the raw model-score top. Falls back to score-top if no probabilities.
    let pick = null;
    if (predFile && predFile.ranked && predFile.ranked.length) {
      pick = predFile.ranked.reduce((a, b) => ((b.pWin || 0) > (a.pWin || 0) ? b : a), predFile.ranked[0]);
    } else if (pred.ranked && pred.ranked[0]) {
      pick = pred.ranked[0];
    }
    const pickKey = pick ? normalizeName(pick.name) : null;
    const scratched = pickKey ? !finKeys.includes(pickKey) : false; // pick withdrawn after the card
    pred.settled = true;
    pred.result = {
      winner: winnerName ? winnerName.name.trim() : null,
      topPick: pick ? pick.name : null,
      pickPWin: pick && pick.pWin != null ? +(+pick.pWin).toFixed(4) : null,
      pickScore: pick && pick.score != null ? pick.score : null,
      topPickScratched: scratched,
      topPickWon: !scratched && pickKey ? pickKey === normalizeName(winnerName?.name) : false,
      topPickPlaced: !scratched && pickKey ? placed.includes(pickKey) : false,
    };
  }

  // Closing-line value: compare each runner's model win probability to the
  // probability implied by its actual starting price (the "closing line"), the
  // sharpest read the market ever offers. Runs whenever we have both a priced
  // result and the prediction file — including on re-import — so it backfills.
  if (pred && predFile) {
    const value = closingValueRows(predFile, enriched);
    if (value) { pred.result = pred.result || {}; pred.result.value = value; }
  }

  return { pairsAdded, finishers: enriched.length };
}

// Market-implied win probability from a results SP. `oddsDecimal` on a RESULT
// is true decimal odds INCLUDING the stake (5/1 -> 6.0), so implied = 1/odds.
// (Racecard odds are stored as the fractional value a/b instead — see
// multibet.marketProbs — don't mix the two.) Overround removed by normalising.
function closeProbs(finishers) {
  const priced = finishers.filter((f) => f.oddsDecimal > 1);
  const rawSum = priced.reduce((s, f) => s + 1 / f.oddsDecimal, 0);
  if (priced.length < 4 || rawSum <= 0) return null;
  const out = {};
  for (const f of priced) out[normalizeName(f.name)] = (1 / f.oddsDecimal) / rawSum;
  return out;
}

// Per-runner model-vs-closing-price rows for one settled race (or null).
function closingValueRows(predFile, finishers) {
  if (!predFile || !predFile.ranked || !predFile.ranked.length) return null;
  const closeByKey = closeProbs(finishers);
  if (!closeByKey) return null;
  const value = [];
  for (const r of predFile.ranked) {
    const k = normalizeName(r.name);
    const pc = closeByKey[k];
    if (pc == null || r.pWin == null) continue;
    const fin = finishers.find((f) => normalizeName(f.name) === k);
    value.push({
      name: r.name,
      pModel: +(+r.pWin).toFixed(4),
      pClose: +pc.toFixed(4),
      edge: +(r.pWin - pc).toFixed(4),
      odds: fin && fin.oddsDecimal > 1 ? fin.oddsDecimal : null, // raw SP decimal, for realized ROI
      won: fin ? fin.finish === 1 : false,
      placed: fin ? fin.finish <= 3 : false,
    });
  }
  return value.length ? value : null;
}

// Rebuild the closing-line rows of every settled prediction from the logged
// runs (SP lives on each run). Idempotent; used after fixing how SP converts
// to probability so the history page reflects the corrected numbers.
function recomputeClosingValues(fb) {
  const byRace = {};
  for (const h of Object.values(fb.horses)) {
    for (const r of h.runs || []) {
      const id = makePredId(r.date, r.track, r.race);
      (byRace[id] = byRace[id] || []).push({ name: h.name, finish: r.finish, oddsDecimal: r.oddsDecimal });
    }
  }
  let updated = 0;
  for (const p of fb.predictionsLog) {
    if (!p.settled || !p.result) continue;
    const fins = byRace[p.id];
    const pf = path.join(ROOT, 'data', 'predictions', `${p.id}.json`);
    if (!fins || !fs.existsSync(pf)) continue;
    let predFile; try { predFile = JSON.parse(fs.readFileSync(pf, 'utf8')); } catch { continue; }
    const value = closingValueRows(predFile, fins);
    if (value) { p.result.value = value; updated++; } else delete p.result.value;
  }
  return updated;
}

function makePredId(date, track, race) {
  return `${date}-${normalizeName(track).toLowerCase().replace(/\s+/g, '-')}-r${race}`;
}

// Walk-forward view of the book as it stood BEFORE `date`: every run and
// head-to-head dated on/after `date` is hidden. Predicting a past card through
// this view can't peek at later results already in the database — essential
// for honest backfilling once newer meetings are logged. For a live/future
// card every past run is still visible, so live predictions are unchanged.
function bookAsOf(fb, date) {
  if (!date) return fb;
  const horses = {};
  for (const [k, h] of Object.entries(fb.horses)) {
    const runs = (h.runs || []).filter((r) => (r.date || '') < date);
    // The stored rating is the LATEST one — possibly set by a later race. Use
    // the rating carried into the most recent visible run instead; if no run
    // recorded one, drop it rather than leak a future rating.
    const rated = runs.filter((r) => r.rating != null).sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    const later = (h.runs || []).some((r) => (r.date || '') >= date);
    const rating = rated.length ? rated[rated.length - 1].rating : (later ? null : h.rating ?? null);
    horses[k] = { ...h, runs, rating };
  }
  const headToHead = {};
  for (const [k, arr] of Object.entries(fb.headToHead)) {
    const f = (arr || []).filter((m) => (m.date || '') < date);
    if (f.length) headToHead[k] = f;
  }
  return { ...fb, horses, headToHead };
}

// ---------------------------------------------------------------------------
// Head-to-head queries
// ---------------------------------------------------------------------------

// Raw record between two horses from A's perspective.
function headToHeadBetween(fb, a, b) {
  const key = pairKey(a, b);
  const meetings = fb.headToHead[key] || [];
  let aWins = 0, bWins = 0;
  for (const m of meetings) {
    if (normalizeName(m.winner) === normalizeName(a)) aWins++;
    else bWins++;
  }
  return { key, meetings, aWins, bWins, total: meetings.length };
}

// Given a field of horse names, rank them "strongest by head-to-head".
// Score model:
//   - each recorded win vs a rival in the field = +1 (recency-weighted)
//   - each loss = -1 (recency-weighted)
//   - margin acts as a small confidence multiplier
// Returns [{ name, key, points, wins, losses, meetings, beats: [...], record }]
function strongestByHeadToHead(fb, field, opts = {}) {
  const halfLifeDays = opts.halfLifeDays || 365;
  const now = opts.asOf ? new Date(opts.asOf) : new Date();
  const keys = field.map(normalizeName);

  const table = field.map((name) => ({
    name: name.trim(),
    key: normalizeName(name),
    points: 0,
    wins: 0,
    losses: 0,
    meetings: 0,
    beats: [],
    losesTo: [],
  }));
  const byKey = Object.fromEntries(table.map((t) => [t.key, t]));

  for (let i = 0; i < field.length; i++) {
    for (let j = i + 1; j < field.length; j++) {
      const a = field[i], b = field[j];
      const { meetings } = headToHeadBetween(fb, a, b);
      for (const m of meetings) {
        const ageDays = Math.max(0, (now - new Date(m.date)) / 86400000);
        const recency = Math.pow(0.5, ageDays / halfLifeDays); // 1 -> 0
        const marginW = 1 + Math.min(1, (m.marginLengths || 0) / 10); // up to 2x
        const w = recency * marginW;
        const winKey = normalizeName(m.winner);
        const loseKey = winKey === normalizeName(a) ? normalizeName(b) : normalizeName(a);
        if (byKey[winKey]) {
          byKey[winKey].points += w;
          byKey[winKey].wins += 1;
          byKey[winKey].meetings += 1;
          byKey[winKey].beats.push(byKey[loseKey] ? byKey[loseKey].name : m.winner);
        }
        if (byKey[loseKey]) {
          byKey[loseKey].points -= w;
          byKey[loseKey].losses += 1;
          byKey[loseKey].meetings += 1;
          byKey[loseKey].losesTo.push(byKey[winKey] ? byKey[winKey].name : m.winner);
        }
      }
    }
  }

  for (const t of table) {
    t.points = +t.points.toFixed(3);
    t.record = `${t.wins}-${t.losses}`;
  }
  table.sort((x, y) => y.points - x.points || y.wins - x.wins || x.losses - y.losses);
  return table;
}

// ---------------------------------------------------------------------------
// Strike rate over settled predictions
// ---------------------------------------------------------------------------
function strikeRate(fb) {
  const allSettled = fb.predictionsLog.filter((p) => p.settled && p.result);
  const scratched = allSettled.filter((p) => p.result.topPickScratched).length;
  const settled = allSettled.filter((p) => !p.result.topPickScratched); // top pick actually ran
  const n = settled.length;
  const wins = settled.filter((p) => p.result.topPickWon).length;
  const places = settled.filter((p) => p.result.topPickPlaced).length;
  return {
    settled: n,
    scratched,
    topPickWins: wins,
    topPickPlaces: places,
    winPct: n ? +((wins / n) * 100).toFixed(1) : 0,
    placePct: n ? +((places / n) * 100).toFixed(1) : 0,
    history: settled
      .slice(-40)
      .map((p) => ({ id: p.id, date: p.date, track: p.track, race: p.race, won: p.result.topPickWon, placed: p.result.topPickPlaced })),
  };
}

// ---------------------------------------------------------------------------
// Jockey/trainer combo strike rate (across all logged runs)
// ---------------------------------------------------------------------------
function comboRecord(fb, jockey, trainer) {
  if (!jockey || !trainer) return null;
  const j = personKey(jockey), t = personKey(trainer);
  let starts = 0, wins = 0, places = 0;
  for (const h of Object.values(fb.horses)) {
    for (const r of h.runs || []) {
      if (r.jockey && r.trainer && personKey(r.jockey) === j && personKey(r.trainer) === t) {
        starts++; if (r.finish === 1) wins++; if (r.finish <= 3) places++;
      }
    }
  }
  if (!starts) return null;
  return { starts, wins, places, winPct: +((wins / starts) * 100).toFixed(0), record: `${wins}-${starts}` };
}

// Strike rate for a jockey across every logged run.
function jockeyRecord(fb, jockey) {
  if (!jockey) return null;
  const j = personKey(jockey);
  let starts = 0, wins = 0, places = 0;
  for (const h of Object.values(fb.horses)) {
    for (const r of h.runs || []) {
      if (r.jockey && personKey(r.jockey) === j) { starts++; if (r.finish === 1) wins++; if (r.finish <= 3) places++; }
    }
  }
  if (!starts) return null;
  return { starts, wins, places, winPct: +((wins / starts) * 100).toFixed(0), placePct: +((places / starts) * 100).toFixed(0), record: `${wins}-${starts}` };
}

// Strike rate for a trainer across every logged run.
function trainerRecord(fb, trainer) {
  if (!trainer) return null;
  const t = personKey(trainer);
  let starts = 0, wins = 0, places = 0;
  for (const h of Object.values(fb.horses)) {
    for (const r of h.runs || []) {
      if (r.trainer && personKey(r.trainer) === t) { starts++; if (r.finish === 1) wins++; if (r.finish <= 3) places++; }
    }
  }
  if (!starts) return null;
  return { starts, wins, places, winPct: +((wins / starts) * 100).toFixed(0), record: `${wins}-${starts}` };
}

// This horse's record specifically when ridden by this jockey (the partnership).
function horseJockeyRecord(fb, horseKey, jockey) {
  if (!jockey || !fb.horses[horseKey]) return null;
  const j = personKey(jockey);
  const runs = (fb.horses[horseKey].runs || []).filter((r) => r.jockey && personKey(r.jockey) === j);
  if (!runs.length) return { starts: 0, wins: 0, places: 0, newPartnership: true };
  const wins = runs.filter((r) => r.finish === 1).length;
  const places = runs.filter((r) => r.finish <= 3).length;
  return { starts: runs.length, wins, places, newPartnership: false, record: `${wins}-${runs.length}` };
}

// Most recent run for a horse strictly before `beforeDate` (for class movement)
function lastRunBefore(fb, horseKey, beforeDate) {
  const runs = (fb.horses[horseKey] && fb.horses[horseKey].runs) || [];
  const prior = runs.filter((r) => !beforeDate || (r.date || '') < beforeDate)
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  return prior[0] || null;
}

// ---------------------------------------------------------------------------
// Confidence calibration: actual win rate of the top pick by score tier
// ---------------------------------------------------------------------------
// Probability calibration: group the graded pick by its stated win probability,
// then compare the AVERAGE predicted probability (expected) to the ACTUAL win
// rate. A well-calibrated model has expected ≈ actual in every band.
// opts.from: only races dated on/after this (e.g. since the probabilities were
// last re-fitted — a genuine out-of-sample check).
function calibration(fb, opts = {}) {
  const tiers = [
    { label: '40%+', min: 0.40, max: Infinity },
    { label: '25–40%', min: 0.25, max: 0.40 },
    { label: '15–25%', min: 0.15, max: 0.25 },
    { label: 'under 15%', min: -Infinity, max: 0.15 },
  ].map((t) => ({ ...t, n: 0, wins: 0, sumP: 0 }));
  for (const p of fb.predictionsLog) {
    if (!p.settled || !p.result || p.result.topPickScratched) continue;
    if (opts.from && (p.date || '') < opts.from) continue;
    const pw = p.result.pickPWin;
    if (pw == null) continue;
    const tier = tiers.find((t) => pw >= t.min && pw < t.max);
    if (!tier) continue;
    tier.n++; tier.sumP += pw; if (p.result.topPickWon) tier.wins++;
  }
  return tiers.map((t) => ({
    tier: t.label, n: t.n, wins: t.wins,
    expectedPct: t.n ? +((t.sumP / t.n) * 100).toFixed(0) : null, // avg predicted
    winPct: t.n ? +((t.wins / t.n) * 100).toFixed(0) : null,       // actual
  }));
}

// ---------------------------------------------------------------------------
// Closing Line Value (CLV): the honest edge test. For every priced runner in a
// settled race we stored the model probability and the probability implied by
// its starting price. If the model consistently rates horses above their
// closing price AND they win at the model's rate, there is a real edge — the
// single best predictor of long-run profitability, measured with no bet placed.
// ---------------------------------------------------------------------------
function closingLineValue(fb) {
  const rows = [];
  const picks = [];
  for (const p of fb.predictionsLog) {
    if (!p.settled || !p.result || !Array.isArray(p.result.value) || !p.result.value.length) continue;
    for (const v of p.result.value) rows.push(v);
    picks.push(p.result.value.reduce((a, b) => (b.pModel > a.pModel ? b : a))); // model's top pick
  }
  const buckets = [
    { label: 'model +10pts', min: 0.10, max: Infinity },
    { label: 'model +3–10pts', min: 0.03, max: 0.10 },
    { label: 'agree (±3pts)', min: -0.03, max: 0.03 },
    { label: 'model −3pts+', min: -Infinity, max: -0.03 },
  ].map((b) => ({ ...b, n: 0, wins: 0, sumModel: 0, sumClose: 0 }));
  for (const v of rows) {
    const b = buckets.find((x) => v.edge >= x.min && v.edge < x.max);
    if (!b) continue;
    b.n++; if (v.won) b.wins++; b.sumModel += v.pModel; b.sumClose += v.pClose;
  }
  const beat = picks.filter((t) => t.edge > 0);
  const pctOr = (num, den) => (den ? +((num / den) * 100).toFixed(0) : null);
  return {
    racesWithPrice: picks.length,
    runnersWithPrice: rows.length,
    pickAvgModelPct: pctOr(picks.reduce((s, t) => s + t.pModel, 0), picks.length),
    pickAvgClosePct: pctOr(picks.reduce((s, t) => s + t.pClose, 0), picks.length),
    pickWinPct: pctOr(picks.filter((t) => t.won).length, picks.length),
    beatClosePicks: beat.length,
    beatCloseWinPct: pctOr(beat.filter((t) => t.won).length, beat.length),
    buckets: buckets.map((b) => ({
      label: b.label, n: b.n,
      avgModelPct: pctOr(b.sumModel, b.n),
      avgClosePct: pctOr(b.sumClose, b.n),
      winPct: pctOr(b.wins, b.n),
    })),
  };
}

// ---------------------------------------------------------------------------
// Betting readiness gate: the honest "should we put money on it yet?" check.
// Five criteria must ALL pass; until then the answer is a firm no. Measured
// from logged results only — no judgement, no optimism.
// ---------------------------------------------------------------------------
function bettingReadiness(fb, opts = {}) {
  const TARGET_N = opts.target || 200;
  const clamp01 = (x) => Math.max(0, Math.min(1, x));

  // model's headline pick per settled, priced race (highest model prob)
  const picks = [];
  const rows = [];
  for (const p of fb.predictionsLog) {
    if (!p.settled || !p.result || !Array.isArray(p.result.value) || !p.result.value.length) continue;
    rows.push(...p.result.value);
    const top = p.result.value.reduce((a, b) => (b.pModel > a.pModel ? b : a));
    picks.push({ date: p.date, pModel: top.pModel, pClose: top.pClose, edge: top.edge, won: top.won, odds: top.odds });
  }
  picks.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  const n = picks.length;

  // flat-stake ROI at SP (win only). Includes the market margin by construction.
  const roiOf = (arr) => {
    const w = arr.filter((x) => x.odds > 1);
    if (w.length < 1) return null;
    const profit = w.reduce((s, x) => s + (x.won ? x.odds - 1 : -1), 0);
    return { roi: +((profit / w.length) * 100).toFixed(1), n: w.length };
  };
  const winPct = (arr) => (arr.length ? +((arr.filter((x) => x.won).length / arr.length) * 100).toFixed(0) : null);
  const avgClosePct = (arr) => (arr.length ? +((arr.reduce((s, x) => s + x.pClose, 0) / arr.length) * 100).toFixed(0) : null);

  // 2) positive-edge runners (model rates well above the market) beat the close
  const posEdge = rows.filter((v) => v.edge >= 0.03);
  const beatWin = winPct(posEdge), beatClose = avgClosePct(posEdge);

  // 3) calibration error over populated tiers
  const cal = calibration(fb).filter((t) => t.n >= 10 && t.expectedPct != null && t.winPct != null);
  const calErr = cal.length ? Math.round(cal.reduce((s, t) => s + Math.abs(t.expectedPct - t.winPct), 0) / cal.length) : null;

  // 4) out-of-sample: most recent 100 picks still profitable
  const recent = roiOf(picks.slice(-100));
  // 5) overall profitability at SP, with a small buffer above break-even
  const overall = roiOf(picks);

  const fmt = (v) => (v == null ? '—' : (v > 0 ? '+' : '') + v + '%');
  const criteria = [
    { key: 'sample', label: 'Enough races', pass: n >= TARGET_N,
      detail: `${n} / ${TARGET_N} priced races logged`, progress: clamp01(n / TARGET_N) },
    { key: 'beatclose', label: 'Beats the closing line',
      pass: beatWin != null && beatClose != null && beatWin > beatClose,
      detail: beatWin != null ? `value picks win ${beatWin}% — market priced them ${beatClose}%` : 'needs priced results',
      progress: (beatWin != null && beatClose != null) ? clamp01(0.5 + (beatWin - beatClose) / 20) : 0 },
    { key: 'calibration', label: 'Well calibrated',
      pass: calErr != null && calErr <= 8,
      detail: calErr != null ? `avg gap expected vs actual ${calErr} pts (need ≤ 8)` : 'needs more settled races',
      progress: calErr != null ? clamp01(1 - calErr / 20) : 0 },
    { key: 'oos', label: 'Holds out-of-sample',
      pass: !!recent && recent.n >= 50 && recent.roi >= 0,
      detail: recent ? `last ${recent.n} picks: ${fmt(recent.roi)} at SP` : 'needs 50+ recent priced picks',
      progress: recent ? clamp01(0.5 + recent.roi / 40) : 0 },
    { key: 'margin', label: 'Clears the margin (profit at SP)',
      pass: !!overall && overall.roi >= 2,
      detail: overall ? `flat-stake ROI ${fmt(overall.roi)} (need ≥ +2%)` : 'no priced picks yet',
      progress: overall ? clamp01(0.5 + overall.roi / 40) : 0 },
  ];
  return {
    green: criteria.every((c) => c.pass),
    passed: criteria.filter((c) => c.pass).length,
    total: criteria.length,
    n, target: TARGET_N,
    overallRoi: overall ? overall.roi : null,
    recentRoi: recent ? recent.roi : null,
    criteria,
  };
}

module.exports = {
  FORMBOOK_PATH, ROOT,
  load, save, ensureHorse,
  logResult, makePredId, bookAsOf, closeProbs, closingValueRows, recomputeClosingValues,
  headToHeadBetween, strongestByHeadToHead,
  strikeRate, comboRecord, jockeyRecord, trainerRecord, horseJockeyRecord, lastRunBefore, calibration,
  closingLineValue, bettingReadiness,
};
