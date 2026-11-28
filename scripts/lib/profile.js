'use strict';

// Horse profile: everything the formbook knows about a horse, condensed into
// splits and plain-English notes. Built from logged runs only, and only runs
// dated BEFORE `asOf` when given (so a profile inside a prediction never shows
// the race's own result or anything later).

const { canonicalTrack } = require('./names');

const DIST_BANDS = [
  { key: 'sprint', label: 'Sprint (≤1100m)', lo: 0, hi: 1100 },
  { key: 'short', label: '1160–1300m', lo: 1101, hi: 1300 },
  { key: 'seven', label: '1400–1500m', lo: 1301, hi: 1500 },
  { key: 'mile', label: '1600–1800m', lo: 1501, hi: 1800 },
  { key: 'middle', label: '1900–2200m', lo: 1801, hi: 2200 },
  { key: 'stay', label: '2400m+', lo: 2201, hi: 99999 },
];
function distBand(d) { return d ? DIST_BANDS.find((b) => d >= b.lo && d <= b.hi) : null; }
function goingGroup(g) {
  const s = String(g || '').toLowerCase();
  if (!s) return null;
  if (/standard|poly|slow|fast/.test(s)) return 'Polytrack';
  if (/heavy/.test(s)) return 'Heavy';
  if (/soft|yielding/.test(s)) return /good to soft/.test(s) ? 'Good to Soft' : 'Soft';
  if (/firm/.test(s)) return 'Firm / Good to Firm';
  if (/good/.test(s)) return 'Good';
  return null;
}
const daysBetween = (a, b) => Math.round((new Date(`${b}T12:00:00Z`) - new Date(`${a}T12:00:00Z`)) / 86400000);
function rec() { return { starts: 0, wins: 0, places: 0 }; }
function add(r, run) { r.starts++; if (run.finish === 1) r.wins++; if (run.finish <= 3) r.places++; }
function fmtRec(r) { return `${r.wins}-${r.places}-${r.starts}`; } // wins-places-starts
function decToFrac(d) {
  if (!(d > 1)) return null;
  const v = d - 1;
  if (v >= 2) return `${Math.round(v)}/1`;
  const nice = [[1, 5], [1, 4], [1, 3], [2, 5], [1, 2], [4, 7], [8, 13], [4, 6], [8, 11], [4, 5], [5, 6], [10, 11], [1, 1], [11, 10], [6, 5], [5, 4], [11, 8], [6, 4], [13, 8], [7, 4], [15, 8]];
  let best = nice[0];
  for (const n of nice) if (Math.abs(n[0] / n[1] - v) < Math.abs(best[0] / best[1] - v)) best = n;
  return best[0] === best[1] ? 'Evs' : `${best[0]}/${best[1]}`;
}

// runs: horse.runs; opts: { asOf, today: {distance, going, track} }
function buildProfile(runsIn, opts = {}) {
  const asOf = opts.asOf || null;
  const runs = (runsIn || []).filter((r) => !asOf || (r.date || '') < asOf)
    .sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  if (!runs.length) return { starts: 0, notes: ['No runs in the formbook yet.'] };

  const all = rec(), byDist = {}, byGoing = {}, byTrack = {};
  let bigPriceWins = 0, favRuns = 0, favWins = 0, spSum = 0, spN = 0;
  for (const r of runs) {
    add(all, r);
    const b = distBand(r.distance); if (b) add(byDist[b.key] = byDist[b.key] || { ...rec(), label: b.label }, r);
    const g = goingGroup(r.going); if (g) add(byGoing[g] = byGoing[g] || rec(), r);
    const t = canonicalTrack(r.track); if (t) add(byTrack[t] = byTrack[t] || rec(), r);
    if (r.oddsDecimal > 1) {
      spSum += r.oddsDecimal; spN++;
      if (r.finish === 1 && r.oddsDecimal >= 11) bigPriceWins++;
    }
  }
  // favourite = shortest SP in that race is not stored per run; approximate with SP ≤ 2/1
  for (const r of runs) if (r.oddsDecimal > 1 && r.oddsDecimal <= 3) { favRuns++; if (r.finish === 1) favWins++; }

  const last = runs[runs.length - 1];
  const ref = asOf || new Date().toISOString().slice(0, 10);
  const daysSince = last.date ? daysBetween(last.date, ref) : null;
  const pos = (r) => (r.field > 1 ? 1 - (r.finish - 1) / (r.field - 1) : 0.5);
  const recent3 = runs.slice(-3), prev3 = runs.slice(-6, -3);
  const avg = (a) => a.reduce((s, r) => s + pos(r), 0) / a.length;
  let trend = 'steady';
  if (recent3.length >= 2 && prev3.length >= 2) {
    const d = avg(recent3) - avg(prev3);
    trend = d > 0.15 ? 'improving' : d < -0.15 ? 'declining' : 'steady';
  }
  const ratings = runs.filter((r) => r.rating != null).map((r) => ({ date: r.date, rating: r.rating }));
  const bestBand = Object.entries(byDist).filter(([, v]) => v.starts >= 2)
    .sort((a, b) => (b[1].wins / b[1].starts + 0.5 * b[1].places / b[1].starts) - (a[1].wins / a[1].starts + 0.5 * a[1].places / a[1].starts))[0];

  // plain-English notes
  const notes = [];
  const t = opts.today || {};
  notes.push(`${all.starts} run${all.starts === 1 ? '' : 's'} logged: ${all.wins} win${all.wins === 1 ? '' : 's'}, ${all.places} in the first three.`);
  if (daysSince != null) {
    const lastTxt = `${last.finish}/${last.field || '?'}${last.finish === 1 ? '' : ` (${last.marginBehindWinner ?? '?'}L back)`} at ${canonicalTrack(last.track)}${last.distance ? ` over ${last.distance}m` : ''}${last.sp ? `, SP ${last.sp}` : ''}`;
    notes.push(`Last ran ${daysSince} day${daysSince === 1 ? '' : 's'} ago: ${lastTxt}.${daysSince > 60 ? ' Returning from a break.' : daysSince <= 10 ? ' Backing up quickly.' : ''}`);
  }
  if (trend !== 'steady') notes.push(trend === 'improving' ? 'Form is improving over the last three runs.' : 'Form has tailed off over the last three runs.');
  if (bestBand) notes.push(`Best trip so far: ${bestBand[1].label} (${fmtRec(bestBand[1])} W-P-runs).`);
  if (t.distance) {
    const b = distBand(t.distance), r = b && byDist[b.key];
    notes.push(r ? `At today's trip band (${b.label}): ${fmtRec(r)}.` : `Untried at today's trip band${b ? ` (${b.label})` : ''}.`);
  }
  if (t.going) {
    const g = goingGroup(t.going), r = g && byGoing[g];
    if (g) notes.push(r ? `On ${g}: ${fmtRec(r)}.` : `No logged run on ${g} going.`);
  }
  if (t.track) {
    const r = byTrack[canonicalTrack(t.track)];
    notes.push(r ? `At ${canonicalTrack(t.track)}: ${fmtRec(r)}.` : `First logged run at ${canonicalTrack(t.track)}.`);
  }
  if (bigPriceWins) notes.push(`Has won at 10/1 or bigger ${bigPriceWins} time${bigPriceWins === 1 ? '' : 's'} — capable of a surprise.`);
  if (favRuns >= 2 && favWins === 0) notes.push(`0 wins from ${favRuns} runs at 2/1 or shorter — has let favourite-backers down.`);
  if (ratings.length >= 2) {
    const dr = ratings[ratings.length - 1].rating - ratings[0].rating;
    if (dr) notes.push(`Merit rating ${dr > 0 ? 'up' : 'down'} ${Math.abs(dr)} (${ratings[0].rating} → ${ratings[ratings.length - 1].rating}).`);
  }

  return {
    starts: all.starts, wins: all.wins, places: all.places,
    winPct: Math.round((100 * all.wins) / all.starts), placePct: Math.round((100 * all.places) / all.starts),
    daysSince, trend,
    avgSp: spN ? decToFrac(spSum / spN) : null,
    bigPriceWins,
    byDistance: Object.values(byDist).map((v) => ({ label: v.label, ...v })),
    byGoing: Object.entries(byGoing).map(([k, v]) => ({ label: k, ...v })),
    byTrack: Object.entries(byTrack).map(([k, v]) => ({ label: k, ...v })),
    ratings,
    lastRuns: runs.slice(-6).reverse().map((r) => ({
      date: r.date, track: canonicalTrack(r.track), distance: r.distance ?? null, going: r.going ?? null,
      classLabel: r.classLabel ?? null, finish: r.finish, field: r.field, margin: r.finish === 1 ? (r.wonBy != null ? -r.wonBy : 0) : r.marginBehindWinner,
      sp: r.sp ?? null, jockey: r.jockey ?? null, weight: r.weight ?? null, draw: r.draw ?? null,
    })),
    notes,
  };
}

module.exports = { buildProfile, distBand, goingGroup, DIST_BANDS };
