'use strict';

// Horise results adapter (www.horise.com/track/<course>/<date>/).
//
// Horise's robots.txt allows all crawlers and the site presents its results
// as free, public racing information. Each meeting page lists every race as
// an <h2> heading ("R1 [<UTC time>] <title> <dist>m: <GOING>") followed by a
// table of runners in finishing order: runner, jockey, SP (decimal, incl.
// stake, e.g. "$5.00") and the margin to the horse in front (the winner's
// cell holds the race time). Coverage of SA meetings is partial.

const { execFileSync } = require('child_process');
const { classify } = require('./parse-racecard');

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

async function getText(url) {
  if (process.env.HTTPS_PROXY || process.env.https_proxy) {
    try {
      return execFileSync('curl', ['-sS', '-L', '--fail', '-m', '45', '-A', UA, url], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    } catch (e) { if (/404/.test(String(e.stderr || e.message))) return null; throw e; }
  }
  const res = await fetch(url, { headers: { 'user-agent': UA } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

const decode = (s) => String(s || '')
  .replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#0?39;|&rsquo;|&#8217;/g, "'")
  .replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

const WORDS = { dh: 0, nose: 0.05, 'short head': 0.1, shd: 0.1, head: 0.2, hd: 0.2, 'short neck': 0.25, neck: 0.3, nk: 0.3 };
function marginToLengths(s) {
  const t = String(s || '').trim().toLowerCase();
  if (t in WORDS) return WORDS[t];
  const m = t.match(/^(\d+(?:\.\d+)?)\s*l$/);
  if (m) return Math.min(25, +m[1]); // 99L = tailed off / pulled up
  return null;
}

// HTML of one meeting page → [{ race, utc, title, distance, going, rows:[{name,jockey,sp,margin}] }]
function parseMeeting(html) {
  const races = [];
  const re = /<h2[^>]*>\s*R(\d+)\s*\[([^\]]+)\]\s*([\s\S]*?)<\/h2>([\s\S]*?)(?=<h2|$)/g;
  let m;
  while ((m = re.exec(html))) {
    const head = decode(m[3]);
    const hm = head.match(/^(.*?)\s+(\d{3,4})m:\s*(.*)$/);
    const table = (m[4].match(/<tbody>([\s\S]*?)<\/tbody>/) || [])[1] || '';
    const rows = [];
    for (const tr of table.match(/<tr[\s\S]*?<\/tr>/g) || []) {
      const tds = (tr.match(/<td[\s\S]*?<\/td>/g) || []);
      if (tds.length < 5) continue;
      const name = decode((tds[0].match(/<a [^>]*>([\s\S]*?)<\/a>/) || [])[1] || tds[0].replace(/<svg[\s\S]*?<\/svg>/, ''));
      const pos = parseInt(decode((tds[0].match(/<text[^>]*>([\s\S]*?)<\/text>/) || [])[1]), 10);
      rows.push({ name, pos: Number.isFinite(pos) ? pos : null, jockey: decode(tds[1]) || null, sp: decode(tds[3]), margin: decode(tds[4]) });
    }
    races.push({ race: +m[1], utc: m[2].trim(), title: hm ? hm[1] : head, distance: hm ? +hm[2] : null,
      going: hm ? hm[3].toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : null, rows });
  }
  return races;
}

// SA is UTC+2.
function utcToSast(utc) {
  const m = String(utc || '').match(/(\d{2}):(\d{2})/);
  if (!m) return null;
  const mins = (+m[1] * 60 + +m[2] + 120) % 1440;
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}

// One parsed race → formbook result object (see formbook.logResult).
function toResult(r, { date, track }) {
  const cls = classify(r.title || '');
  let finish = 0;
  const finishers = r.rows.map((row, i) => {
    const gap = i === 0 ? 0 : marginToLengths(row.margin);
    const deadHeat = i > 0 && /^dh$/i.test(row.margin);
    if (!deadHeat) finish = i + 1;
    const sp = (row.sp.match(/(\d+(?:\.\d+)?)/) || [])[1];
    return {
      name: row.name, finish, marginLengths: gap == null ? 0 : +gap.toFixed(2),
      jockey: row.jockey, oddsDecimal: sp ? +(+sp).toFixed(3) : null, sp: sp ? `$${sp}` : null,
    };
  });
  return {
    date, track, race: r.race, time: utcToSast(r.utc), distance: r.distance, going: r.going,
    raceName: r.title, classLabel: cls.label || null, classType: cls.type, classRank: cls.rank,
    source: 'horise', finishers,
  };
}

async function fetchMeeting(course, date) {
  const html = await getText(`https://www.horise.com/track/${course.toLowerCase()}/${date}/`);
  return html ? parseMeeting(html) : null;
}

module.exports = { fetchMeeting, parseMeeting, toResult, marginToLengths, utcToSast };
