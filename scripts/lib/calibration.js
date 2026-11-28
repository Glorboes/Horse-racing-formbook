'use strict';

// Win-probability calibration.
//
// The model turns each runner's 0–100 score into a win probability with a
// softmax: p_i ∝ exp(score_i / T). The temperature T sets how far apart the
// probabilities spread. Too low and the model is overconfident (a 61% "pick"
// that wins 27% of the time); too high and every runner looks the same.
//
// T is FITTED, not guessed: scripts/calibrate.js replays every logged race
// walk-forward (each race scored only from data dated before it) and picks the
// T that maximises the likelihood of the actual winners. The result lives in
// data/calibration.json; everything that converts scores to probabilities
// reads it through temperature().

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const CAL_FILE = path.join(ROOT, 'data', 'calibration.json');
const FALLBACK_TEMP = 15; // sensible default until enough races are logged to fit one

let _cached;
function load() {
  if (_cached !== undefined) return _cached;
  try { _cached = fs.existsSync(CAL_FILE) ? JSON.parse(fs.readFileSync(CAL_FILE, 'utf8')) : null; }
  catch { _cached = null; }
  return _cached;
}
function temperature() {
  const c = load();
  return c && Number.isFinite(c.temp) && c.temp > 0 ? c.temp : FALLBACK_TEMP;
}
function reset() { _cached = undefined; }

// Mean negative log-likelihood of the winners at temperature T.
// rows: [{ scores: number[], winIdx }]
function logLoss(rows, T) {
  let ll = 0;
  for (const r of rows) {
    const mx = Math.max(...r.scores);
    let s = 0; for (const x of r.scores) s += Math.exp((x - mx) / T);
    ll += -((r.scores[r.winIdx] - mx) / T - Math.log(s));
  }
  return rows.length ? ll / rows.length : null;
}
function uniformLoss(rows) {
  return rows.length ? rows.reduce((a, r) => a + Math.log(r.scores.length), 0) / rows.length : null;
}
// Golden-section search over T in [lo, hi] (log-loss is unimodal in T here).
function fitTemperature(rows, lo = 2, hi = 60) {
  const g = (Math.sqrt(5) - 1) / 2;
  let a = lo, b = hi, c = b - g * (b - a), d = a + g * (b - a);
  for (let i = 0; i < 60; i++) {
    if (logLoss(rows, c) < logLoss(rows, d)) b = d; else a = c;
    c = b - g * (b - a); d = a + g * (b - a);
  }
  const temp = +((a + b) / 2).toFixed(2);
  return { temp, logLoss: logLoss(rows, temp) };
}

module.exports = { CAL_FILE, FALLBACK_TEMP, temperature, reset, load, logLoss, uniformLoss, fitTemperature };
