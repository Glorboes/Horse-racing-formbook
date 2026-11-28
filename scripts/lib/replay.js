'use strict';

// Walk-forward replay of every logged race with the CURRENT engine.
// Each race is rebuilt from its logged runners (draw, weight, jockey, trainer,
// pre-race rating) and scored through bookAsOf(date), so it only sees results
// dated strictly before it. Used to calibrate probabilities and to check that
// an engine change actually helps before it ships.

const fb = require('./formbook');
const { scoreRace } = require('./scoring');

function collectRaces(book) {
  const races = {};
  for (const h of Object.values(book.horses)) {
    for (const r of h.runs || []) {
      const k = `${r.date}|${r.track}|${r.race}`;
      const rc = races[k] || (races[k] = {
        date: r.date, track: r.track, race: r.race, distance: r.distance ?? null, going: r.going ?? null,
        classLabel: r.classLabel ?? null, classType: r.classType ?? null, classRank: r.classRank ?? null, runners: [],
      });
      rc.runners.push({ name: h.name, finish: r.finish, draw: r.draw ?? null, weight: r.weight ?? null,
        jockey: r.jockey ?? null, trainer: r.trainer ?? null, rating: r.rating ?? null });
    }
  }
  return Object.values(races).sort((a, b) => a.date.localeCompare(b.date) || String(a.track).localeCompare(String(b.track)) || a.race - b.race);
}

// opts: { from, to, minField } -> [{ date, track, race, scores, winIdx, field }]
function replay(book, opts = {}) {
  const from = opts.from || '0000', to = opts.to || '9999', minField = opts.minField || 4;
  const asOfCache = {};
  const rows = [];
  for (const rc of collectRaces(book)) {
    if (rc.date < from || rc.date > to || rc.runners.length < minField) continue;
    const winner = rc.runners.find((x) => x.finish === 1);
    if (!winner) continue;
    const asOf = asOfCache[rc.date] || (asOfCache[rc.date] = fb.bookAsOf(book, rc.date));
    const { ranked } = scoreRace(asOf, rc);
    const winIdx = ranked.findIndex((x) => x.name === winner.name.trim());
    if (winIdx < 0) continue;
    rows.push({ date: rc.date, track: rc.track, race: rc.race, field: ranked.length,
      scores: ranked.map((x) => x.score), winIdx });
  }
  return rows;
}

module.exports = { collectRaces, replay };
