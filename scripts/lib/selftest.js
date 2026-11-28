'use strict';

// Minimal end-to-end sanity check of the engine (no network, no git).
const assert = require('assert');
const fb = require('./formbook');
const { scoreRace } = require('./scoring');
const { strongestByHeadToHead } = require('./formbook');

function run() {
  const book = { meta: {}, horses: {}, headToHead: {}, predictionsLog: [] };

  // two historical races involving overlapping horses
  fb.logResult(book, {
    date: '2026-05-01', track: 'Turffontein', race: 3, distance: 1600, going: 'Good',
    finishers: [
      { name: 'El Barb', finish: 1, marginLengths: 0 },
      { name: 'Silver Host', finish: 2, marginLengths: 1.5 },
      { name: 'Night Watch', finish: 3, marginLengths: 1.0 },
    ],
  });
  fb.logResult(book, {
    date: '2026-06-14', track: 'Vaal', race: 5, distance: 1600, going: 'Good',
    finishers: [
      { name: 'Silver Host', finish: 1, marginLengths: 0 },
      { name: 'El Barb', finish: 2, marginLengths: 0.25 },
      { name: 'Cape Venture', finish: 3, marginLengths: 3.0 },
    ],
  });

  // head-to-head recorded both ways, order-independent
  assert(book.headToHead['EL BARB|SILVER HOST'], 'H2H pair key exists');
  assert.strictEqual(book.headToHead['EL BARB|SILVER HOST'].length, 2, 'two meetings El Barb vs Silver Host');

  // strongest-by-h2h over a field
  const field = ['El Barb', 'Silver Host', 'Night Watch', 'Cape Venture'];
  const strongest = strongestByHeadToHead(book, field);
  assert(strongest[0].meetings > 0, 'leader has recorded meetings');
  console.log('  strongest:', strongest.map((s) => `${s.name}(${s.record})`).join(' > '));

  // full race scoring produces ranked reasoning
  const { ranked, h2h } = scoreRace(book, {
    date: '2026-07-05', track: 'Turffontein', race: 5, distance: 1600, going: 'Good',
    runners: field.map((name, i) => ({ no: i + 1, name, draw: i + 1, weight: 60 - i, rating: 96 - i * 4 })),
  });
  assert.strictEqual(ranked.length, 4, 'four ranked runners');
  assert(ranked[0].reasoning.length > 0, 'reasoning present');
  assert(h2h.length === 4, 'h2h table sized to field');

  console.log('  top pick:', ranked[0].name, ranked[0].score, '|', ranked[0].reasoning[0]);

  // people + tracks: one person / course however the source spells it
  const { personKey, sameTrack } = require('./names');
  assert.strictEqual(personKey("Juan Paul V'D Merwe"), personKey("J P v'd Merwe"), 'jockey spellings merge');
  assert.strictEqual(personKey('* S Bungane -2.5 kg'), personKey('Sifisokuhle Bungane'), 'apprentice markers stripped');
  assert.strictEqual(personKey('Piet/Elbert Steyn'), personKey('Piet / Steyn'), 'partnership trainers merge');
  assert.notStrictEqual(personKey('Keagan De Melo'), personKey('Callan Murray'), 'different people stay apart');
  assert(sameTrack('HOLLYWOODBETS DURBANVILLE', 'Durbanville'), 'sponsor prefix ignored');

  // going bands: Good-to-Soft is adjacent to Soft and Good, not Good-to-Firm
  const { goingBand } = require('./scoring');
  assert.strictEqual(Math.abs(goingBand('Good to Soft').v - goingBand('Soft').v), 1);
  assert.strictEqual(Math.abs(goingBand('Good to Soft').v - goingBand('Good to Firm').v), 2);
  assert(goingBand('Standard').aw && !goingBand('Good').aw, 'polytrack is its own surface');

  // results SP is true decimal (incl. stake): evens = 2.0 → 50% before overround
  const cp = fb.closeProbs([{ name: 'A', oddsDecimal: 2 }, { name: 'B', oddsDecimal: 4 }, { name: 'C', oddsDecimal: 4 }, { name: 'D', oddsDecimal: 1e9 }]);
  assert(Math.abs(cp.A - 0.5) < 0.01 && Math.abs(cp.B - 0.25) < 0.01, 'SP → implied probability');

  // as-of view never shows a rating set by a later race
  const rb = { meta: {}, headToHead: {}, predictionsLog: [], horses: { X: { name: 'X', rating: 90, runs: [
    { date: '2026-01-01', finish: 2, rating: 70 }, { date: '2026-03-01', finish: 1, rating: 80 }] } } };
  assert.strictEqual(fb.bookAsOf(rb, '2026-02-01').horses.X.rating, 70, 'rating as of the date');

  // Sporting Life conversions
  const sl = require('./sportinglife');
  assert.strictEqual(sl.distanceToMetres('6f 211y'), 1400);
  assert.strictEqual(sl.distanceToMetres('1m'), 1600);
  assert.strictEqual(sl.stLbToKg('9-6'), 60);
  assert.strictEqual(sl.marginToLengths('1 ¾'), 1.75);
  assert.strictEqual(sl.marginToLengths('nk'), 0.3);
  assert.strictEqual(sl.spToDecimal('9/4'), 3.25);
  assert.strictEqual(sl.utcToSast('12:20'), '14:20');

  // bet engine: tickets respect the budget; 'payout' trades hit-chance for dividend
  const BE = require('../../docs/assets/bets.js');
  const mkRace = (i) => ({ race: i, track: 'T', runners: [0.3, 0.2, 0.15, 0.12, 0.1, 0.08, 0.05].map((pw, j) => ({
    name: `H${i}${j}`, pWin: pw, pMarket: [0.45, 0.2, 0.12, 0.09, 0.06, 0.05, 0.03][j], oddsDecimal: 1 / [0.45, 0.2, 0.12, 0.09, 0.06, 0.05, 0.03][j] - 1 })) });
  const legs = [1, 2, 3, 4, 5, 6].map((i) => BE.legFromRace(mkRace(i), 'win'));
  const likely = BE.optimisePool(legs, { budget: 100, unit: 1, goal: 'likely' });
  const big = BE.optimisePool(legs, { budget: 100, unit: 1, goal: 'payout' });
  assert(likely.cost <= 100 && big.cost <= 100, 'pool tickets within budget');
  assert(likely.P >= big.P && big.estDividend >= likely.estDividend, 'payout goal: lower chance, bigger dividend');
  const acc = BE.targetAccumulator(legs, { stake: 10, target: 100000 });
  assert(acc.reached && acc.payout >= 100000, 'accumulator reaches target');
  const tri = BE.exoticBoxes(legs[0], 3, { unit: 1 });
  assert(tri[0].combos === 6 && tri[0].P > 0 && tri[0].P < 1, 'trifecta box maths');

  // profile only sees runs before the date
  const { buildProfile } = require('./profile');
  const pr = buildProfile([{ date: '2026-01-01', finish: 1, field: 8, distance: 1200, track: 'Vaal' },
    { date: '2026-03-01', finish: 5, field: 8, distance: 1600, track: 'Vaal' }], { asOf: '2026-02-01', today: { distance: 1200, track: 'Vaal' } });
  assert.strictEqual(pr.starts, 1, 'profile is as-of');

  // pasted odds parse in every common format
  const { parsePrice, parseFile } = require('../import-odds');
  assert.strictEqual(parsePrice('9-2').value, 4.5);
  assert.strictEqual(parsePrice('5.50').frac, '9/2');
  assert.strictEqual(parsePrice('Evs').value, 1);
  assert(parsePrice('SCR').scratched, 'non-runner');
  const po = parseFile('Race 3 14:20 MR 80\n1 Gold Index 5/1\nSmart Horse 4.50\nR4\nAvignon Evs');
  assert(po[3].length === 2 && po[3][0].no === 1 && po[4][0].name === 'Avignon', 'odds file parse');

  console.log('✓ selftest passed');
}

run();
