/* Shared across index / race / history / horses pages. */
(function (w) {
  'use strict';
  var PASS_HASH = 'e3b678bc0e15c331f500700725a4dcbf8d2f4fe8874a6e19f2ba830f1f9ee965';
  var KEY = 'formbook_unlocked_v1';

  async function sha256(str) {
    var buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
    return [].map.call(new Uint8Array(buf), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  }
  function isUnlocked() { return sessionStorage.getItem(KEY) === '1'; }
  function lockNow() { sessionStorage.removeItem(KEY); location.href = 'index.html'; }

  // Pages other than index redirect here if the session isn't unlocked.
  function requireUnlock() {
    if (!isUnlocked()) { location.replace('index.html'); return false; }
    return true;
  }

  // Wire the #gate form on index.html. Calls onUnlock() once unlocked.
  function initGate(onUnlock) {
    var gate = document.getElementById('gate');
    function open() { if (gate) gate.style.display = 'none'; onUnlock(); }
    if (isUnlocked()) { open(); return; }
    var form = document.getElementById('gateForm');
    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      var v = document.getElementById('pw').value;
      if (await sha256(v) === PASS_HASH) { sessionStorage.setItem(KEY, '1'); open(); }
      else { document.getElementById('err').textContent = 'Incorrect passphrase.'; document.getElementById('pw').select(); }
    });
  }

  // App shell: sticky header (brand + desktop links + lock) and a bottom tab
  // bar on phones. `active` in {races,bets,database,history}.
  var ICONS = {
    races: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="17" rx="3"/><path d="M8 2v4M16 2v4M3 10h18"/></svg>',
    bets: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v3a2 2 0 0 0 0 4v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 0 0-4z"/><path d="M14 5v14" stroke-dasharray="2 2"/></svg>',
    database: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
    history: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="m7 15 4-4 3 3 5-6"/></svg>',
    lock: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>'
  };
  var LINKS = [['index.html', 'races', 'Races'], ['bets.html', 'bets', 'Bets'], ['horses.html', 'database', 'Horses'], ['history.html', 'history', 'History']];
  function loadFont() {
    if (document.getElementById('fb-font')) return;
    var pre = document.createElement('link'); pre.rel = 'preconnect'; pre.href = 'https://fonts.gstatic.com'; pre.crossOrigin = '';
    var l = document.createElement('link'); l.id = 'fb-font'; l.rel = 'stylesheet';
    l.href = 'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap';
    document.head.appendChild(pre); document.head.appendChild(l);
  }
  function renderNav(active) {
    loadFont();
    var el = document.getElementById('nav');
    if (!el) return;
    function link(l) { return '<a href="' + l[0] + '"' + (active === l[1] ? ' class="active" aria-current="page"' : '') + '>' + ICONS[l[1]] + '<span>' + l[2] + '</span></a>'; }
    el.outerHTML =
      '<header class="navbar"><div class="inner">' +
        '<a class="brand" href="index.html"><span class="crest" aria-hidden="true">🐎</span><span>Formbook<small>SA racing</small></span></a>' +
        '<nav class="navlinks" aria-label="Main">' + LINKS.map(link).join('') + '</nav>' +
        '<button class="lock-btn" onclick="Formbook.lockNow()" aria-label="Lock">' + ICONS.lock + '<span>Lock</span></button>' +
      '</div></header>' +
      '<nav class="tabbar" aria-label="Main">' + LINKS.map(link).join('') + '</nav>';
  }

  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); };
  var pct = function (x) { return Math.round((x || 0) * 100); };
  async function fetchJSON(url) { var r = await fetch(url); if (!r.ok) throw new Error(url + ' → ' + r.status); return r.json(); }
  function getParam(k) { return new URLSearchParams(location.search).get(k); }
  function fmtDate(d) { try { return new Date(d + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }); } catch (e) { return d; } }

  w.Formbook = { sha256, isUnlocked, lockNow, requireUnlock, initGate, renderNav, esc, pct, fetchJSON, getParam, fmtDate };
})(window);
