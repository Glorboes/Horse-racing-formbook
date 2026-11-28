/* Bet engine — shared by docs/bets.html (browser) and the Node selftest.
 *
 * Everything is built from the model's per-runner probabilities:
 *   p  = model/blended win (or place) probability for the runner
 *   q  = the MARKET's probability (from card odds) — what the betting public
 *        thinks. Pool dividends are set by the public, so q drives payouts.
 *
 * Pool bets (Pick 6, Jackpot, Place Accumulator): if the winning combination
 * has public probability Πq, the pool pays roughly (1 − takeout) / Πq per unit.
 * So a ticket's
 *   hit chance           P = Π_legs Σ_{picked} p
 *   expected payout|hit  D = (1 − t) · Π_legs (Σ p/q) / Π_legs (Σ p)
 *   cost                 C = unit · Π_legs (#picked)
 * The optimiser grows a ticket leg by leg (greedy, best gain per extra rand)
 * until the budget is spent, for one of three goals:
 *   likely  — maximise P (cover the most likely winners)
 *   balanced— maximise log P + ½ log D
 *   payout  — maximise expected return P·D (favours horses the public
 *             under-rates: big dividends, low hit rate)
 * These are ESTIMATES: real dividends depend on the actual pool, carry-overs
 * and late money. Nothing here is a guarantee.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BetEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const LAMBDA = { likely: 0, balanced: 0.5, payout: 1 };

  // card odds on predictions are the fractional VALUE (5/1 -> 5); decimal incl. stake = +1
  function decOdds(r) { return r.oddsDecimal != null && r.oddsDecimal > 0 ? r.oddsDecimal + 1 : null; }

  // Harville: P(runner i finishes in top m) from win probabilities
  function topM(p, m) {
    const n = p.length, out = new Array(n).fill(0);
    const tot = p.reduce((a, b) => a + b, 0);
    if (m <= 0 || tot <= 0) return out;
    if (m >= n) return out.map(() => 1);
    (function rec(depth, used, prob, rem) {
      if (depth === m || rem <= 0) return;
      for (let i = 0; i < n; i++) {
        if (used[i]) continue;
        const pr = prob * (p[i] / rem);
        out[i] += pr; used[i] = 1;
        rec(depth + 1, used, pr, rem - p[i]);
        used[i] = 0;
      }
    })(0, new Array(n).fill(0), 1, tot);
    return out;
  }
  function placeCount(n) { return n >= 16 ? 4 : n >= 8 ? 3 : n >= 5 ? 2 : 1; }

  // Normalise a prediction race into legs the engine understands.
  // kind: 'win' | 'place'
  function legFromRace(race, kind) {
    const rs = (race.runners || race.ranked || []).filter((r) => r && r.name);
    const pWin = rs.map((r) => Math.max(1e-4, r.pWin || 0));
    const sw = pWin.reduce((a, b) => a + b, 0) || 1;
    const pw = pWin.map((x) => x / sw);
    let qWin = rs.map((r) => (r.pMarket != null ? r.pMarket : null));
    const haveMkt = qWin.filter((x) => x != null).length >= Math.max(3, rs.length * 0.6);
    // unpriced runners: give them a small public share; no market at all → model as proxy
    if (haveMkt) {
      const known = qWin.filter((x) => x != null), minQ = Math.min(...known);
      qWin = qWin.map((x) => (x != null ? x : minQ * 0.7));
    } else qWin = pw.slice();
    const sq = qWin.reduce((a, b) => a + b, 0) || 1;
    qWin = qWin.map((x) => x / sq);
    let p = pw, q = qWin;
    if (kind === 'place') {
      const m = placeCount(rs.length);
      p = rs.map((r, i) => (r.pPlace != null ? r.pPlace : topM(pw, m)[i]));
      q = topM(qWin, m);
    }
    return {
      id: race.id, race: race.race, track: race.track, time: race.time || null,
      market: haveMkt, kind,
      runners: rs.map((r, i) => ({ no: r.no ?? null, name: r.name, p: p[i], q: Math.max(1e-4, q[i]), odds: r.odds || null, dec: decOdds(r), pWin: pw[i] })),
    };
  }

  function ticketStats(legs, sel, takeout) {
    let P = 1, PV = 1, combos = 1, minDiv = 1, maxDiv = 1;
    legs.forEach((leg, i) => {
      const picked = sel[i].map((j) => leg.runners[j]);
      // win legs: picks are exclusive, chances add. Place legs: several picks
      // can place together, so use P(at least one places) (independence approx).
      P *= leg.kind === 'place' ? 1 - picked.reduce((x, r) => x * (1 - r.p), 1) : picked.reduce((s, r) => s + r.p, 0);
      PV *= picked.reduce((s, r) => s + r.p / r.q, 0);
      combos *= picked.length;
      minDiv *= 1 / Math.max(...picked.map((r) => r.q));
      maxDiv *= 1 / Math.min(...picked.map((r) => r.q));
    });
    const keep = 1 - takeout;
    return { P, D: P > 0 ? (keep * PV) / P : 0, EV: keep * PV / combos, combos, minDiv: keep * minDiv, maxDiv: keep * maxDiv };
  }

  // Exact payout stats with a POOL CAP: a winning combination can never pay
  // more than the net pool (that's what a sole winner gets). Enumerates every
  // combination on the ticket (tickets are budget-bounded, so this is small).
  function cappedStats(legs, sel, takeout, unit, pool) {
    const keep = 1 - takeout, cap = pool > 0 ? (pool * keep) / unit : Infinity; // per-unit dividend cap
    const base = ticketStats(legs, sel, takeout);
    if (!isFinite(cap) || base.combos > 50000) {
      return { ...base, D: Math.min(base.D, cap), minDiv: Math.min(base.minDiv, cap), maxDiv: Math.min(base.maxDiv, cap) };
    }
    let wP = 0, wD = 0, minD = Infinity, maxD = 0;
    (function rec(i, p, q) {
      if (i === legs.length) {
        const d = Math.min(cap, keep / q);
        wP += p; wD += p * d; if (d < minD) minD = d; if (d > maxD) maxD = d;
        return;
      }
      for (const j of sel[i]) { const r = legs[i].runners[j]; rec(i + 1, p * r.p, q * r.q); }
    })(0, 1, 1);
    return { ...base, D: wP > 0 ? wD / wP : 0, minDiv: minD, maxDiv: maxD };
  }

  // legs: [leg], opts: { budget, unit, goal, takeout, pool, maxPerLeg, bankers:{legIndex:runnerIndex} }
  function optimisePool(legs, opts) {
    const budget = +opts.budget || 0, unit = +opts.unit || 1, takeout = opts.takeout ?? 0.25;
    const lam = LAMBDA[opts.goal] ?? 0.5;
    const maxPer = opts.maxPerLeg || 12;
    const pool = +opts.pool || 0;
    const stats = (s2) => cappedStats(legs, s2, takeout, unit, pool);
    const obj = (st) => Math.log(Math.max(st.P, 1e-300)) + lam * Math.log(Math.max(st.D, 1e-300));
    // order candidates per leg: by p for 'likely', by a blend toward value otherwise
    const order = legs.map((leg) => leg.runners.map((r, j) => j).sort((a, b) => {
      const A = leg.runners[a], B = leg.runners[b];
      const sa = Math.log(A.p) + lam * Math.log(A.p / A.q), sb = Math.log(B.p) + lam * Math.log(B.p / B.q);
      return sb - sa;
    }));
    const sel = legs.map((leg, i) => [order[i][0]]);
    if (unit * 1 > budget) return { error: `Budget R${budget} is below one unit (R${unit}).` };
    for (;;) {
      const cur = stats(sel), curObj = obj(cur);
      let best = null;
      for (let i = 0; i < legs.length; i++) {
        if (opts.bankers && opts.bankers[i] != null) continue;
        if (sel[i].length >= Math.min(maxPer, legs[i].runners.length)) continue;
        // try every unpicked runner in this leg, take the best one
        for (const j of order[i]) {
          if (sel[i].includes(j)) continue;
          const trial = sel.map((s, k) => (k === i ? [...s, j] : s));
          if (unit * cur.combos * (sel[i].length + 1) / sel[i].length > budget) continue;
          const st = stats(trial);
          const gain = (obj(st) - curObj) / Math.log((sel[i].length + 1) / sel[i].length);
          if (gain > 0 && (!best || gain > best.gain)) best = { i, j, gain };
        }
      }
      if (!best) break;
      sel[best.i].push(best.j);
    }
    const st = stats(sel);
    return {
      legs: legs.map((leg, i) => ({
        race: leg.race, track: leg.track, time: leg.time, market: leg.market,
        picks: sel[i].map((j) => leg.runners[j]).sort((a, b) => b.p - a.p),
        legChance: leg.kind === 'place' ? 1 - sel[i].reduce((x, j) => x * (1 - leg.runners[j].p), 1) : sel[i].reduce((s, j) => s + leg.runners[j].p, 0),
      })),
      combos: st.combos, cost: +(st.combos * unit).toFixed(2), unit,
      P: st.P, oneIn: st.P > 0 ? Math.round(1 / st.P) : null,
      estDividend: st.D * unit, minDividend: st.minDiv * unit, maxDividend: st.maxDiv * unit,
      expectedReturn: st.P * st.D * unit, // per ticket, model's view
      takeout, pool,
    };
  }

  // Fixed-odds accumulator that reaches a TARGET payout with the best chance.
  // Each leg independently picks the runner maximising log p + μ·log(odds);
  // μ is raised until stake × Π odds ≥ target. Needs prices: card odds, or
  // "fair" odds from the model with a bookmaker margin when a race has none.
  function targetAccumulator(legsIn, opts) {
    const stake = +opts.stake || 10, target = +opts.target || 1e6, margin = opts.margin ?? 0.2;
    const legs = legsIn.map((leg) => ({
      ...leg,
      runners: leg.runners.map((r) => ({ ...r, price: r.dec || Math.max(1.05, (1 - margin) / Math.max(r.pWin, 1e-3)), estPrice: !r.dec })),
    }));
    const pickAt = (mu) => legs.map((leg) => leg.runners.reduce((best, r) => {
      const v = Math.log(r.pWin) + mu * Math.log(r.price);
      return !best || v > best.v ? { r, v } : best;
    }, null).r);
    const payout = (picks) => stake * picks.reduce((x, r) => x * r.price, 1);
    let lo = 0, hi = 0.01, picks = pickAt(0);
    if (payout(picks) < target) {
      while (payout(pickAt(hi)) < target && hi < 50) hi *= 2;
      for (let k = 0; k < 50; k++) { const mid = (lo + hi) / 2; if (payout(pickAt(mid)) >= target) hi = mid; else lo = mid; }
      picks = pickAt(hi);
      // refine: the μ-step can overshoot — swap legs back to likelier runners
      // while the payout still clears the target
      for (let improved = true; improved;) {
        improved = false;
        let best = null;
        legs.forEach((leg, i) => {
          for (const r of leg.runners) {
            if (r.pWin <= picks[i].pWin) continue;
            const trial = picks.map((x, k) => (k === i ? r : x));
            if (payout(trial) < target) continue;
            const gain = Math.log(r.pWin / picks[i].pWin);
            if (!best || gain > best.gain) best = { i, r, gain };
          }
        });
        if (best) { picks = picks.map((x, k) => (k === best.i ? best.r : x)); improved = true; }
      }
    }
    const P = picks.reduce((x, r) => x * r.pWin, 1);
    return {
      legs: legs.map((leg, i) => ({ race: leg.race, track: leg.track, time: leg.time, pick: picks[i] })),
      stake, payout: payout(picks), P, oneIn: P > 0 ? Math.round(1 / P) : null,
      expectedReturn: P * payout(picks), reached: payout(picks) >= target,
      estimatedPrices: picks.some((r) => r.estPrice),
    };
  }

  // Exact Harville chance that the first k finishers come from `set` (indices), any order.
  function boxChance(p, set, k) {
    const tot = p.reduce((a, b) => a + b, 0);
    let P = 0;
    (function rec(depth, used, prob, rem) {
      if (depth === k) { P += prob; return; }
      for (const i of set) {
        if (used[i]) continue;
        used[i] = 1; rec(depth + 1, used, prob * p[i] / rem, rem - p[i]); used[i] = 0;
      }
    })(0, {}, 1, tot);
    return P;
  }
  // Average public (Harville on q) probability of the winning order given a hit.
  function boxPublic(p, q, set, k) {
    const tp = p.reduce((a, b) => a + b, 0), tq = q.reduce((a, b) => a + b, 0);
    let wSum = 0, divSum = 0;
    (function rec(depth, used, pp, qq, remP, remQ) {
      if (depth === k) { wSum += pp; divSum += pp / qq; return; }
      for (const i of set) {
        if (used[i]) continue;
        used[i] = 1; rec(depth + 1, used, pp * p[i] / remP, qq * q[i] / remQ, remP - p[i], remQ - q[i]); used[i] = 0;
      }
    })(0, {}, 1, 1, tp, tq);
    return wSum > 0 ? divSum / wSum : 0; // E[1/q_combo | hit]
  }
  const perms = (n, k) => { let x = 1; for (let i = 0; i < k; i++) x *= (n - i); return x; };

  // Trifecta (k=3) / Quartet (k=4) box suggestions for one race.
  function exoticBoxes(leg, k, opts = {}) {
    const unit = +opts.unit || 1, takeout = opts.takeout ?? 0.25;
    const cap = +opts.pool > 0 ? (+opts.pool * (1 - takeout)) / unit : Infinity;
    const rs = leg.runners, n = rs.length;
    if (n < k) return [];
    const p = rs.map((r) => r.pWin), q = rs.map((r) => r.q);
    const byP = rs.map((r, i) => i).sort((a, b) => p[b] - p[a]);
    const byVal = rs.map((r, i) => i).filter((i) => i !== byP[0]).sort((a, b) => (Math.log(p[b]) + Math.log(p[b] / q[b])) - (Math.log(p[a]) + Math.log(p[a] / q[a])));
    const out = [];
    const mk = (label, set) => {
      const P = boxChance(p, set, k), avgInvQ = boxPublic(p, q, set, k);
      out.push({ label, picks: set.map((i) => rs[i]), combos: perms(set.length, k), cost: perms(set.length, k) * unit,
        P, oneIn: P > 0 ? Math.round(1 / P) : null, estDividend: Math.min(cap, (1 - takeout) * avgInvQ) * unit });
    };
    for (let size = k; size <= Math.min(n, k + 3); size++) mk(`Box top ${size}`, byP.slice(0, size));
    if (byVal.length >= k + 1) mk(`Roughie box (no favourite, ${k + 1})`, byVal.slice(0, k + 1));
    return out;
  }

  // Normal bets: best singles + value roughies across a set of races.
  function normalBets(races) {
    const win = [], place = [], roughies = [];
    for (const race of races) {
      const leg = legFromRace(race, 'win'), pl = legFromRace(race, 'place');
      leg.runners.forEach((r, i) => {
        const row = { race: race.race, track: race.track, time: race.time || null, name: r.name, no: r.no,
          pWin: r.pWin, pPlace: pl.runners[i].p, odds: r.odds, dec: r.dec, qWin: leg.market ? r.q : null };
        win.push(row); place.push(row);
        if (leg.market && r.dec && r.dec >= 9 && r.pWin > r.q) roughies.push({ ...row, edge: r.pWin - r.q });
      });
    }
    return {
      win: win.sort((a, b) => b.pWin - a.pWin).slice(0, 8),
      place: place.sort((a, b) => b.pPlace - a.pPlace).slice(0, 8),
      roughies: roughies.sort((a, b) => b.edge - a.edge).slice(0, 10),
    };
  }

  return { legFromRace, optimisePool, targetAccumulator, exoticBoxes, normalBets, ticketStats, boxChance, topM, placeCount };
});
