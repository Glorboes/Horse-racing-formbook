'use strict';

// Horse-name normalization + fuzzy matching.
// SA racecards and results sites spell names slightly differently
// (case, apostrophes, "(AUS)" country suffixes, spacing). We keep a
// human display name but match on a normalized key.

function normalizeName(raw) {
  if (!raw) return '';
  return String(raw)
    .toUpperCase()
    .replace(/\([A-Z]{2,3}\)/g, ' ') // strip country suffixes e.g. (AUS)
    .replace(/[’'`]/g, '')           // apostrophes
    .replace(/[^A-Z0-9 ]/g, ' ')     // punctuation -> space
    .replace(/\s+/g, ' ')
    .trim();
}

// Head-to-head pair key: order-independent, so A|B === B|A.
function pairKey(a, b) {
  return [normalizeName(a), normalizeName(b)].sort().join('|');
}

// Levenshtein distance for catching renames / typos ("EL BARB" vs "EL-BARB").
function levenshtein(a, b) {
  a = a || ''; b = b || '';
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(
        dp[j] + 1,
        dp[j - 1] + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
      prev = tmp;
    }
  }
  return dp[n];
}

// Find the best matching known horse for a scraped/parsed name.
// Returns { key, score } where score in [0,1]; null if below threshold.
function bestMatch(candidate, knownKeys, threshold = 0.82) {
  const target = normalizeName(candidate);
  if (!target) return null;
  if (knownKeys.includes(target)) return { key: target, score: 1 };
  let best = null;
  for (const key of knownKeys) {
    const dist = levenshtein(target, key);
    const score = 1 - dist / Math.max(target.length, key.length);
    if (!best || score > best.score) best = { key, score };
  }
  if (best && best.score >= threshold) return best;
  return null;
}

// SA racing circuits — tracks in the same circuit share horses/jockeys/trainers.
const CIRCUITS = {
  Cape: ['kenilworth', 'durbanville'],
  Highveld: ['turffontein', 'vaal', 'newmarket'],
  KZN: ['greyville', 'scottsville', 'hollywoodbets greyville', 'hollywoodbets scottsville'],
  'Eastern Cape': ['fairview'],
};
function circuitOf(track) {
  const t = normalizeName(track).toLowerCase();
  for (const [circuit, tracks] of Object.entries(CIRCUITS)) {
    if (tracks.some((x) => t.includes(x))) return circuit;
  }
  return 'Other';
}

// ---------------------------------------------------------------------------
// People (jockeys / trainers). Sources spell the same person differently:
// "Juan Paul V'D Merwe" / "J P v'd Merwe" / "J V'd Merwe", "Craig Zackey" /
// "C Zackey", "Piet/Elbert Steyn" / "Piet / Steyn", apprentice markers like
// "* S Bungane -2.5 kg". Match on first initial + surname so strike rates
// aren't split across spellings. Display names are left untouched.
// ---------------------------------------------------------------------------
const _personCache = new Map();
function personKey(raw) {
  if (!raw) return '';
  const hit = _personCache.get(raw);
  if (hit !== undefined) return hit;
  const k = personKeyRaw(raw);
  _personCache.set(raw, k);
  return k;
}
function personKeyRaw(raw) {
  const s = String(raw)
    .replace(/[-+]\s*\d+(?:\.\d+)?\s*kg/gi, ' ')   // apprentice allowance "-2.5 kg"
    .replace(/^[#*+\s]+/, '')                         // apprentice / claim markers
    .replace(/\([^)]*\)/g, ' ')                       // "(SAF)" etc.
    .toLowerCase()
    .replace(/[’'`.]/g, '')
    .replace(/[^a-z/ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  const first = s.split('/')[0].trim().split(' ')[0];   // first given name of first partner
  const toks = s.replace(/\//g, ' ').split(' ').filter(Boolean);
  const surname = toks[toks.length - 1];
  return toks.length > 1 ? `${first[0]} ${surname}` : surname;
}
function samePerson(a, b) { return !!a && !!b && personKey(a) === personKey(b); }

// ---------------------------------------------------------------------------
// Tracks. The same course appears as "Kenilworth", "HOLLYWOODBETS KENILWORTH",
// "Hollywoodbets Durbanville"... canonicalTrack() gives one comparable name.
// ---------------------------------------------------------------------------
function canonicalTrack(raw) {
  const t = normalizeName(raw).replace(/\bHOLLYWOODBETS\b/g, '').replace(/\bPOLYTRACK\b|\bPOLY\b|\bINSIDE\b|\bSTANDSIDE\b/g, '').replace(/\s+/g, ' ').trim();
  return t.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
}
function sameTrack(a, b) { return !!a && !!b && canonicalTrack(a) === canonicalTrack(b); }

module.exports = { normalizeName, pairKey, levenshtein, bestMatch, circuitOf, CIRCUITS, personKey, samePerson, canonicalTrack, sameTrack };
