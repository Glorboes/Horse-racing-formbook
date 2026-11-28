'use strict';

const fs = require('fs');
const path = require('path');
const fb = require('./formbook');
const { scoreRace } = require('./scoring');
const { annotatePrediction } = require('./multibet');

// ---------------------------------------------------------------------------
// Backfill prediction: for an OLD race with no live prediction, reconstruct one
// from the result grid's pre-race columns (ratings, weights, draws, jockeys) so
// it can be graded and counts toward strike rate / calibration / CLV / the 200.
// Two honesty guards:
//   - "as-of" book view: only runs and head-to-heads dated STRICTLY BEFORE the
//     race are visible, so pasting meetings out of order can't leak the future.
//   - no odds fed in: the prediction is pure-model, so the CLV test (model vs
//     the actual SP) stays a real comparison rather than a circular one.
// ---------------------------------------------------------------------------
function backfillPredict(book, race) {
  const runners = race.finishers.map((f) => ({
    name: f.name, no: null, rating: f.rating ?? null, weight: f.weight ?? null,
    draw: f.draw ?? null, jockey: f.jockey ?? null, trainer: f.trainer ?? null,
  }));
  const card = {
    date: race.date, track: race.track, race: race.race,
    distance: race.distance ?? null, going: race.going ?? null, classLabel: race.classLabel ?? null,
    classType: race.classType ?? null, classRank: race.classRank ?? null,
    runners,
  };
  const asOf = fb.bookAsOf(book, race.date);
  const { ranked, h2h } = scoreRace(asOf, card);
  const id = fb.makePredId(race.date, race.track || 'unknown', race.race);
  const comparison = ranked.map((r) => {
    const known = asOf.horses[r.key] || { runs: [] };
    const last = (known.runs || []).slice(-5).reverse().map((x) => x.finish).join('');
    return {
      no: null, name: r.name, rank: r.rank, score: r.score, rating: r.rating, draw: r.draw,
      weight: r.weight, odds: null, marketRank: null, marketDisagree: false,
      jockey: r.jockey, trainer: r.trainer, lastFive: last || '—', runsKnown: r.knownRuns, factors: r.factors,
    };
  });
  const prediction = {
    id, date: race.date, track: race.track, race: race.race, time: race.time ?? null,
    distance: race.distance ?? null, going: race.going ?? null, surface: null,
    classLabel: race.classLabel ?? null, source: race.source ?? null, generated: new Date().toISOString(), settled: false,
    marketPriced: false, backfilled: true,
    ranked, comparison, headToHead: h2h, strongest: h2h[0] ? h2h[0].name : null,
  };
  annotatePrediction(prediction); // pWin = pure model (no market fed in)
  fs.mkdirSync(path.join(fb.ROOT, 'data', 'predictions'), { recursive: true });
  fs.writeFileSync(path.join(fb.ROOT, 'data', 'predictions', `${id}.json`), JSON.stringify(prediction, null, 2) + '\n');
  const logEntry = { id, date: race.date, track: race.track, race: race.race, settled: false,
    ranked: ranked.slice(0, 4).map((r) => ({ name: r.name, score: r.score })) };
  const existing = book.predictionsLog.find((p) => p.id === id);
  if (existing) Object.assign(existing, logEntry); else book.predictionsLog.push(logEntry);
  return id;
}

module.exports = { backfillPredict };
