#!/usr/bin/env node
'use strict';

// fetch-results.js — pull SA results from Sporting Life and log them.
//
// ⚠ Sporting Life's terms and conditions prohibit "data capture including,
// but not limited to, screen scraping". Don't run this without their
// permission; the preferred results path is a pasted grid
// (scripts/import-results.js).
//
//   node scripts/fetch-results.js                      # since the last logged meeting → today
//   node scripts/fetch-results.js --from 2026-08-01 --to 2026-08-31
//   node scripts/fetch-results.js --track kenilworth,durbanville
//   node scripts/fetch-results.js --dry-run            # list what would be logged
//   options: --no-push  --no-backfill  --refresh (ignore cache)
//            --enrich-only (only fill gaps on meetings already logged; add nothing new)
//            --no-discover (skip crawling for hidden meetings — see sportinglife.discoverMeetings)
//
// For every SA meeting Sporting Life carries, in DATE ORDER:
//   • meeting already in the formbook → ENRICH: fill missing distance, going,
//     class, SP, draw, weight, jockey/trainer on the logged runs (never
//     duplicates a run).
//   • new meeting → for each race with no prediction yet, BACKFILL one
//     walk-forward (only data dated before the race is visible, no odds fed
//     in), then log the result: form, head-to-head, strike rate, CLV.
//   • a card you already predicted (racecard upload) is matched by runner
//     overlap and settled against that prediction.
// Normalised results are cached under data/results/sportinglife/ so a re-run
// is offline and reproducible.

const fs = require('fs');
const path = require('path');
const fb = require('./lib/formbook');
const sl = require('./lib/sportinglife');
const { normalizeName, sameTrack, canonicalTrack } = require('./lib/names');
const { backfillPredict } = require('./lib/backfill');
const { syncDashboard } = require('./lib/sync-dashboard');
const { autoPush } = require('./lib/autopush');

const CACHE = path.join(fb.ROOT, 'data', 'results', 'sportinglife');

const addDays = (d, n) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const today = () => new Date().toISOString().slice(0, 10);

function lastLoggedDate(book) {
  let last = '';
  for (const h of Object.values(book.horses)) for (const r of h.runs || []) if ((r.date || '') > last) last = r.date;
  return last || null;
}

// Predictions already on disk for a date (from racecard uploads / earlier backfills).
function predictionsOn(date) {
  const dir = path.join(fb.ROOT, 'data', 'predictions');
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.startsWith(date) || !f.endsWith('.json')) continue;
    try {
      const p = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (p.date === date) out.push({ id: p.id, track: p.track, race: p.race, names: new Set((p.ranked || []).map((r) => normalizeName(r.name))) });
    } catch { /* skip */ }
  }
  return out;
}

// Races already logged in the book for a date+course: [{ track, race, names:Set }]
function loggedRacesOn(book, date, course) {
  const m = {};
  for (const [key, h] of Object.entries(book.horses)) {
    for (const r of h.runs || []) {
      if (r.date !== date || !sameTrack(r.track, course)) continue;
      const k = `${r.track}|${r.race}`;
      (m[k] = m[k] || { track: r.track, race: r.race, names: new Set() }).names.add(key);
    }
  }
  return Object.values(m);
}

function bestOverlap(finishers, candidates) {
  let best = null, score = 0;
  for (const c of candidates) {
    const n = finishers.reduce((s, f) => s + (c.names.has(normalizeName(f.name)) ? 1 : 0), 0);
    if (n > score) { score = n; best = c; }
  }
  return score >= Math.min(3, Math.ceil(finishers.length / 2)) ? best : null;
}

async function loadMeeting(date, meeting, refresh) {
  const file = path.join(CACHE, `${date}-${canonicalTrack(meeting.course).toLowerCase().replace(/\s+/g, '-')}.json`);
  if (!refresh && fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const races = [];
  for (let i = 0; i < meeting.races.length; i++) {
    const r = meeting.races[i];
    if (r.stage !== 'WEIGHEDIN') continue; // not run / not official yet
    const raw = await sl.fetchRace(date, meeting.course, r);
    races.push(sl.toResult(raw, { date, track: meeting.course, raceNo: i + 1 }));
    await sl.sleep(400);
  }
  const complete = races.length && races.length === meeting.races.length;
  if (complete) { fs.mkdirSync(CACHE, { recursive: true }); fs.writeFileSync(file, JSON.stringify(races, null, 2) + '\n'); }
  return races;
}

// Fill gaps on runs (and head-to-head records) already in the book.
function enrich(book, logged, res) {
  let runs = 0;
  const fill = (obj, k, v) => { if (v != null && (obj[k] == null || obj[k] === '')) { obj[k] = v; return 1; } return 0; };
  for (const f of res.finishers) {
    const h = book.horses[normalizeName(f.name)];
    if (!h) continue;
    const run = (h.runs || []).find((r) => r.date === res.date && r.track === logged.track && r.race === logged.race);
    if (!run) continue;
    let c = 0;
    c += fill(run, 'distance', res.distance); c += fill(run, 'going', res.going);
    if (run.classLabel == null && res.classLabel) { run.classLabel = res.classLabel; run.classType = res.classType; run.classRank = res.classRank; c++; }
    c += fill(run, 'sp', f.sp); c += fill(run, 'oddsDecimal', f.oddsDecimal);
    c += fill(run, 'draw', f.draw); c += fill(run, 'weight', f.weight);
    c += fill(run, 'jockey', f.jockey); c += fill(run, 'trainer', f.trainer);
    if (c) runs++;
  }
  // race-level facts apply to every runner in the race, even ones whose name
  // is spelled differently in the two sources
  for (const h of Object.values(book.horses)) {
    for (const run of h.runs || []) {
      if (run.date !== res.date || run.track !== logged.track || run.race !== logged.race) continue;
      let c = fill(run, 'distance', res.distance) + fill(run, 'going', res.going);
      if (run.classLabel == null && res.classLabel) { run.classLabel = res.classLabel; run.classType = res.classType; run.classRank = res.classRank; c++; }
      if (c) runs++;
    }
  }
  for (const arr of Object.values(book.headToHead)) {
    for (const m of arr) {
      if (m.date === res.date && m.track === logged.track && m.race === logged.race) {
        if (m.distance == null) m.distance = res.distance;
        if (m.going == null) m.going = res.going;
      }
    }
  }
  return runs;
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const noPush = args.includes('--no-push'), dry = args.includes('--dry-run');
  const noBackfill = args.includes('--no-backfill'), refresh = args.includes('--refresh');
  const enrichOnly = args.includes('--enrich-only');
  // Cape circuit only by default (the formbook is Cape-focused — see
  // scripts/keep-circuit.js); --all-tracks for every SA meeting.
  const trackFilter = args.includes('--all-tracks') ? []
    : (opt('--track') || 'kenilworth,durbanville').split(',').map((s) => s.trim()).filter(Boolean);

  const book = fb.load();
  const last = lastLoggedDate(book);
  const from = opt('--from') || (last ? addDays(last, 1) : addDays(today(), -7));
  const to = opt('--to') || today();
  console.log(`Sporting Life SA results ${from} → ${to}${trackFilter.length ? ` (tracks: ${trackFilter.join(', ')})` : ''}`);

  let meetingsSeen = 0, logged = 0, backfilled = 0, enrichedRuns = 0, settled = 0;
  // Hidden meetings: not in the day index, found by crawling runners' previous
  // races outward from SA races we know (cached meetings + today's index).
  const extra = {};
  if (!args.includes('--no-discover') && !enrichOnly && !dry) {
    const seeds = [], known = new Set();
    for (const f of fs.existsSync(CACHE) ? fs.readdirSync(CACHE) : []) {
      try {
        const races = JSON.parse(fs.readFileSync(path.join(CACHE, f), 'utf8'));
        if (!races.length) continue;
        known.add(`${races[0].date}|${canonicalTrack(races[0].track)}`);
        if (races[0].date >= addDays(from, -60) && races[0].sourceRaceId) seeds.push({ id: races[races.length - 1].sourceRaceId, date: races[0].date, course: races[0].track });
      } catch { /* skip */ }
    }
    for (let d = from; d <= to; d = addDays(d, 1)) {
      try {
        for (const mt of await sl.listSaMeetings(d)) {
          known.add(`${d}|${canonicalTrack(mt.course)}`);
          if (mt.races[0]) seeds.push({ id: mt.races[mt.races.length - 1].id, date: d, course: mt.course });
        }
      } catch { /* skip day */ }
      await sl.sleep(200);
    }
    console.log(`Crawling for hidden meetings from ${seeds.length} seed races…`);
    const found = (await sl.discoverMeetings({ seeds, from, to, knownKeys: known, canon: canonicalTrack, log: console.log }))
      .filter((m) => !trackFilter.length || trackFilter.some((t) => canonicalTrack(m.course).toLowerCase().includes(t.toLowerCase())));
    for (const m of found) (extra[m.date] = extra[m.date] || []).push(m);
    console.log(`  ${found.length} hidden meeting(s) found.`);
  }

  const loggedDates = new Set();
  for (const h of Object.values(book.horses)) for (const r of h.runs || []) loggedDates.add(r.date);
  for (let d = from; d <= to; d = addDays(d, 1)) {
    if (enrichOnly && !loggedDates.has(d)) continue; // nothing to enrich that day
    let meetings;
    try { meetings = await sl.listSaMeetings(d); } catch (e) { console.log(`  ${d}  ✗ ${e.message}`); meetings = []; }
    for (const m of extra[d] || []) if (!meetings.some((x) => sameTrack(x.course, m.course))) meetings.push(m);
    await sl.sleep(300);
    for (const mt of meetings) {
      if (trackFilter.length && !trackFilter.some((t) => canonicalTrack(mt.course).toLowerCase().includes(t.toLowerCase()))) continue;
      if (mt.abandoned) { console.log(`  ${d}  ${mt.course}: abandoned`); continue; }
      if (enrichOnly && !loggedRacesOn(book, d, mt.course).length) continue;
      meetingsSeen++;
      if (dry) { console.log(`  ${d}  ${mt.course}: ${mt.races.length} races`); continue; }
      let results;
      try { results = await loadMeeting(d, mt, refresh); } catch (e) { console.log(`  ${d}  ${mt.course}: ✗ ${e.message}`); continue; }
      if (!results.length) { console.log(`  ${d}  ${mt.course}: no official results yet`); continue; }

      const already = loggedRacesOn(book, d, mt.course);
      if (already.length) {
        let n = 0;
        for (const res of results) { const lg = bestOverlap(res.finishers, already); if (lg) n += enrich(book, lg, res); }
        enrichedRuns += n;
        console.log(`  ${d}  ${mt.course}: already logged — enriched ${n} runs (distance/going/SP…)`);
        continue;
      }

      const preds = predictionsOn(d).filter((p) => sameTrack(p.track, mt.course));
      console.log(`\n  ${d}  ${mt.course} — ${results.length} races${preds.length ? ` (matching ${preds.length} uploaded predictions)` : ''}`);
      for (const res of results) {
        const p = bestOverlap(res.finishers, preds);
        if (p) { res.track = p.track; res.race = p.race; }
        const id = fb.makePredId(res.date, res.track, res.race);
        let didBackfill = false;
        if (!noBackfill && !fs.existsSync(path.join(fb.ROOT, 'data', 'predictions', `${id}.json`)) && res.finishers.length >= 4) {
          backfillPredict(book, res); didBackfill = true; backfilled++;
        }
        fb.logResult(book, res);
        logged++;
        const lg = book.predictionsLog.find((x) => x.id === id);
        const s = lg && lg.settled ? lg.result : null;
        if (s) settled++;
        const verdict = s ? (s.topPickScratched ? '⊘ pick scratched' : s.topPickWon ? '✓ WON' : s.topPickPlaced ? '~ placed' : '✗ missed') : '';
        console.log(`   ${didBackfill ? '↺' : p ? '•' : ' '} R${res.race} ${String(res.distance || '?')}m ${res.going || ''} — ${res.finishers[0].name} (${res.finishers[0].sp || '?'})${s ? `  | pick ${s.topPick} ${verdict}` : ''}`);
      }
    }
  }
  if (dry) { console.log(`\n${meetingsSeen} meeting(s) available.`); return; }

  const clv = fb.recomputeClosingValues(book);
  fb.save(book);
  const sync = syncDashboard();
  const sr = sync.strikeRate;
  console.log(`\n✓ ${meetingsSeen} meetings: ${logged} races logged (${backfilled} backfilled, ${settled} settled), ${enrichedRuns} older runs enriched; CLV rebuilt on ${clv} races.`);
  console.log(`✓ strike rate ${sr.winPct}% win / ${sr.placePct}% place over ${sr.settled} settled.`);
  if (sr.readiness) console.log(`${sr.readiness.green ? '🟢 BETTING GREEN LIGHT' : '🔴 not bet-ready'} — ${sr.readiness.passed}/${sr.readiness.total} signals`);
  if (!noPush && (logged || enrichedRuns)) autoPush(`fetch-results: ${from}→${to} (${logged} races, ${enrichedRuns} enriched)`);
}

main().catch((e) => { console.error('✗', e.message); process.exit(1); });
