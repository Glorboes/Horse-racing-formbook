'use strict';

// Sporting Life results adapter (South African meetings).
//
// sportinglife.com is server-rendered Next.js: every page embeds its data as
// JSON in <script id="__NEXT_DATA__">, so no HTML scraping/selectors needed.
//   /racing/results/<date>                       → meetings + races for a day
//   /racing/results/<date>/<course>/<id>/<slug>  → one race, every ride
//
// Coverage: Sporting Life carries the SA meetings that are broadcast in the
// UK — typically 1–3 a week, not every SA meeting. Anything it doesn't carry
// still needs a pasted Computaform/Formgrids grid (scripts/import-results.js).

const { execFileSync } = require('child_process');
const { classify } = require('./parse-racecard');

const BASE = 'https://www.sportinglife.com';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// ---- transport -------------------------------------------------------------
// Node's built-in fetch ignores HTTPS_PROXY, so behind a proxy use curl
// (which honours it); otherwise plain fetch.
async function getText(url) {
  const proxied = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (proxied) {
    return execFileSync('curl', ['-sS', '-L', '--fail', '-m', '45', '-A', UA, url],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  }
  const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getNextData(url, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const html = await getText(url);
      const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
      if (!m) throw new Error(`no __NEXT_DATA__ in ${url}`);
      return JSON.parse(m[1]).props.pageProps;
    } catch (e) { lastErr = e; await sleep(1500 * (i + 1)); }
  }
  throw lastErr;
}

// ---- unit conversions --------------------------------------------------------
// "6f 211y" / "1m 2f 5y" / "5f" → metres. SA trips are metric and the site
// converts them to imperial, so round to 10m and snap to a round 50m within 12m
// ("1m" = 1609m → 1600, "6f 47y" = 1250).
function distanceToMetres(s) {
  if (!s) return null;
  const m = /(\d+)\s*m(?!\w)/.exec(s), f = /(\d+)\s*f/.exec(s), y = /(\d+)\s*y/.exec(s);
  const yards = (m ? +m[1] * 1760 : 0) + (f ? +f[1] * 220 : 0) + (y ? +y[1] : 0);
  if (!yards) return null;
  const metres = yards * 0.9144;
  const r50 = Math.round(metres / 50) * 50;
  return Math.abs(metres - r50) <= 12 ? r50 : Math.round(metres / 10) * 10;
}
// "9-6" (stones-pounds) → kg to the nearest 0.5 (SA weights are in kg).
function stLbToKg(s) {
  const m = /^(\d+)-(\d+)$/.exec(String(s || '').trim());
  if (!m) return null;
  return Math.round(((+m[1] * 14 + +m[2]) * 0.45359237) * 2) / 2;
}
// Fractional SP "9/4" → true decimal odds incl. stake (3.25). "Evs" → 2.
function spToDecimal(s) {
  const t = String(s || '').trim().toLowerCase();
  if (t === 'evs' || t === 'evens') return 2;
  const m = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(t);
  return m && +m[2] > 0 ? +(+m[1] / +m[2] + 1).toFixed(3) : null;
}
// Beaten distance to the horse in front, as written on results.
const MARGIN_WORDS = { dht: 0, nse: 0.05, 'sht-hd': 0.1, shd: 0.1, sh: 0.1, hd: 0.2, snk: 0.25, nk: 0.3, dist: 25 };
const FRACTIONS = { '¼': 0.25, '½': 0.5, '¾': 0.75, '⅓': 0.33, '⅔': 0.67 };
function marginToLengths(s) {
  if (s == null) return null;
  let t = String(s).trim().toLowerCase();
  if (!t) return null;
  if (t in MARGIN_WORDS) return MARGIN_WORDS[t];
  let total = 0;
  for (const [ch, v] of Object.entries(FRACTIONS)) if (t.includes(ch)) { total += v; t = t.replace(ch, ' '); }
  const frac = /(\d+)\/(\d+)/.exec(t);
  if (frac) { total += +frac[1] / +frac[2]; t = t.replace(frac[0], ' '); }
  const whole = /(\d+(?:\.\d+)?)/.exec(t);
  if (whole) total += +whole[1];
  return total || (whole || frac ? 0 : null);
}
// Race times in the page JSON are UTC (the site renders them in the viewer's
// zone); SA is UTC+2 all year, no daylight saving.
function utcToSast(hhmm) {
  if (!/^\d{1,2}:\d{2}$/.test(hhmm || '')) return hhmm || null;
  const [h, m] = hhmm.split(':').map(Number);
  const mins = (h * 60 + m + 120) % 1440;
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}

const slugify = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// ---- API -----------------------------------------------------------------------
// SA meetings on a date: [{ course, meetingId, abandoned, races:[{ id, name, time, distance, going, stage }] }]
async function listSaMeetings(date) {
  const pp = await getNextData(`${BASE}/racing/results/${date}`);
  return (pp.meetings || [])
    .filter((m) => m.meeting_summary && m.meeting_summary.course
      && ((m.meeting_summary.course.country || {}).long_name === 'South Africa'))
    .map((m) => ({
      course: m.meeting_summary.course.name,
      meetingId: m.meeting_summary.meeting_reference && m.meeting_summary.meeting_reference.id,
      going: m.meeting_summary.going || null,
      abandoned: !!m.meeting_summary.abandoned,
      races: (m.races || []).map((r) => ({
        id: r.race_summary_reference && r.race_summary_reference.id,
        name: r.name, time: r.time, distance: r.distance, going: r.going, stage: r.race_stage,
      })).sort((a, b) => String(a.time).localeCompare(String(b.time))),
    }));
}

// ---- discovery of hidden meetings -----------------------------------------
// Some SA meetings are marked hidden and never appear in the per-day index,
// though their race pages (and results) exist. Every runner on a race page
// lists its previous races (id, date, course), so crawling outward from known
// SA races finds them. A race page also carries its whole meeting's race list.
const SA_COURSES = /kenilworth|durbanville|turffontein|vaal|scottsville|greyville|fairview|flamingo|kimberley/i;

async function fetchRacePageById(id, date = '2026-01-01', course = 'x') {
  return getNextData(`${BASE}/racing/results/${date}/${slugify(course) || 'x'}/${id}/race`);
}
function meetingFromPage(pp) {
  const m = Array.isArray(pp.meeting) ? pp.meeting[0] : pp.meeting;
  if (!m || !m.meeting_summary) return null;
  return {
    course: m.meeting_summary.course.name,
    date: m.meeting_summary.date,
    meetingId: m.meeting_summary.meeting_reference && m.meeting_summary.meeting_reference.id,
    hidden: m.meeting_summary.visible === false,
    abandoned: !!m.meeting_summary.abandoned,
    races: (m.races || []).map((r) => ({
      id: r.race_summary_reference && r.race_summary_reference.id,
      name: r.name, time: r.time, distance: r.distance, going: r.going, stage: r.race_stage,
    })).sort((a, b) => String(a.time).localeCompare(String(b.time))),
  };
}
function previousRaceRefs(pp) {
  const out = [];
  for (const r of (pp.race && pp.race.rides) || []) {
    for (const x of (r.horse && r.horse.previous_results) || []) {
      if (x.race_id && x.date && x.course_name && SA_COURSES.test(x.course_name)) out.push({ id: x.race_id, date: x.date, course: x.course_name });
    }
  }
  return out;
}
// seeds: [{ id, date, course }] known SA race ids. Returns meetings in range
// that are NOT in `knownKeys` (Set of "date|canonicalCourse").
async function discoverMeetings({ seeds, from, to, knownKeys, canon, maxPages = 400, log = () => {} }) {
  const seenMeet = new Set(knownKeys);
  const found = [];
  const queue = [...seeds];
  const seenRace = new Set();
  let pages = 0;
  while (queue.length && pages < maxPages) {
    const ref = queue.shift();
    if (seenRace.has(ref.id)) continue;
    seenRace.add(ref.id);
    let pp;
    try { pp = await fetchRacePageById(ref.id, ref.date, ref.course); pages++; } catch { continue; }
    await sleep(300);
    const mt = meetingFromPage(pp);
    for (const r of previousRaceRefs(pp)) {
      if (r.date < from || r.date > to) continue;
      const k = `${r.date}|${canon(r.course)}`;
      if (seenMeet.has(k)) continue;
      seenMeet.add(k);
      queue.push(r); // fetch it to learn the meeting's race list
    }
    if (mt && mt.date >= from && mt.date <= to && !knownKeys.has(`${mt.date}|${canon(mt.course)}`)
        && !found.some((f) => f.date === mt.date && canon(f.course) === canon(mt.course))) {
      found.push(mt);
      log(`    found ${mt.date} ${mt.course} (${mt.races.length} races${mt.hidden ? ', hidden' : ''})`);
      // its other races carry more horses → more links
      for (const r of mt.races.slice(0, 3)) if (!seenRace.has(r.id)) queue.push({ id: r.id, date: mt.date, course: mt.course });
    }
  }
  return found.sort((a, b) => a.date.localeCompare(b.date));
}

// One race → a formbook result object (see formbook.logResult).
async function fetchRace(date, course, race) {
  const url = `${BASE}/racing/results/${date}/${slugify(course)}/${race.id}/${slugify(race.name) || 'race'}`;
  const pp = await getNextData(url);
  return pp.race;
}
// Race page with everything (for the horse-profile/research tooling).
async function fetchRaceFull(date, course, raceId) {
  return getNextData(`${BASE}/racing/results/${date}/${slugify(course) || 'x'}/${raceId}/race`);
}

function toResult(raw, { date, track, raceNo }) {
  const sum = raw.race_summary || {};
  const rides = raw.rides || [];
  const ran = rides.filter((r) => r.ride_status === 'RUNNER');
  const finished = ran.filter((r) => r.finish_position > 0).sort((a, b) => a.finish_position - b.finish_position);
  const dnf = ran.filter((r) => !(r.finish_position > 0)); // pulled up / fell / unplaced-unknown
  const rows = [...finished, ...dnf];
  const cls = classify(sum.name || '');
  const finishers = rows.map((r, i) => {
    const done = r.finish_position > 0;
    let gap = i === 0 ? 0 : marginToLengths(r.finish_distance);
    if (!done) gap = 25;
    if (gap == null || !Number.isFinite(gap)) gap = 0;
    return {
      name: r.horse.name,
      finish: done ? r.finish_position : finished.length + 1 + dnf.indexOf(r),
      marginLengths: +Math.min(25, gap).toFixed(2),
      jockey: (r.jockey && r.jockey.name) || null,
      trainer: (r.trainer && r.trainer.name) || null,
      weight: stLbToKg(r.handicap),
      draw: r.draw_number > 0 ? r.draw_number : null,
      sp: (r.betting && r.betting.current_odds) || null,
      oddsDecimal: spToDecimal(r.betting && r.betting.current_odds),
      favourite: !!(r.betting && r.betting.favourite && r.betting.favourite.betting_favourite),
      completed: done,
    };
  });
  const nonRunners = rides.filter((r) => r.ride_status !== 'RUNNER').map((r) => r.horse.name);
  return {
    date, track, race: raceNo,
    time: utcToSast(sum.time),
    distance: distanceToMetres(sum.distance),
    going: sum.going || null,
    surface: sum.course_surface && sum.course_surface.surface ? sum.course_surface.surface.toLowerCase() : null,
    raceName: sum.name || null,
    classLabel: cls.label || null, classType: cls.type, classRank: cls.rank,
    winningTime: sum.winning_time || null,
    nonRunners,
    source: 'sportinglife',
    sourceRaceId: sum.race_summary_reference ? sum.race_summary_reference.id : null,
    finishers,
  };
}

module.exports = {
  listSaMeetings, fetchRace, fetchRaceFull, toResult, discoverMeetings, meetingFromPage, previousRaceRefs, SA_COURSES,
  distanceToMetres, stLbToKg, spToDecimal, marginToLengths, utcToSast, sleep,
};
