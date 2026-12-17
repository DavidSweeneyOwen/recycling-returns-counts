/* =========================================================================
   CheckFire Recycling Returns — Server
   Zero-dependency Node.js app. Run with:  node server.js
   Serves:
     /            office dashboard — pipeline (Awaiting / No SO / Counted / WTN sent / Processed),
                  Monthly accounts, Amendments, Reports, Archive, Customers
     /classic     the pre-redesign dashboard, unchanged — the fail-safe view
     /count       Rec team counter form (PIN login + collection number match)
     /wtn/:id     printable Duty of Care Waste Transfer Note
     /api/receipt-of-waste   Defra 'Report receipt of waste' spreadsheet, filled from the WTNs (receipt-of-waste.js)
   Data:    data.json (created automatically next to this file)
   Config:  config.json (products, codes, WTN settings)
            config.local.json (secrets: web query URL, email, counters, tokens)
   ========================================================================= */
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

function deepMerge(a, b) { for (const k in b) { if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k])) a[k] = deepMerge(a[k] || {}, b[k]); else a[k] = b[k]; } return a; }
const CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
/* Secrets (web query URL, email, counters, API tokens) live in config.local.json —
   gitignored, never committed. Copy config.local.example.json to start. */
const LOCAL_CONF = path.join(__dirname, 'config.local.json');
if (fs.existsSync(LOCAL_CONF)) deepMerge(CONFIG, JSON.parse(fs.readFileSync(LOCAL_CONF, 'utf8')));
/* Cloud hosting: secrets come from environment variables instead of config.local.json */
if (process.env.NETSUITE_WEBQUERY_URL) CONFIG.netsuite.webQueryUrl = process.env.NETSUITE_WEBQUERY_URL;
if (process.env.NETSUITE_EMAIL) CONFIG.netsuite.email = process.env.NETSUITE_EMAIL;
if (process.env.NETSUITE_TFO_WEBQUERY_URL) CONFIG.netsuite.tfoWebQueryUrl = process.env.NETSUITE_TFO_WEBQUERY_URL;
const ACCESS_KEY = process.env.ACCESS_KEY || '';   // optional shared key — empty = open access
/* Second key, for changing a customer's billing (per order / monthly rolling). Unset =
   the Customers view is read-only. Checked here on the server, never in the page. */
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const crypto = require('crypto');
const Pipeline = require('./public/pipeline.js');
function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const DATA_FILE = path.join(process.env.DATA_DIR || __dirname, 'data.json');
const LOGO_B64 = fs.existsSync(path.join(__dirname, 'assets', 'logo.jpg'))
  ? fs.readFileSync(path.join(__dirname, 'assets', 'logo.jpg')).toString('base64') : '';

/* ---------------- storage ---------------- */
/* Starts EMPTY on purpose. Reading the file on disk here is what made the 11/09
   wipe invisible: the app served a stale snapshot that looked plausible while the
   real store was unreachable. db is only ever filled from a confirmed source.
   Nothing may be written until we know for certain where the live data came from.
   On 11/09/2026 a restart took a transient GitHub read failure, silently fell back
   to the stale data.json baked into the code repo, ran the NetSuite sync on top and
   pushed the result over the real file — every counted collection and drop-off of
   the day was replaced. Read failure and "first ever run" must never look alike
   again, and a store we could not read is never a store we are allowed to write. */
let STORE = { ready: false, state: 'starting', source: 'starting', error: null };
let db = { orders: [], seq: 0, wtnSeq: {}, lastSync: null };
function loadDb() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch (e) { return { orders: [], seq: 0, wtnSeq: {}, lastSync: null }; }
}
function saveDb() {
  if (!STORE.ready) {
    console.error('[store] REFUSING TO SAVE — data source is', STORE.source, STORE.error || '');
    return false;
  }
  fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
  if (GH_REPO && GH_TOKEN) { clearTimeout(ghTimer); ghTimer = setTimeout(ghPush, 2500); }
  return true;
}

/* ---------------- GitHub-backed persistence (free hosting) ----------------
   On free cloud hosting the local filesystem is wiped on every restart, so
   data.json is mirrored to a PRIVATE GitHub repo via the contents API.
   Configure with env vars:
     GH_DATA_REPO  e.g. "DavidSweeneyOwen/recycling-returns-data"
     GH_TOKEN      fine-grained PAT with Contents read/write on that repo only
   Every save is debounced (2.5s) into a commit; on boot the latest copy is
   loaded back. The data repo doubles as a full audit history of all counts. */
const GH_REPO = (process.env.GH_DATA_REPO || '')
  .trim()
  .replace(/^https?:\/\/(www\.)?github\.com\//i, '')   // full URL pasted? strip the domain
  .replace(/\.git$/i, '')
  .replace(/\/+$/, '');
const GH_TOKEN = process.env.GH_TOKEN || '';
const GH_BRANCH = process.env.GH_DATA_BRANCH || 'main';
const GH_API = process.env.GH_API_BASE || 'https://api.github.com';
let ghSha = null, ghTimer = null, ghDirty = false, ghBusy = false;

async function ghApi(method, url, body) {
  const r = await fetch(GH_API + url, {
    method,
    headers: { 'Authorization': 'Bearer ' + GH_TOKEN, 'User-Agent': 'recycling-returns',
               'Accept': 'application/vnd.github+json' },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}
/* Raw fetch — the only way to read a blob larger than the contents API will inline. */
async function ghRawBlob(sha) {
  const r = await fetch(`${GH_API}/repos/${GH_REPO}/git/blobs/${sha}`, {
    headers: { 'Authorization': 'Bearer ' + GH_TOKEN, 'User-Agent': 'recycling-returns',
               'Accept': 'application/vnd.github.raw' }
  });
  return { status: r.status, text: r.ok ? await r.text() : null };
}
/* Binary-safe version of the same raw-blob read, for photos rather than JSON text. */
async function ghRawBlobBuffer(sha) {
  const r = await fetch(`${GH_API}/repos/${GH_REPO}/git/blobs/${sha}`, {
    headers: { 'Authorization': 'Bearer ' + GH_TOKEN, 'User-Agent': 'recycling-returns',
               'Accept': 'application/vnd.github.raw' }
  });
  return { status: r.status, buf: r.ok ? Buffer.from(await r.arrayBuffer()) : null };
}
/* ---------------- photo storage (separate from data.json — see 11/09 incident) ----------------
   Photos are committed as their own files under photos/ in the SAME private data repo used for
   data.json, one file per photo, never inlined into the JSON store. A photo that happened to land
   near or past the 1MB contents-API inline cliff is exactly the failure mode that wiped live data
   on 11/09, so reads fall back to the raw blob endpoint the same way ghLoad() does for data.json.
   With no GH_DATA_REPO configured (local/dev use) photos fall back to a local photos/ folder next
   to data.json, mirroring how data.json itself falls back to the local file. */
async function ghPutFile(filePath, base64Content, message) {
  let sha;
  const cur = await ghApi('GET', `/repos/${GH_REPO}/contents/${filePath}?ref=${GH_BRANCH}`);
  if (cur.status === 200 && cur.json && cur.json.sha) sha = cur.json.sha;
  const body = { message, content: base64Content, branch: GH_BRANCH };
  if (sha) body.sha = sha;
  return ghApi('PUT', `/repos/${GH_REPO}/contents/${filePath}`, body);
}
async function ghGetFileBuffer(filePath) {
  const meta = await ghApi('GET', `/repos/${GH_REPO}/contents/${filePath}?ref=${GH_BRANCH}`);
  if (meta.status !== 200 || !meta.json || !meta.json.sha) return { status: meta.status, buf: null };
  if (meta.json.content && meta.json.encoding === 'base64') {
    return { status: 200, buf: Buffer.from(meta.json.content, 'base64') };
  }
  const blob = await ghRawBlobBuffer(meta.json.sha);
  return { status: blob.status || 502, buf: blob.buf };
}
function photoDir() {
  const d = path.join(process.env.DATA_DIR || __dirname, 'photos');
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  return d;
}
/* Returns {status, data}. A 404 is a genuine first run; every other failure is a
   read failure and must NOT be mistaken for an empty store.

   The contents API only inlines `content` for files up to 1,048,576 bytes. Past
   that it still returns the metadata but with content empty — which the old code
   read as "no data.json yet". data.json crossed 1MB at 08:56 on 11/09/2026 and the
   next restart wiped the store. Over the limit we fetch the blob raw instead. */
async function ghLoad() {
  const meta = await ghApi('GET', `/repos/${GH_REPO}/contents/data.json?ref=${GH_BRANCH}`);
  if (meta.status !== 200 || !meta.json || !meta.json.sha) return { status: meta.status, data: null };
  ghSha = meta.json.sha;
  let text = null;
  if (meta.json.content && meta.json.encoding === 'base64') {
    text = Buffer.from(meta.json.content, 'base64').toString('utf8');
  } else {
    const blob = await ghRawBlob(ghSha);
    if (blob.status !== 200 || !blob.text) return { status: blob.status || 502, data: null };
    text = blob.text;
    console.log('[store] data.json is', text.length, 'bytes — read as a raw blob (over the inline limit)');
  }
  const data = JSON.parse(text);
  if (!data || !Array.isArray(data.orders)) return { status: 502, data: null };   // never accept a shapeless store
  return { status: 200, data };
}
async function ghPush() {
  if (ghBusy) { ghDirty = true; return; }
  ghBusy = true; ghDirty = false;
  try {
    const body = { message: 'data update ' + nowStamp(),
      content: Buffer.from(JSON.stringify(db, null, 2)).toString('base64'), branch: GH_BRANCH };
    if (ghSha) body.sha = ghSha;
    let r = await ghApi('PUT', `/repos/${GH_REPO}/contents/data.json`, body);
    if (r.status === 409 || r.status === 422) {   // sha conflict — refetch, retry once
      const cur = await ghApi('GET', `/repos/${GH_REPO}/contents/data.json?ref=${GH_BRANCH}`);
      if (cur.status === 200 && cur.json) { body.sha = cur.json.sha; r = await ghApi('PUT', `/repos/${GH_REPO}/contents/data.json`, body); }
    }
    if ((r.status === 200 || r.status === 201) && r.json && r.json.content) ghSha = r.json.content.sha;
    else { console.error('[github-store] push failed HTTP', r.status); ghDirty = true; }
  } catch (e) { console.error('[github-store] push error', e.message); ghDirty = true; }
  ghBusy = false;
  if (ghDirty) setTimeout(ghPush, 3000);
}
/* Retry a few times before giving up — a single blip must not cost us the store.
   Only a confirmed 404 (no data.json in the repo at all) counts as a first run. */
async function openStore() {
  if (!GH_REPO || !GH_TOKEN) {
    db = loadDb();                       // no remote store configured — the file IS the store
    STORE = { ready: true, state: 'ready', source: 'local file (' + DATA_FILE + ')', error: null };
    console.log('[store] local file only — no GH_DATA_REPO/GH_TOKEN set');
    return onStoreReady();
  }
  let last = null;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const r = await ghLoad();
      if (r.status === 200 && r.data) {          // 200 without data is a failure, not an empty store
        db = r.data;
        STORE = { ready: true, state: 'ready', source: GH_REPO, error: null };
        console.log('[store] loaded', (db.orders || []).length, 'orders from', GH_REPO);
        return onStoreReady();
      }
      if (r.status === 404) {
        STORE = { ready: true, state: 'ready', source: GH_REPO + ' (new, empty)', error: null };
        console.log('[store] no data.json in', GH_REPO, 'yet — it will be created on first save');
        return onStoreReady();
      }
      last = 'HTTP ' + r.status;
    } catch (e) { last = e.message; }
    console.error('[store] read attempt', attempt, 'failed:', last);
    await new Promise(s => setTimeout(s, attempt * 2000));
  }
  /* Could not read the store. Stay up so the dashboard can explain itself, but do
     not sync and do not write — the live data is still safe in the repo. */
  db = { orders: [], seq: 0, wtnSeq: {}, lastSync: null };
  STORE = { ready: false, state: 'failed', source: GH_REPO, error: 'could not read data.json (' + last + ')' };
  console.error('[store] READ-ONLY — ' + STORE.error + '. No sync, no writes, live data untouched.');
}
/* Called once the whole module has evaluated — startSync() and its state live below. */
setImmediate(openStore);

/* ---------------- helpers ---------------- */
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function normaliseSO(s) {
  s = String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');   // keep only letters/digits — tolerates spaces, dashes, #, etc.
  if (!s) return '';
  if (/^TFO\d+C?$/.test(s)) return s.replace(/C$/, '');   // transfer orders carry no C suffix
  if (/^\d+C?$/.test(s)) s = 'SO' + s;            // digits only → assume SO prefix
  if (!s.endsWith('C')) s += 'C';                  // collection SOs carry a C suffix
  return s;
}
function cleanNum(v) { return parseInt(String(v == null ? '' : v).replace(/[^\d-]/g, ''), 10); } // strips =, quotes, commas
function ukDate(iso) { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ''); return m ? `${m[3]}/${m[2]}/${m[1]}` : (iso || ''); }
function isoDate(uk) { const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(uk || ''); return m ? `${m[3]}-${m[2].padStart(2,'0')}-${m[1].padStart(2,'0')}` : (uk || ''); }
/* Always UK time — the host runs on UTC, and Defra's receipt of waste report wants London time. */
function nowStamp() { return new Date().toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/London' }); }

function countedCrates(o) {
  return o.counts.reduce((a, c) => a + (c.crateTo ? (c.crateTo - c.crateFrom + 1) : 1), 0);
}
function aggregate(o) {
  const m = {};
  o.counts.forEach(c => c.lines.forEach(l => { m[l.p] = (m[l.p] || 0) + Number(l.q); }));
  return Object.keys(m).sort().map(p => ({ p, q: m[p] }));
}
function nsLines(o) {
  const m = {};
  o.counts.forEach(c => c.lines.forEach(l => {
    const prod = CONFIG.products.find(x => x.p === l.p);
    const code = l.other ? CONFIG.otherCode : (prod ? prod.code : 'UNMAPPED');
    m[code] = (m[code] || 0) + Number(l.q);
  }));
  return Object.keys(m).sort().map(code => ({ code, q: m[code] }));
}
function co2Units(o) {
  let n = 0;
  o.counts.forEach(c => c.lines.forEach(l => {
    if (l.other) return;
    const prod = CONFIG.products.find(x => x.p === l.p);
    if (prod && prod.buyback) n += Number(l.q);
  }));
  return n;
}
/* A reference the Rec team's app minted because no SO was on the tablet — DROP- from
   the drop-off route, MANUAL- from the older counter fallback. Both mean "not a real
   sales order yet". */
function isPlaceholderRef(so) { return /^(DROP|MANUAL)-/.test(String(so || '')); }
/* The monthly-customer entry a customer name belongs to, matched the same way the
   dashboard matches it so the two never disagree. */
function monthlyAccount(cust) {
  const c = String(cust || '').toLowerCase();
  if (!c) return null;
  return (CONFIG.monthlyCustomers || []).find(m => {
    const k = String(m.match || m.name || '').toLowerCase();
    return k && c.includes(k);
  }) || null;
}
function sameMonthlyAccount(cust, acct) {
  const m = monthlyAccount(cust);
  return !!m && (m.code || m.name) === (acct.code || acct.name);
}
function nextWTN() {
  const yr = String(new Date().getFullYear());
  db.wtnSeq[yr] = (db.wtnSeq[yr] || 0) + 1;
  return `${CONFIG.wtn.prefix}-${yr}-${String(db.wtnSeq[yr]).padStart(4, '0')}`;
}
/* Customer drop-offs have no NetSuite SO, so they get a traceable internal
   reference (DROP-YYYY-NNNN) instead. Sarah raises the real SO afterwards. */
function nextDropRef() {
  const yr = String(new Date().getFullYear());
  db.dropSeq = db.dropSeq || {};
  db.dropSeq[yr] = (db.dropSeq[yr] || 0) + 1;
  return `DROP-${yr}-${String(db.dropSeq[yr]).padStart(4, '0')}`;
}

/* ---------------- NetSuite web query sync ---------------- */
function fetchUrl(u, redirects, cb) {
  if (typeof redirects === 'function') { cb = redirects; redirects = 5; }
  const lib = u.startsWith('https') ? https : http;
  const opts = { headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Excel/16.0 WebQuery',
    'Accept': 'text/html,application/xhtml+xml,*/*'
  } };
  lib.get(u, opts, res => {
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
      res.resume();
      return fetchUrl(new URL(res.headers.location, u).href, redirects - 1, cb);
    }
    let body = '';
    res.setEncoding('utf8');
    res.on('data', d => body += d);
    res.on('end', () => cb(null, res.statusCode, body));
  }).on('error', err => cb(err));
}

function parseHtmlTable(html) {
  const rows = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let tr;
  while ((tr = trRe.exec(html)) !== null) {
    const cells = [];
    const tdRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let td;
    while ((td = tdRe.exec(tr[1])) !== null) {
      cells.push(td[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim());
    }
    if (cells.length) rows.push(cells);
  }
  return rows;
}

/* Upsert ONE collection from a NetSuite feed. Adds new ones and updates header fields
   on open ones (NetSuite is the source of truth for crates expected, customer, etc.). */
function upsertOrder({ so, cust, date, by, addr, crates, source }) {
  let existing = db.orders.find(o => o.so === so);
  /* TFOs used to be keyed with a C on the end (normaliseSO added it to everything),
     so one entered by hand before the TFO feed existed is found and re-keyed. */
  if (!existing && /^TFO/.test(so)) {
    existing = db.orders.find(o => o.so === so + 'C');
    if (existing) existing.so = so;
  }
  if (existing) {
    if (existing.status !== 'open') return 'skipped';
    // never set crates below what's already been counted
    const newCrates = Math.max(crates, countedCrates(existing) || 1);
    if (existing.crates !== newCrates || existing.cust !== cust || existing.by !== by || existing.date !== date || (addr && existing.collectionAddress !== addr)) {
      existing.crates = newCrates; existing.cust = cust; existing.by = by; existing.date = date;
      if (addr) existing.collectionAddress = addr;
      /* NetSuite lowered the crate count to what has already come in (e.g. a
         wrongly merged crate was moved off) — it is complete, so close it. */
      const got = countedCrates(existing);
      if (got > 0 && got >= newCrates) { existing.status = 'done'; if (!existing.wtn) existing.wtn = nextWTN(); }
      return 'updated';
    }
    return 'skipped';
  }
  db.orders.unshift({
    id: ++db.seq, so, cust, date, by, collectionAddress: addr || '',
    crates, counts: [], status: 'open', wtn: null, finalSo: null, source
  });
  return 'added';
}
function tally(results) {
  const t = { added: 0, updated: 0, skipped: 0 };
  results.forEach(r => t[r]++);
  return t;
}

/* The "Just Crate SO's" report — one crate line per SO. */
function upsertRows(rows) {
  const hIdx = rows.findIndex(r => r.some(c => /document\s*number/i.test(c)));
  if (hIdx < 0) return { error: 'No "Document Number" column found', added: 0, updated: 0, skipped: 0 };
  const head = rows[hIdx].map(h => h.toLowerCase());
  const ix = re => head.findIndex(h => re.test(h));
  const iSo = ix(/document\s*number/), iCu = ix(/company\s*name/), iDa = ix(/date\s*created/),
        iBy = ix(/created\s*by/), iQt = ix(/quantity\s*billed/);
  // collection-address columns (configurable; joined in order, blanks skipped)
  const addrCols = Array.isArray(CONFIG.netsuite.addressColumns) ? CONFIG.netsuite.addressColumns
                 : [CONFIG.netsuite.addressColumn || 'address'];
  const iAds = [];
  addrCols.forEach(c => { const i = ix(new RegExp(c, 'i')); if (i > -1 && !iAds.includes(i)) iAds.push(i); });
  const results = [];
  rows.slice(hIdx + 1).forEach(r => {
    const raw = r[iSo];
    if (!raw || !/^so/i.test(String(raw).trim())) return;
    const qty = cleanNum(r[iQt]);
    results.push(upsertOrder({
      so: normaliseSO(raw),
      cust: iCu > -1 ? r[iCu] : 'Unknown',
      date: isoDate(iDa > -1 ? r[iDa] : '') || new Date().toISOString().slice(0, 10),
      by: iBy > -1 ? r[iBy] : '',
      addr: iAds.map(i => String(r[i] || '').trim()).filter(Boolean).join(', '),
      crates: Math.min(CONFIG.maxCrates, Math.max(1, isNaN(qty) ? 1 : qty)),
      source: 'netsuite'
    }));
  });
  return tally(results);
}

/* The TFO report (transfer orders, quarter to date). It carries EVERY line on every TFO —
   extinguishers going out, signs, delivery notes — so only the collection lines (by Memo) count:
   "Firemark site crate collection charge" and "PHS COLLECTION…". Their Qty is the crate
   count, summed per TFO. Transfer orders have no customer, so the inventory location
   (Firemark Scrap Warehouse / PHS Consignment Stock) stands in for it. */
const TFO_COLLECTION_LINE = /^(firemark site crate collection charge|phs collection)/i;
function upsertTfoRows(rows) {
  const hIdx = rows.findIndex(r => r.some(c => /document\s*number/i.test(c)));
  if (hIdx < 0) return { error: 'TFO report: no "Document Number" column found', added: 0, updated: 0, skipped: 0 };
  const head = rows[hIdx].map(h => h.toLowerCase().trim());
  const ix = re => head.findIndex(h => re.test(h));
  const iDoc = ix(/document\s*number/), iName = ix(/^name$/), iMemo = ix(/^memo$/), iQty = ix(/^qty$|^quantity$/),
        iLoc = ix(/inventory\s*location/), iDate = ix(/^date$/);
  if ((iName < 0 && iMemo < 0) || iQty < 0) return { error: 'TFO report: missing Memo/Name or Qty column', added: 0, updated: 0, skipped: 0 };
  const tfos = new Map();
  const tfoLoc = new Map();   // every TFO on the report → its location, whatever the line
  rows.slice(hIdx + 1).forEach(r => {
    const raw = String(r[iDoc] || '').trim();
    if (/^tfo\d+$/i.test(raw) && iLoc > -1 && String(r[iLoc] || '').trim() && !tfoLoc.has(normaliseSO(raw)))
      tfoLoc.set(normaliseSO(raw), String(r[iLoc]).trim());
    /* The collection wording is in Memo on this report (Name is blank on TFO lines);
       check both so a change to the report layout doesn't silently drop everything. */
    const isCollection = [iMemo, iName].some(i => i > -1 && TFO_COLLECTION_LINE.test(String(r[i] || '').trim()));
    if (!/^tfo/i.test(raw) || !isCollection) return;
    const qty = cleanNum(r[iQty]);
    if (isNaN(qty) || qty <= 0) return;
    const so = normaliseSO(raw);
    /* Only TFOs from the go-live date: the report is quarter-to-date, and older
       collections were handled outside the app. */
    const d = iDate > -1 ? isoDate(r[iDate]) : '';
    if (CONFIG.netsuite.tfoFromDate && d && d < CONFIG.netsuite.tfoFromDate) return;
    const t = tfos.get(so) || { so, crates: 0, cust: '', date: '' };
    t.crates += qty;
    if (!t.cust && iLoc > -1) t.cust = String(r[iLoc] || '').trim();
    if (!t.date && iDate > -1) t.date = isoDate(r[iDate]);
    tfos.set(so, t);
  });
  /* Collections already counted against a TFO (typed on the tablet, attached from No SO
     Yet, or moved onto one) carry whatever customer was guessed at the time. Put the
     report's location on them — Firemark Scrap Warehouse / PHS Consignment Stock — and
     drop the old C suffix. Runs BEFORE the upsert so a counted TFO is never duplicated
     as a new empty one. Invoiced collections are left exactly as billed. */
  let relabelled = 0;
  db.orders.forEach(o => {
    if (!/^TFO\d+C?$/.test(String(o.so || '')) || o.status === 'open' || o.invoicedAt) return;
    const key = o.so.replace(/C$/, '');
    if (key !== o.so && !db.orders.some(x => x !== o && x.so === key)) o.so = key;
    const loc = tfoLoc.get(key);
    if (loc && o.cust !== loc) {
      o.custBefore = o.cust; o.cust = loc; o.custFromTfoReport = nowStamp().split(',')[0];
      relabelled++;
    }
  });
  const results = [...tfos.values()].map(t => upsertOrder({
    so: t.so, cust: t.cust || 'Unknown', date: t.date || new Date().toISOString().slice(0, 10),
    by: '', addr: '', crates: Math.min(CONFIG.maxCrates, Math.max(1, t.crates)), source: 'netsuite-tfo'
  }));
  return Object.assign(tally(results), { relabelled });
}

function fetchReport(url, cb) {
  const u = url.replace('[EMAIL]', encodeURIComponent(CONFIG.netsuite.email));
  fetchUrl(u, (err, status, body) => {
    if (err) return cb('Connection failed: ' + err.message);
    if (status !== 200) return cb('NetSuite returned HTTP ' + status);
    cb(null, parseHtmlTable(body));
  });
}

function syncFromNetSuite(cb) {
  fetchReport(CONFIG.netsuite.webQueryUrl, (err, rows) => {
    if (err) { db.lastSync = { when: nowStamp(), ok: false, msg: err }; saveDb(); return cb(db.lastSync); }
    const res = upsertRows(rows);
    const finish = tfoMsg => {
      const msg = (res.error || `${res.added} new, ${res.updated} updated, ${res.skipped} unchanged`) + (tfoMsg ? ' · TFOs: ' + tfoMsg : '');
      db.lastSync = { when: nowStamp(), ok: !res.error, msg, ...res };
      saveDb(); cb(db.lastSync);
    };
    const tfoUrl = CONFIG.netsuite.tfoWebQueryUrl;
    if (!tfoUrl || /^SET-IN/.test(tfoUrl)) return finish('');
    /* A TFO feed failure never fails the SO sync — it is reported alongside it. */
    fetchReport(tfoUrl, (terr, trows) => {
      if (terr) return finish('failed (' + terr + ')');
      const t = upsertTfoRows(trows);
      finish(t.error || `${t.added} new, ${t.updated} updated, ${t.skipped} unchanged` + (t.relabelled ? `, ${t.relabelled} counted matched to PHS/Firemark` : ''));
    });
  });
}

/* Keep-alive: the free hosting tier sleeps after 15 min without traffic.
   Pinging our own public URL counts as traffic, so the counter app stays
   instant during working hours (Mon-Sat 06:00-20:00 UK). Render sets
   RENDER_EXTERNAL_URL automatically; locally this does nothing. */
const SELF_URL = process.env.RENDER_EXTERNAL_URL || process.env.KEEP_ALIVE_URL || '';
if (SELF_URL) {
  setInterval(() => {
    const now = new Date();
    const hour = parseInt(now.toLocaleString('en-GB', { hour: 'numeric', hour12: false, timeZone: 'Europe/London' }), 10);
    const day = now.toLocaleString('en-GB', { weekday: 'short', timeZone: 'Europe/London' });
    if (hour >= 6 && hour < 20 && day !== 'Sun') {
      fetch(SELF_URL.replace(/\/$/, '') + '/api/ping').catch(() => {});
    }
  }, 10 * 60 * 1000);
}

/* Called only once openStore() knows where the live data came from. The sync writes
   to the store, so it must never run on a guess. */
/* Store confirmed — add the redesign's new top-level lists if this store has never had
   them. Additive only: existing keys are never touched, and nothing is written here
   (the next normal save carries them). The pre-redesign code ignores both lists. */
function onStoreReady() {
  if (!Array.isArray(db.customers)) db.customers = Pipeline.seedCustomers(CONFIG);
  Pipeline.addAliases(db.customers);   // additive; saved with the next normal save
  db.orders.filter(o => !o.wtn && (o.counts || []).length && (Pipeline.rollState(o, db.customers) || Pipeline.hasBilled(o)))
    .sort((a, b) => a.id - b.id).forEach(o => { o.wtn = nextWTN(); o.wtnFromRollup = nowStamp(); });
  if (!Array.isArray(db.rollups)) db.rollups = [];
  restoreCountedRemovals();   // additive; saved with the next normal save
  return startSync();
}
/* Remove empty drop-off only works on a drop-off with nothing counted, but until 30/11/2026 the
   tablet could still count a crate onto it afterwards (DROP-2026-0445 and -0547: removed, then
   counted 2-3 minutes later). Those crates were billed nowhere and left out of the Defra export.
   Any removed drop-off that has crates counted, none billed, is put back on its roll-up. The
   removal is kept in rollVoidUndone for the audit trail. addCount now refuses removed drop-offs,
   so this only ever finds orders from before that fix. */
function restoreCountedRemovals() {
  let n = 0;
  db.orders.forEach(o => {
    if (!o || !o.rollVoidAt || !(o.counts || []).length || Pipeline.hasBilled(o) || o.invoicedAt) return;
    o.rollVoidUndone = { rollVoidAt: o.rollVoidAt, rollVoidBy: o.rollVoidBy || null, rollVoidWhy: o.rollVoidWhy || null,
      undoneAt: nowStamp(), why: 'crates were counted after it was removed, so it goes back on the roll-up' };
    delete o.rollVoidAt; delete o.rollVoidBy; delete o.rollVoidWhy; n++;
  });
  if (n) console.log(`Put ${n} removed drop-off(s) with counted crates back on their roll-up`);
  return n;
}
let syncStarted = false;
function startSync() {
  if (syncStarted || !STORE.ready) return;
  syncStarted = true;
  if (CONFIG.netsuite.autoSyncMinutes > 0) {
    setInterval(() => syncFromNetSuite(() => {}), CONFIG.netsuite.autoSyncMinutes * 60 * 1000);
    setTimeout(() => syncFromNetSuite(() => {}), 5000);   // and shortly after startup
  }
}

/* ---------------- counting / completion ---------------- */
/* Evidence photos: extra pictures of the crate the rec team can add to any count (odd items,
   damage, proof of the count). On unless Rec Admin switches it off from the dashboard. */
function extraPhotosOn() { return !(db.settings && db.settings.extraPhotos === false); }
function addCount(orderId, by, lines, crates, photoId, extraPhotos, note) {
  const o = db.orders.find(x => x.id === Number(orderId));
  if (!o) return { error: 'Order not found' };
  if (o.status !== 'open') return { error: 'Order already completed' };
  if (o.rollVoidAt) return { error: `${o.so} was removed by the office (${o.rollVoidBy || 'Rec admin'}, ${o.rollVoidAt}), so this crate was not saved. Start a new drop-off for it and tell the office.` };
  if (o.nosoClear) return { error: `${o.so} was taken off by the office, so this crate was not saved. Start a new drop-off for it and tell the office.` };
  if (!by || !lines || !lines.length) return { error: 'Missing counter name or counts' };
  const already = countedCrates(o);
  const remaining = o.crates - already;
  if (remaining < 1) return { error: 'All crates already counted' };
  const n = Math.max(1, Math.min(parseInt(crates, 10) || 1, remaining));
  /* The photo isn't a replacement for the count — it's evidence of what was on the
     paperwork for this batch, kept alongside it so the office can check a claimed
     SO/TFO number against the label later. */
  const clean = photoId ? String(photoId).replace(/[^\w.-]/g, '') : null;
  const extra = [...new Set((Array.isArray(extraPhotos) ? extraPhotos : []).map(x => String(x || '').replace(/[^\w.-]/g, '')).filter(x => x && x !== clean))].slice(0, 12);
  const said = String(note || '').trim().slice(0, 500);
  o.counts.push({ crateFrom: already + 1, crateTo: already + n, by, when: nowStamp(), lines, ...(clean ? { photoId: clean } : {}),
    ...(extra.length ? { extraPhotos: extra } : {}), ...(said ? { note: said } : {}) });
  /* An order on a monthly roll-up can stay open for months while its crates are billed, so it
     takes its own WTN on its first counted crate: the Defra receipt of waste export reports
     every crate under it, by the day it came in. Per-order collections keep theirs for completion. */
  if (!o.wtn && Pipeline.rollState(o, db.customers)) o.wtn = nextWTN();
  let completed = false;
  if (countedCrates(o) >= o.crates) {
    o.status = 'done';
    if (!o.wtn) o.wtn = nextWTN();   // never re-number a WTN already issued
    completed = true;
    createNetSuiteSalesOrder(o);   // Phase 3 — no-op until enabled in config
  }
  saveDb();
  return { ok: true, completed, wtn: o.wtn, counted: countedCrates(o), of: o.crates };
}

/* ---------------- Phase 3: NetSuite SO creation (stub) ----------------
   When CONFIG.netsuite.api.enabled is true, create a sales order against
   the counted quantities via SuiteTalk REST:
     POST https://<account>.suitetalk.api.netsuite.com/services/rest/record/v1/salesOrder
     Auth: OAuth 1.0a (TBA) — keys live in config.local.json
     Lines: nsLines(order) → map code → NetSuite item id
   On success write the returned tranId to order.finalSo and saveDb().    */
function createNetSuiteSalesOrder(order) {
  if (!CONFIG.netsuite.api.enabled) return;
  console.log('[Phase3] Would create NetSuite SO for', order.so, nsLines(order));
}

/* ---------------- WTN HTML ---------------- */
function wtnTotals(o) {
  const t = { water: 0, powder: 0, foam: 0, wetchem: 0, co2alu5: 0, co2tall: 0, co2squat: 0, co2steel2: 0, co2steel5: 0 };
  const others = [];
  o.counts.forEach(c => c.lines.forEach(l => {
    if (l.other) { others.push(`${String(l.p).replace(/^Other:\s*/, '')} x${l.q}`); return; }
    const prod = CONFIG.products.find(x => x.p === l.p);
    if (prod && t[prod.wtnBox] !== undefined) t[prod.wtnBox] += Number(l.q);
    else others.push(`${l.p} x${l.q}`);
  }));
  return { t, others };
}

function wtnHtml(o) {
  const { t, others } = wtnTotals(o);
  const collDate = o.counts.length ? o.counts[o.counts.length - 1].when.split(',')[0] : ukDate(o.date);
  const v = n => n > 0 ? n : '';
  const W = CONFIG.wtn;
  const sic = W.sicCode || '32990';
  const addrLines = o.collectionAddress ? esc(o.collectionAddress).replace(/\n/g, '<br>') : '';
  const d1addr = o.dropOff
    ? (addrLines ? esc(o.cust) + '<br>' + addrLines : '<i>Customer drop-off &mdash; collection address to be added</i>')
    : (esc(o.cust) + (addrLines ? '<br>' + addrLines : ''));
  return `<!DOCTYPE html><html lang="en-GB"><head><meta charset="UTF-8"><title>${esc(o.wtn || 'WTN')} — ${esc(o.cust)}</title>
<style>
  body{font-family:Arial,Helvetica,sans-serif;color:#000;margin:0;background:#fff}
  .wtn{max-width:780px;margin:0 auto;padding:24px;font-size:11.5px;line-height:1.35}
  .top{display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:14px}
  .addr b{font-size:12px}
  .logo img{height:52px}
  h2{text-align:center;font-size:19px;margin:6px 0 16px}
  table{width:100%;border-collapse:collapse}
  td{border:1px solid #000;padding:4px 7px;vertical-align:top;text-align:left}
  .sec{font-weight:bold;font-size:12.5px}
  .lbl{font-weight:bold}
  .yn{width:64px;text-align:center}
  .small{font-size:10.5px}
  .sig{height:56px}
  .bar{position:sticky;top:0;background:#1c1f23;color:#fff;padding:10px 16px;display:flex;gap:12px;align-items:center;font-size:13px}
  .bar button{background:#d63420;color:#fff;border:none;padding:8px 18px;font-weight:bold;cursor:pointer;font-size:13px}
  @media print{.bar{display:none}}
</style></head><body>
<div class="bar"><span>${esc(o.wtn || '')} — ${esc(o.cust)} — ${esc(o.so)}</span><button onclick="window.print()">Print / Save as PDF</button></div>
<div class="wtn">
  <div class="top">
    <div class="addr"><b>Checkfire Ltd</b><br>Pontygwindy Industrial Estate<br>Caerphilly<br>CF83 3HU<br>Telephone: 029 2086 8333<br>Website: www.checkfire.co.uk</div>
    <div class="logo">${LOGO_B64 ? `<img src="data:image/jpeg;base64,${LOGO_B64}" alt="CheckFire Group">` : '<b style="color:#d63420;font-size:24px">CheckFire.</b>'}</div>
  </div>
  <h2>DUTY OF CARE: Waste Transfer Note</h2>
  <table>
    <tr><td colspan="4" class="sec">Section A - Description of Waste</td></tr>
    <tr>
      <td colspan="2" style="width:50%"><span class="lbl">A1&nbsp; Description of the waste being transferred:</span><br>EWC Code ${esc(W.ewcCode)}</td>
      <td colspan="2"><span class="lbl">A2&nbsp; How is the waste contained?</span><br>${o.crates} plastic crate(s)</td>
    </tr>
    <tr><td colspan="4"><span class="lbl">A3&nbsp; SIC Code:</span> ${esc(sic)}</td></tr>
    <tr><td colspan="4" class="sec">Section B - Current holder of the waste (Customer)</td></tr>
    <tr><td colspan="4" class="small">By signing Section D below I confirm that I have fulfilled my duty to apply the waste hierarchy as required by Regulation 12 of the Waste (England and Wales) Regulations 2011.</td></tr>
    <tr>
      <td colspan="2" rowspan="4">
        <span class="lbl">B1</span><br><br>
        <span class="lbl">Name of Contact:</span><br><br><br>
        <span class="lbl">Company Name / SO Number:</span><br>${esc(o.cust)} / ${esc(o.so)}<br><br>
        <span class="lbl">Date of Collection:</span><br>${esc(collDate)}<br><br>
        <span class="lbl">WTN number:</span> ${esc(o.wtn || '')}
      </td>
      <td><span class="lbl">B2&nbsp; Are you:</span><br>The producer of the waste?<br>The importer of the waste?<br>The local authority?<br>The holder of an environmental permit?</td>
      <td class="yn"><b>Yes&nbsp;/&nbsp;No</b><br>x&nbsp;/&nbsp;&nbsp;<br>&nbsp;/&nbsp;x<br>&nbsp;/&nbsp;x<br>&nbsp;/&nbsp;x</td>
    </tr>
    <tr><td>Permit Number:</td><td class="yn"></td></tr>
    <tr><td>Issued By:<br>Registered waste exemption?</td><td class="yn"><br>&nbsp;/&nbsp;x</td></tr>
    <tr><td>Details, inc registration number</td><td class="yn"></td></tr>
    <tr><td colspan="4" class="sec">Section C - Carrier of the waste (Checkfire)</td></tr>
    <tr>
      <td colspan="2">Checkfire Ltd<br>Pontygwindy Industrial Estate<br>Caerphilly, CF83 3HU</td>
      <td colspan="2">Registration Number: <b>${esc(W.carrierRegistration)}</b><br>Issued by: ${esc(W.carrierIssuedBy)}</td>
    </tr>
    <tr><td colspan="4" class="sec">Section D - Transfer</td></tr>
    <tr>
      <td colspan="2"><span class="lbl">D1&nbsp; Address of transfer or collection point</span><br>${d1addr}<br><br></td>
      <td colspan="2"><span class="lbl">D2&nbsp; Carrier's name / transfer point:</span><br>Checkfire Ltd<br>Pontygwindy Industrial Estate<br>Caerphilly, CF83 3HU<br>Tel: 029 2086 8333</td>
    </tr>
    <tr><td colspan="4" class="sec">Section E - Details of Items</td></tr>
    <tr>
      <td style="width:25%">Water Extinguishers&nbsp; <b>${v(t.water)}</b><br>Powder Extinguishers&nbsp; <b>${v(t.powder)}</b><br>Foam Extinguishers&nbsp; <b>${v(t.foam)}</b><br>Wet Chemical Extinguishers&nbsp; <b>${v(t.wetchem)}</b><br>5KG C02 Aluminium&nbsp; <b>${v(t.co2alu5)}</b></td>
      <td style="width:25%">2KG CO2 Tall&nbsp; <b>${v(t.co2tall)}</b><br>2KG CO2 Squat&nbsp; <b>${v(t.co2squat)}</b><br>2KG CO2 Steel&nbsp; <b>${v(t.co2steel2)}</b><br>5KG CO2 Steel&nbsp; <b>${v(t.co2steel5)}</b></td>
      <td colspan="2"><span class="lbl">Other:</span><br>${others.map(esc).join('<br>')}</td>
    </tr>
    <tr><td colspan="4" class="sec">Signatures</td></tr>
    <tr>
      <td colspan="2"><span class="lbl">Customer Signature:</span><div class="sig"></div><span class="lbl">Customer Name:</span></td>
      <td colspan="2"><span class="lbl">Checkfire Signature:</span><div class="sig"></div><span class="lbl">Checkfire Name:</span></td>
    </tr>
  </table>
</div></body></html>`;
}

/* ---------------- season WTN + batch printing (redesign) ----------------
   Built on top of wtnHtml() without changing it. A season WTN is one Duty of Care
   note covering every confirmed visit on a monthly customer's roll-up; the visits
   keep their own WTN numbers on record (a WTN is never thrown away), and the Defra
   receipt of waste export keeps listing each visit, so nothing is counted twice. */
function rollupAsOrder(r) {
  const visits = db.orders.filter(o => Pipeline.billedOn(o, r.id).length);
  const counts = [];
  visits.forEach(v => Pipeline.billedOn(v, r.id).forEach(c => counts.push(c)));
  return { visits, o: { id: 'R' + r.id, wtn: r.wtn, cust: r.name, so: 'Season ' + (r.code || ''),
    crates: Pipeline.entriesCrates(counts), counts, dropOff: false, date: r.from,
    collectionAddress: (visits.find(v => v.collectionAddress) || {}).collectionAddress || '' } };
}
/* Roll-up guard. A visit waiting for Confirm, on an open roll-up, or on a season pack is
   changed ONLY through the roll-up endpoints (Confirm / Not this account / Process / pack /
   void / Revert). Every legacy endpoint that changes an order calls this first, so a visit
   can never be billed twice, folded into another account, or deleted under a pack.
   allowOpen: amendments may still correct the counts of a visit on the OPEN roll-up
   (before Process) — never once it is on a pack. */
function rollLocked(o) {
  return !!o && (!!o.rollupId || !!Pipeline.rollState(o, db.customers)
    || (Pipeline.hasBilled(o) && !o.invoicedAt));   // a crate already on a season pack can never move or be billed again
}
function rollGuard(res, orders, opts) {
  /* A drop-off removed from a roll-up is frozen: nothing may be counted onto it, merged into it,
     moved to or from it, or marked, or its crates would be billed nowhere (30/11/2026). */
  const gone = (orders || []).find(x => x && x.rollVoidAt);
  if (gone) { json(res, 409, { error: `${gone.so} was removed from the monthly roll-up (${gone.rollVoidBy || 'Rec admin'}, ${gone.rollVoidAt}) — it cannot be changed` }); return true; }
  const off = (orders || []).find(x => x && x.nosoClear);
  if (off) { json(res, 409, { error: `${off.so} was taken off No SO yet (${off.nosoClear.by}, ${off.nosoClear.when}) — Put it back first` }); return true; }
  const o = (orders || []).find(x => x && (opts && opts.allowOpen ? (!!x.rollupId || Pipeline.hasBilled(x)) : rollLocked(x)));
  if (!o) return false;
  const m = Pipeline.rollMatch(o, db.customers);
  const rc = (m && m.code) || o.rollCode || '';
  json(res, 409, { error: `${o.so} is on ${rc ? 'the ' + rc : 'a'} monthly roll-up${o.rollupId ? ' (season pack)' : ''} — change it from Monthly accounts` });
  return true;
}
function seasonWtnHtml(r) {
  const { visits, o } = rollupAsOrder(r);
  const units = v => Pipeline.entriesUnits(Pipeline.billedOn(v, r.id));
  const extra = `<div class="wtn" style="page-break-before:always">
  <h2>Visits covered by season WTN ${esc(r.wtn)}</h2>
  <table><tr><td class="lbl">Date counted</td><td class="lbl">Ref</td><td class="lbl">Own WTN</td><td class="lbl">Crates</td><td class="lbl">Units</td><td class="lbl">Counted by</td></tr>
  ${visits.map(v => `<tr><td>${esc(v.counts.length ? v.counts[v.counts.length - 1].when.split(',')[0] : ukDate(v.date))}</td><td>${esc(v.so)}</td><td>${esc(v.wtn || '')}</td><td>${Pipeline.entriesCrates(Pipeline.billedOn(v, r.id))}</td><td>${units(v)}</td><td>${esc([...new Set(v.counts.map(c => c.by))].join(', '))}</td></tr>`).join('')}
  </table>
  <h2 style="margin-top:22px">Invoice lines by charge code</h2>
  <table><tr><td class="lbl">Charge code</td><td class="lbl">Units</td></tr>
  ${nsLines(o).map(l => `<tr><td>${esc(l.code)}</td><td>${l.q}</td></tr>`).join('')}
  <tr><td class="lbl">Total</td><td class="lbl">${nsLines(o).reduce((a, l) => a + l.q, 0)}</td></tr></table>
  <p class="small" style="margin-top:10px">${esc(r.name)} (${esc(r.code)}) &middot; ${visits.length} order(s) &middot; prices are applied in NetSuite.</p>
  ${visits.filter(v => !Pipeline.isPlaceholder(v.so)).map(v => `<p class="small"><b>Has NetSuite SO ${esc(v.so)} — close it in NetSuite when the pack is invoiced.</b></p>`).join('')}
</div></body>`;
  return wtnHtml(o).replace(/<\/body>/, extra);
}
/* Several WTNs in one printable page (one per sheet) — "Download selected". */
function wtnBatchHtml(docs) {
  const style = ((docs[0] || '').match(/<style>[\s\S]*?<\/style>/) || [''])[0];
  const bodies = docs.map(d => { const m = d.match(/<div class="wtn"[\s\S]*<\/div><\/body>/); return m ? m[0].replace(/<\/body>$/, '') : ''; });
  return `<!DOCTYPE html><html lang="en-GB"><head><meta charset="UTF-8"><title>${docs.length} waste transfer notes</title>${style}
<style>.wtn{page-break-after:always}.wtn:last-child{page-break-after:auto}</style></head><body>
<div class="bar"><span>${docs.length} waste transfer note(s)</span><button onclick="window.print()">Print / Save as PDF</button></div>
${bodies.join('\n')}</body></html>`;
}
function withAutoPrint(html) {
  return html.replace(/<\/body>(?![\s\S]*<\/body>)/, '<script>addEventListener("load",function(){setTimeout(function(){window.print()},300)})</script></body>');
}

/* ---------------- HTTP server ---------------- */
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.jpg': 'image/jpeg', '.png': 'image/png' };

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}
function readBody(req, cb) {
  let b = '';
  req.on('data', d => { b += d; if (b.length > 5e6) req.destroy(); });
  req.on('end', () => cb(b));
}

function authed(req) {
  if (!ACCESS_KEY) return true;
  return (req.headers.cookie || '').split(/;\s*/).includes('appkey=' + ACCESS_KEY);
}
const GATE_PAGE = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Recycling Returns</title>
<style>body{font-family:Arial,sans-serif;background:#f4f2ed;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
form{background:#fff;border-top:5px solid #d63420;padding:30px;box-shadow:0 4px 14px rgba(0,0,0,.1);max-width:340px;width:100%}
h1{font-size:18px;margin:0 0 6px}p{font-size:13px;color:#666}input{width:100%;padding:12px;font-size:16px;border:1px solid #ccc;box-sizing:border-box;margin:10px 0}
button{width:100%;padding:12px;background:#1c1f23;color:#fff;border:none;font-weight:bold;font-size:14px;cursor:pointer}</style></head>
<body><form method="POST" action="/unlock"><h1>Recycling Returns</h1><p>Enter the access key to continue.</p>
<input name="key" type="password" autofocus><button>Unlock</button></form></body></html>`;

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;

  /* optional access gate — the counter app stays OPEN so the Rec team
     never see a password; the dashboard (with its Reports and Amendments
     tabs), WTNs and office APIs are all gated behind the access key. */
  const OPEN_PATHS = ['/count', '/api/ping', '/api/counter-config', '/api/find-order', '/api/count', '/api/dropoff',
                      '/api/count-customers', '/pipeline.js'];
  if (ACCESS_KEY && !authed(req) && !OPEN_PATHS.includes(p) && !p.startsWith('/api/photo')) {
    if (req.method === 'POST' && p === '/unlock') {
      return readBody(req, body => {
        const key = decodeURIComponent((body.match(/key=([^&]*)/) || [])[1] || '').trim();
        if (key === ACCESS_KEY) {
          res.writeHead(302, { 'Set-Cookie': `appkey=${ACCESS_KEY}; Path=/; Max-Age=31536000; HttpOnly`, 'Location': '/' });
          return res.end();
        }
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(GATE_PAGE.replace('Enter the access key', 'Wrong key — try again'));
      });
    }
    if (p.startsWith('/api/')) return json(res, 401, { error: 'Access key required' });
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(GATE_PAGE);
  }

  /* pages */
  if (req.method === 'GET' && (p === '/' || p === '/dashboard')) return sendFile(res, 'dashboard.html');
  if (req.method === 'GET' && p === '/count') return sendFile(res, 'count.html');
  if (req.method === 'GET' && p === '/dashboard.js') return sendFile(res, 'dashboard.js');
  /* Fail-safe: the pre-redesign dashboard, byte for byte, behind the same access key. */
  if (req.method === 'GET' && p === '/classic') return sendFile(res, 'classic.html');
  if (req.method === 'GET' && p === '/classic.js') return sendFile(res, 'classic.js');
  if (req.method === 'GET' && p === '/pipeline.js') return sendFile(res, 'pipeline.js');
  /* User guide: dashboard users only, so it sits behind the access key like the dashboard. */
  if (req.method === 'GET' && (p === '/guide' || p === '/guide.html')) return sendFile(res, 'guide.html');
  if (req.method === 'GET' && /^\/guide\/[a-z0-9-]+\.(jpg|png)$/.test(p)) return sendFile(res, p.slice(1));
  const printed = h => u.searchParams.get('print') === '1' ? withAutoPrint(h) : h;
  if (req.method === 'GET' && /^\/wtn\/\d+$/.test(p)) {
    const o = db.orders.find(x => x.id === Number(p.split('/')[2]));
    if (!o) return json(res, 404, { error: 'Order not found' });
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(printed(wtnHtml(o)));
  }
  if (req.method === 'GET' && /^\/wtn\/rollup\/\d+$/.test(p)) {
    const r = (db.rollups || []).find(x => x.id === Number(p.split('/')[3]));
    if (!r || !r.wtn) return json(res, 404, { error: 'Roll-up not found' });
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(printed(seasonWtnHtml(r)));
  }
  /* /wtn-batch?ids=12,15&r=3 — every listed WTN on one page, one per sheet */
  if (req.method === 'GET' && p === '/wtn-batch') {
    const ids = String(u.searchParams.get('ids') || '').split(',').map(Number).filter(Boolean);
    const rids = String(u.searchParams.get('r') || '').split(',').map(Number).filter(Boolean);
    const docs = ids.map(i => db.orders.find(o => o.id === i)).filter(o => o && o.wtn).map(wtnHtml)
      .concat(rids.map(i => (db.rollups || []).find(r => r.id === i)).filter(r => r && r.wtn).map(seasonWtnHtml));
    if (!docs.length) return json(res, 404, { error: 'No WTNs found for that selection' });
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(printed(wtnBatchHtml(docs)));
  }

  /* api */
  if (req.method === 'GET' && p === '/api/ping') return json(res, 200, { ok: true });
  if (req.method === 'GET' && p === '/api/counter-config') {
    return json(res, 200, { products: CONFIG.products, maxCrates: CONFIG.maxCrates, extraPhotos: extraPhotosOn() });
  }
  if (req.method === 'GET' && p === '/api/state') {
    return json(res, 200, {
      orders: db.orders.map(o => ({ ...o, rollMember: o.rollVoidAt ? 'removed' : Pipeline.extDone(o) ? 'billed-elsewhere' : o.rollupId ? (o.invoicedAt ? null : (o.rollCode || 'pack')) : ((Pipeline.rollMatch(o, db.customers) || {}).code || (Pipeline.hasBilled(o) && !o.invoicedAt ? 'part-billed' : null)), counted: countedCrates(o), co2: co2Units(o), totals: aggregate(o), nsLines: o.status === 'done' ? nsLines(o) : undefined })),
      lastSync: db.lastSync,
      store: STORE,                 // the dashboard warns loudly if this is not ready
      products: CONFIG.products,
      maxCrates: CONFIG.maxCrates,
      monthlyCustomers: CONFIG.monthlyCustomers || [],
      apiEnabled: CONFIG.netsuite.api.enabled,
      customers: db.customers || [],      // redesign: billing list (per order / monthly rolling)
      rollups: db.rollups || [],          // redesign: season WTNs raised from monthly roll-ups
      adminEnabled: !!ADMIN_KEY,          // false = Customers is read-only
      extraPhotos: extraPhotosOn()        // evidence photos offered on /count
    });
  }
  /* The /count drop-off picker: just enough to suggest an account. Open like /count. */
  if (req.method === 'GET' && p === '/api/count-customers') {
    return json(res, 200, { customers: (db.customers || []).filter(c => c.billing === 'monthly').map(c => ({ code: c.code, name: c.name, aliases: c.aliases || [] })) });
  }
  /* Defra "Report receipt of waste": the WTNs on the store, written into Defra's own
     spreadsheet for any date range (from/to are inclusive, either may be left off).
     Read-only — it never touches the store. Loaded on demand so a missing module or
     template is reported here instead of taking the whole app down. */
  if (req.method === 'GET' && (p === '/api/receipt-of-waste' || p === '/api/receipt-of-waste-info')) {
    if (!STORE.ready) return json(res, 503, { error: 'The recycling data store is unavailable — nothing to export right now.' });
    const day = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : '';
    const from = day(u.searchParams.get('from')), to = day(u.searchParams.get('to'));
    try {
      const row = require('./receipt-of-waste.js');
      const rowOrders = Pipeline.defraOrders(db.orders, db.rollups, db.customers);   // each crate entry exactly once
      if (p === '/api/receipt-of-waste-info') return json(res, 200, row.summary(rowOrders, CONFIG, from, to));
      const out = row.build(rowOrders, CONFIG, { from, to, part: u.searchParams.get('part'), appDir: __dirname, wtnTotals });
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${out.filename}"`,
        'Content-Length': out.buffer.length, 'Cache-Control': 'no-store'
      });
      return res.end(out.buffer);
    } catch (e) {
      console.error('[receipt-of-waste]', e.message);
      return json(res, 500, { error: 'Could not build the receipt of waste spreadsheet: ' + e.message });
    }
  }
  /* If we could not read the live data, refuse every write — including counts from
     the tablet — and say so, rather than accepting work that will never be saved. */
  if (req.method === 'POST' && p.startsWith('/api/') && !STORE.ready) {
    return json(res, 503, { error: 'The recycling data store is unavailable — counts cannot be saved right now. Tell the office before counting anything else.' });
  }
  if (req.method === 'POST' && p === '/api/find-order') {
    return readBody(req, body => {
      try {
        const { number } = JSON.parse(body);
        const so = normaliseSO(number);
        if (!so) return json(res, 200, { error: 'Enter the collection number from the paperwork' });
        const o = db.orders.find(x => x.so === so);
        /* Neither case blocks the counter any more — the tablet logs the photo and
           whatever number was on it either way, and the office resolves it from the
           No SO Yet tab (same place a drop-off gets its real SO attached). */
        if (!o) return json(res, 200, { error: `No collection found for ${so} — check the number on the paperwork`, tried: so });
        if (o.rollVoidAt || o.nosoClear) return json(res, 200, { error: `${so} was removed by the office — start a new drop-off and tell the office`, tried: so, knownCust: o.cust });
        if (o.status === 'done') return json(res, 200, { error: `${so} is already fully counted (${o.crates} of ${o.crates} crates)`, tried: so, knownCust: o.cust });
        json(res, 200, { ok: true, order: { id: o.id, so: o.so, cust: o.cust, date: o.date, by: o.by, crates: o.crates, counted: countedCrates(o) } });
      } catch (e) { json(res, 400, { error: 'Bad request' }); }
    });
  }
  if (req.method === 'POST' && p === '/api/photo') {
    return readBody(req, async body => {
      try {
        const { dataUrl } = JSON.parse(body);
        const m = /^data:image\/(\w+);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
        if (!m) return json(res, 400, { error: 'No image received — try taking the photo again' });
        const ext = m[1] === 'jpeg' ? 'jpg' : m[1].replace(/[^a-z0-9]/gi, '');
        const b64 = m[2];
        if (Math.ceil(b64.length * 3 / 4) > 4 * 1024 * 1024) return json(res, 400, { error: 'Photo too large — try again' });
        const fname = `ph${Date.now()}${Math.random().toString(36).slice(2, 7)}.${ext}`;
        if (GH_REPO && GH_TOKEN) {
          const r = await ghPutFile(`photos/${fname}`, b64, 'photo ' + fname);
          if (!(r.status === 200 || r.status === 201)) return json(res, 502, { error: 'Could not save the photo — try again' });
        } else {
          fs.writeFileSync(path.join(photoDir(), fname), Buffer.from(b64, 'base64'));
        }
        json(res, 200, { ok: true, photoId: fname });
      } catch (e) { json(res, 400, { error: 'Bad request' }); }
    });
  }
  if (req.method === 'GET' && /^\/api\/photo\/[\w.-]+$/.test(p)) {
    const fname = decodeURIComponent(p.split('/').pop());
    const ct = /\.png$/i.test(fname) ? 'image/png' : 'image/jpeg';
    if (GH_REPO && GH_TOKEN) {
      return ghGetFileBuffer(`photos/${fname}`).then(r => {
        if (r.status !== 200 || !r.buf) { res.writeHead(404); return res.end('Not found'); }
        res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'private, max-age=86400' });
        res.end(r.buf);
      }).catch(() => { res.writeHead(502); res.end('Photo store error'); });
    }
    return fs.readFile(path.join(photoDir(), fname), (err, data) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'private, max-age=86400' });
      res.end(data);
    });
  }
  if (req.method === 'POST' && p === '/api/dropoff') {
    return readBody(req, body => {
      try {
        const { cust, by, crates, address, claimedRef, photoId, unmatched, custCode } = JSON.parse(body);
        const isUnmatched = !!unmatched;
        let customer = String(cust || '').trim();
        /* The unmatched-from-the-tablet path (a photo whose number didn't match a live
           collection) may genuinely have no customer name yet — the photo is what lets
           the office trace it, same principle as a normal drop-off but starting from a
           failed match instead of a deliberate no-SO delivery. */
        if (!customer && isUnmatched) customer = 'Unknown — see photo';
        if (!customer) return json(res, 200, { error: 'Customer name is required so the WTN and invoice can be sent.' });
        const n = Math.max(1, Math.min(CONFIG.maxCrates, parseInt(crates, 10) || 1));
        const o = {
          id: ++db.seq, so: nextDropRef(), cust: customer,
          date: new Date().toISOString().slice(0, 10), by: String(by || '').trim(),
          collectionAddress: String(address || '').trim(),
          crates: n, counts: [], status: 'open', wtn: null, finalSo: null,
          source: isUnmatched ? 'unmatched' : 'dropoff', dropOff: true,
          claimedRef: isUnmatched ? (String(claimedRef || '').trim() || null) : null,
          photoId: photoId ? String(photoId).replace(/[^\w.-]/g, '') : null,
          needsReview: isUnmatched,
          /* Customers who only ever drop off never get an SO raised, so their
             collections skip the No SO Yet queue. The list learns itself from
             the "No SO expected" button on that tab. Not offered for the unmatched
             path — a failed SO match is not the same thing as "never has an SO". */
          noSoExpected: (!isUnmatched && (db.dropOnly || []).includes(customer.toLowerCase())) ? nowStamp().split(',')[0] : null
        };
        /* Redesign: which account this drop-off belongs to. Picked from the list on
           /count = trusted; typed text that only matches a monthly account = joins its
           roll-up once Rec Admin confirms; no match = No SO yet, exactly as before. */
        if (!isUnmatched) {
          const k = Pipeline.classifyDropoff(db.customers || [], custCode, customer);
          if (k.customer) {
            o.custCode = k.customer.code; o.custMatch = k.match;
            o.typedCust = customer;
            if (k.match === 'picked') o.cust = k.customer.name;
                        /* roll-up membership is derived from the customer list (public/pipeline.js) */
          }
        }
        db.orders.unshift(o);
        saveDb();
        json(res, 200, { ok: true, order: { id: o.id, so: o.so, cust: o.cust, date: o.date, by: o.by, crates: o.crates, counted: 0 } });
      } catch (e) { json(res, 400, { error: 'Bad request' }); }
    });
  }
  if (req.method === 'POST' && p === '/api/amend') {
    return readBody(req, body => {
      try {
        const { orderId, counts, crates, reason, by, clearFinalSo, clearInvoiced, clearCredit } = JSON.parse(body);
        const o = db.orders.find(x => x.id === Number(orderId));
        if (!o) return json(res, 404, { error: 'Order not found' });
        if (rollGuard(res, [o], { allowOpen: true })) return;
        if (!reason || !String(reason).trim()) return json(res, 400, { error: 'A reason is required to amend a count' });
        const before = aggregate(o);
        if (Array.isArray(counts)) {
          /* An amendment corrects quantities; the photos and note taken with the crate are the
             evidence for it, so they stay on the entry they were taken with (matched on who, when
             and which crate). An entry the office adds or removes has none to keep. */
          const old = (o.counts || []).slice();
          const keep = c => {
            const i = old.findIndex(x => x && x.when === c.when && x.by === c.by && x.crateFrom === c.crateFrom);
            if (i < 0) return {};
            const x = old[i]; old[i] = null;
            return { ...(x.photoId ? { photoId: x.photoId } : {}), ...(x.extraPhotos ? { extraPhotos: x.extraPhotos } : {}), ...(x.note ? { note: x.note } : {}) };
          };
          o.counts = counts.map(c => ({
            crateFrom: c.crateFrom, crateTo: c.crateTo,
            by: c.by || 'amended', when: c.when || nowStamp(),
            lines: (c.lines || []).filter(l => l && l.p != null && Number(l.q) > 0)
                     .map(l => ({ p: l.p, q: Number(l.q), ...(l.other ? { other: true } : {}) })),
            ...keep(c)
          })).filter(c => c.lines.length);
        }
        if (crates != null) o.crates = Math.max(1, Math.min(CONFIG.maxCrates, parseInt(crates, 10) || o.crates));
        const after = aggregate(o);
        o.amendments = o.amendments || [];
        o.amendments.push({ when: nowStamp(), by: String(by || '').trim() || 'Rec admin', reason: String(reason).trim(), before, after });
        o.amended = true;
        o.wtnSentAt = null;                 // WTN content changed — must be re-sent
        if (clearFinalSo) o.finalSo = null;
        if (clearInvoiced) o.invoicedAt = null;
        if (clearCredit) o.creditAt = null;
        const counted = countedCrates(o);
        if (counted >= o.crates) { if (o.status !== 'done') { o.status = 'done'; } o.wtn = o.wtn || nextWTN(); }
        else { o.status = 'open'; }
        saveDb();
        json(res, 200, { ok: true, wtn: o.wtn, counted, of: o.crates, status: o.status });
      } catch (e) { json(res, 400, { error: 'Bad request' }); }
    });
  }
  if (req.method === 'POST' && p === '/api/sync') return syncFromNetSuite(r => json(res, 200, r));
  if (req.method === 'POST' && p === '/api/count') {
    return readBody(req, body => {
      try { const { orderId, by, lines, crates, photoId, extraPhotos, note } = JSON.parse(body); json(res, 200, addCount(orderId, by, lines, crates, photoId, extraPhotos, note)); }
      catch (e) { json(res, 400, { error: 'Bad request' }); }
    });
  }
  if (req.method === 'POST' && p === '/api/close-short') {
    return readBody(req, body => {
      try {
        const { orderId, reason } = JSON.parse(body);
        const o = db.orders.find(x => x.id === Number(orderId));
        if (!o) return json(res, 404, { error: 'Order not found' });
        if (rollGuard(res, [o])) return;   // monthly roll-up orders use Finish / Remove empty drop-off
        if (o.status !== 'open') return json(res, 400, { error: 'Order already completed' });
        const received = countedCrates(o);
        if (received < 1) return json(res, 400, { error: 'Nothing counted yet — count at least one crate before closing short' });
        if (received >= o.crates) return json(res, 400, { error: 'Nothing to close short — all crates are counted' });
        o.short = { expected: o.crates, received, reason: String(reason || '').trim(), when: nowStamp().split(',')[0] };
        o.crates = received;                 // WTN + totals now reflect what actually came back
        o.status = 'done';
        o.wtn = o.wtn || nextWTN();
        createNetSuiteSalesOrder(o);         // Phase 3 — raises the SO against the actual count
        saveDb();
        json(res, 200, { ok: true, wtn: o.wtn, received, expected: o.short.expected });
      } catch (e) { json(res, 400, { error: 'Bad request' }); }
    });
  }
  if (req.method === 'POST' && p === '/api/mark') {
    return readBody(req, body => {
      try {
        const { orderId, field, value } = JSON.parse(body);
        const o = db.orders.find(x => x.id === Number(orderId));
        if (!o) return json(res, 404, { error: 'Order not found' });
        if (field !== 'credit' && rollGuard(res, [o])) return;
        if (o.nosoClear && value) return json(res, 409, { error: `${o.so} was taken off No SO yet — Put it back first` });
        if (o.status !== 'done') return json(res, 400, { error: 'Order not counted yet' });
        const stamp = value ? nowStamp().split(',')[0] : null;
        if (field === 'wtnSent') o.wtnSentAt = stamp;
        else if (field === 'invoiced') o.invoicedAt = stamp;
        else if (field === 'credit') o.creditAt = stamp;
        else return json(res, 400, { error: 'Unknown field' });
        saveDb(); json(res, 200, { ok: true, stamp });
      } catch (e) { json(res, 400, { error: 'Bad request' }); }
    });
  }
  if (req.method === 'POST' && p === '/api/final-so') {
    return readBody(req, body => {
      try {
        const { orderId, finalSo } = JSON.parse(body);
        const o = db.orders.find(x => x.id === Number(orderId));
        if (!o) return json(res, 404, { error: 'Order not found' });
        if (rollGuard(res, [o])) return;
        o.finalSo = String(finalSo || '').trim() || null;
        saveDb(); json(res, 200, { ok: true });
      } catch (e) { json(res, 400, { error: 'Bad request' }); }
    });
  }
  /* Several drop-offs from one customer are one collection as far as the admin is
     concerned — one WTN, one sales order, one invoice. This folds every open
     drop-off for that customer into the oldest one, summing the crates expected
     and re-sequencing the crate log so the audit trail still reads straight.
     Only OPEN drop-offs with no WTN issued are ever touched: once a WTN is out
     with the customer it cannot be rewritten. */
  if (req.method === 'POST' && p === '/api/merge-drops') {
    return readBody(req, body => {
      try {
        const { orderId } = JSON.parse(body);
        const target = db.orders.find(x => x.id === Number(orderId));
        if (!target) return json(res, 404, { error: 'Order not found' });
        if (rollGuard(res, [target])) return;
        const key = String(target.cust || '').trim().toLowerCase();
        if (!key) return json(res, 400, { error: 'That collection has no customer name to group on' });
        const group = db.orders.filter(o => !rollLocked(o) && !o.rollVoidAt && !o.nosoClear && o.dropOff && o.status === 'open' && !o.wtn
          && String(o.cust || '').trim().toLowerCase() === key);
        if (group.length < 2) return json(res, 400, { error: 'Nothing to merge — only one open drop-off for this customer' });
        group.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')) || a.id - b.id);
        const keep = group[0], rest = group.slice(1), merged = [];
        rest.forEach(o => {
          let at = countedCrates(keep);
          (o.counts || []).forEach(c => {
            const n = c.crateTo ? (c.crateTo - c.crateFrom + 1) : 1;
            keep.counts.push(Object.assign({}, c, { crateFrom: at + 1, crateTo: at + n }));
            at += n;
          });
          /* Crates: what actually came in, never the sum of what was declared. The Rec
             team often enters the WHOLE delivery size on every crate they count, so
             adding the declared figures turned an 8-crate Rhino order into 14. */
          keep.crates = Math.max(keep.crates, o.crates);
          if (!keep.collectionAddress && o.collectionAddress) keep.collectionAddress = o.collectionAddress;
          merged.push(o.so);
          db.orders.splice(db.orders.indexOf(o), 1);
        });
        keep.mergedFrom = (keep.mergedFrom || []).concat(merged);
        keep.mergedAt = nowStamp().split(',')[0];
        if (countedCrates(keep) >= keep.crates) { keep.status = 'done'; keep.wtn = keep.wtn || nextWTN(); }
        saveDb();
        json(res, 200, { ok: true, into: keep.so, merged: merged.length, crates: keep.crates, completed: keep.status === 'done', wtn: keep.wtn });
      } catch (e) { json(res, 400, { error: 'Bad request' }); }
    });
  }
  /* Fold a hand-picked set of collections into one. The office ticks the rows on the
     No SO Yet tab, so nothing is guessed from customer spelling — which matters when
     the same account was typed six different ways on the tablet. Works on collections
     that are already closed and WTN'd, unlike merge-drops: the notes already issued
     are recorded against the result rather than thrown away. */
  if (req.method === 'POST' && p === '/api/consolidate') {
    return readBody(req, body => {
      try {
        const { targetId, sourceIds } = JSON.parse(body);
        const keep = db.orders.find(x => x.id === Number(targetId));
        if (!keep) return json(res, 404, { error: 'Target collection not found' });
        if (rollGuard(res, [keep])) return;
        if (keep.invoicedAt) return json(res, 400, { error: `${keep.so} is already invoiced — nothing can be folded into it` });
        const ids = [...new Set((sourceIds || []).map(Number))].filter(i => i !== keep.id);
        if (!ids.length) return json(res, 400, { error: 'Pick at least one other collection to fold in' });

        const sources = ids.map(i => db.orders.find(x => x.id === i));
        const missing = ids.filter((i, n) => !sources[n]);
        if (missing.length) return json(res, 404, { error: `Collection ${missing.join(', ')} not found — refresh and try again` });
        if (rollGuard(res, sources)) return;
        const billedSrc = sources.find(o => Pipeline.hasBilled(o));
        if (billedSrc) return json(res, 409, { error: `${billedSrc.so} has crates billed on a season WTN — it cannot be folded into another collection` });
        const invoiced = sources.filter(o => o.invoicedAt);
        if (invoiced.length) return json(res, 400, { error: `${invoiced.map(o => o.so).join(', ')} already invoiced — leave those out` });

        const folded = [], keptWtns = [];
        sources.forEach(o => {
          let at = countedCrates(keep);
          (o.counts || []).forEach(c => {
            const n = c.crateTo ? (c.crateTo - c.crateFrom + 1) : 1;
            keep.counts.push(Object.assign({}, c, { crateFrom: at + 1, crateTo: at + n }));
            at += n;
          });
          if (!keep.collectionAddress && o.collectionAddress) keep.collectionAddress = o.collectionAddress;
          if (o.wtn) keptWtns.push(o.wtn);
          folded.push(o.dropRef || o.so);
          db.orders.splice(db.orders.indexOf(o), 1);
        });
        keep.crates = Math.max(countedCrates(keep), keep.crates || 0);
        keep.mergedFrom = (keep.mergedFrom || []).concat(folded);
        keep.mergedWtns = (keep.mergedWtns || []).concat(keptWtns);
        keep.mergedAt = nowStamp().split(',')[0];
        if (countedCrates(keep) >= keep.crates) {
          keep.status = 'done';
          if (!keep.wtn) keep.wtn = nextWTN();
        }
        saveDb();
        json(res, 200, { ok: true, into: keep.so, cust: keep.cust, folded: folded.length,
          crates: keep.crates, counted: countedCrates(keep), keptWtns,
          completed: keep.status === 'done', wtn: keep.wtn });
      } catch (e) { json(res, 400, { error: 'Bad request' }); }
    });
  }
  /* Monthly customers (config.monthlyCustomers) get ONE sales order a month covering
     every collection in that month. This folds a month's collections for one monthly
     account onto that month's SO: crates sum, counts are re-sequenced, and any waste
     transfer notes already issued against the folded collections are kept on the
     record — a WTN is a legal document and is never thrown away. */
  if (req.method === 'POST' && p === '/api/monthly-merge') {
    return readBody(req, body => {
      try {
        const { orderId } = JSON.parse(body);
        const target = db.orders.find(x => x.id === Number(orderId));
        if (!target) return json(res, 404, { error: 'Order not found' });
        if (rollGuard(res, [target])) return;
        const acct = monthlyAccount(target.cust);
        if (!acct) return json(res, 400, { error: `${target.cust || 'That customer'} is not on the monthly customer list` });
        const month = String(target.date || '').slice(0, 7);
        if (!/^\d{4}-\d{2}$/.test(month)) return json(res, 400, { error: 'That collection has no usable date' });

        const group = db.orders.filter(o => !rollLocked(o) && !o.rollVoidAt && !o.nosoClear && !o.invoicedAt
          && String(o.date || '').slice(0, 7) === month
          && sameMonthlyAccount(o.cust, acct));
        if (group.length < 2) return json(res, 400, { error: `Only one ${acct.name} collection in ${month} — nothing to consolidate` });

        /* The month's SO is whichever record already carries a real reference. More
           than one means the month has been split across SOs already — that needs a
           human, not a guess. */
        const withSo = group.filter(o => !isPlaceholderRef(o.so));
        if (withSo.length > 1)
          return json(res, 400, { error: `${acct.name} has ${withSo.length} sales orders in ${month} (${withSo.map(o => o.so).join(', ')}) — monthly customers take one, so fix that first` });

        const keep = withSo[0] || group.slice().sort((a, b) =>
          String(a.date || '').localeCompare(String(b.date || '')) || a.id - b.id)[0];
        const rest = group.filter(o => o.id !== keep.id);
        const folded = [], keptWtns = [];
        rest.forEach(o => {
          let at = countedCrates(keep);
          (o.counts || []).forEach(c => {
            const n = c.crateTo ? (c.crateTo - c.crateFrom + 1) : 1;
            keep.counts.push(Object.assign({}, c, { crateFrom: at + 1, crateTo: at + n }));
            at += n;
          });
          if (!keep.collectionAddress && o.collectionAddress) keep.collectionAddress = o.collectionAddress;
          if (o.wtn) keptWtns.push(o.wtn);
          folded.push(o.dropRef || o.so);
          db.orders.splice(db.orders.indexOf(o), 1);
        });
        /* Crates on a monthly SO are what actually came in over the month, not the one
           line NetSuite billed — the app is the record of receipt until the API lands. */
        keep.crates = Math.max(countedCrates(keep), keep.crates || 0);
        keep.mergedFrom = (keep.mergedFrom || []).concat(folded);
        keep.mergedWtns = (keep.mergedWtns || []).concat(keptWtns);
        keep.mergedAt = nowStamp().split(',')[0];
        keep.monthlyMonth = month;
        if (countedCrates(keep) >= keep.crates) {
          keep.status = 'done';
          if (!keep.wtn) keep.wtn = nextWTN();
        }
        saveDb();
        json(res, 200, { ok: true, into: keep.so, account: acct.name, month,
          folded: folded.length, crates: keep.crates, counted: countedCrates(keep),
          keptWtns, completed: keep.status === 'done', wtn: keep.wtn });
      } catch (e) { json(res, 400, { error: 'Bad request' }); }
    });
  }
  /* Mark a collection as never going to get an SO — customers who only ever drop
     off. It leaves the No SO Yet queue, and the customer is remembered so their
     future drop-offs skip the queue on arrival. */
  if (req.method === 'POST' && p === '/api/no-so-expected') {
    return readBody(req, body => {
      try {
        const { orderId, value } = JSON.parse(body);
        const o = db.orders.find(x => x.id === Number(orderId));
        if (!o) return json(res, 404, { error: 'Order not found' });
        if (rollGuard(res, [o])) return;
        const on = value !== false;
        o.noSoExpected = on ? nowStamp().split(',')[0] : null;
        const key = String(o.cust || '').trim().toLowerCase();
        db.dropOnly = db.dropOnly || [];
        if (on) { if (key && !db.dropOnly.includes(key)) db.dropOnly.push(key); }
        else db.dropOnly = db.dropOnly.filter(k => k !== key);
        saveDb();
        json(res, 200, { ok: true, on, cust: o.cust });
      } catch (e) { json(res, 400, { error: 'Bad request' }); }
    });
  }
  /* Collections still awaiting a count 3 months after the SO was raised drop off
     Awaiting Count into the Archive tab on age alone. This pulls one back when the
     office knows it is genuinely still coming. */
  if (req.method === 'POST' && p === '/api/keep-open') {
    return readBody(req, body => {
      try {
        const { orderId } = JSON.parse(body);
        const o = db.orders.find(x => x.id === Number(orderId));
        if (!o) return json(res, 404, { error: 'Order not found' });
        if (rollGuard(res, [o])) return;
        if (o.status !== 'open') return json(res, 400, { error: 'Order is already counted' });
        o.keepOpen = nowStamp().split(',')[0];
        saveDb(); json(res, 200, { ok: true });
      } catch (e) { json(res, 400, { error: 'Bad request' }); }
    });
  }
  /* Move ONE counted crate from wherever it sits onto the right SO/TFO. For putting
     right a crate that was merged or attached to the wrong collection — the Pallex
     consignment is the proof of which SO it really travelled on. The target is found
     by reference or, if the app has never seen it (TFO refs aren't in the NetSuite
     feed), created as a counted collection under that reference. */
  if (req.method === 'POST' && p === '/api/move-crate') {
    return readBody(req, body => {
      try {
        const { orderId, countIndex, so, cust } = JSON.parse(body);
        const src = db.orders.find(x => x.id === Number(orderId));
        if (!src) return json(res, 404, { error: 'Order not found' });
        if (rollGuard(res, [src])) return;
        const norm = normaliseSO(so);
        if (!norm) return json(res, 400, { error: 'Enter the SO / TFO number' });
        const i = Number(countIndex);
        const c = (src.counts || [])[i];
        if (!c) return json(res, 400, { error: 'That crate is not on this collection — refresh and try again' });
        if (Pipeline.entryPack(src, c)) return json(res, 409, { error: 'That crate is billed on a season WTN — it cannot be moved' });
        if (src.invoicedAt) return json(res, 400, { error: `${src.so} is already invoiced — crates can't be moved off it` });
        let dst = db.orders.find(x => x.so === norm);
        if (dst && rollGuard(res, [dst])) return;
        if (dst && dst.id === src.id) return json(res, 400, { error: 'That crate is already on ' + norm });
        if (dst && dst.invoicedAt) return json(res, 400, { error: `${norm} is already invoiced` });
        const n = c.crateTo ? (c.crateTo - c.crateFrom + 1) : 1;
        const stamp = nowStamp().split(',')[0];
        const countDay = isoDate(String(c.when || '').split(',')[0]);
        let created = false;
        if (!dst) {
          dst = { id: ++db.seq, so: norm, cust: cust || src.cust,
            date: /^\d{4}-\d{2}-\d{2}$/.test(countDay) ? countDay : src.date,
            by: src.by, collectionAddress: '', crates: n, counts: [], status: 'open', wtn: null,
            finalSo: null, source: 'moved', dropOff: true };
          db.orders.unshift(dst); created = true;
        }
        /* A drop-off that was wrongly attached to an SO carries its own WTN. When its
           only crate leaves, the WTN goes with the crate and the SO goes back to being
           the untouched NetSuite order it was before the mistake. */
        const srcWasDrop = !!src.dropRef || /^(DROP|MANUAL)-/.test(String(src.so || ''));
        const srcEmptied = src.counts.length === 1;
        let at = countedCrates(dst);
        dst.counts.push(Object.assign({}, c, { crateFrom: at + 1, crateTo: at + n }));
        dst.crates = Math.max(countedCrates(dst), dst.crates || 0);
        dst.movedIn = (dst.movedIn || []).concat({ from: src.dropRef || src.so, when: stamp });
        if (srcEmptied && srcWasDrop && src.wtn) {
          if (!dst.wtn) dst.wtn = src.wtn; else dst.mergedWtns = (dst.mergedWtns || []).concat(src.wtn);
          src.wtn = null;
        }
        if (countedCrates(dst) >= dst.crates) { dst.status = 'done'; if (!dst.wtn) dst.wtn = nextWTN(); }
        dst.noSoExpected = null;
        /* take it off the source and re-number what's left */
        src.counts.splice(i, 1);
        let k = 0;
        src.counts.forEach(x => { const m = x.crateTo ? (x.crateTo - x.crateFrom + 1) : 1; x.crateFrom = k + 1; x.crateTo = k + m; k += m; });
        let removed = false;
        if (srcEmptied && /^(DROP|MANUAL)-/.test(String(src.so || ''))) {
          db.orders.splice(db.orders.indexOf(src), 1); removed = true;   // an empty placeholder has nothing left to keep
        } else if (srcEmptied && src.dropRef) {
          /* back to a clean, uncounted NetSuite order */
          src.status = 'open'; src.wtn = null; src.amended = false; src.dropOff = false;
          src.movedOut = (src.movedOut || []).concat({ to: norm, from: src.dropRef, when: stamp });
          delete src.dropRef; delete src.matchedAt; delete src.photoId; delete src.wtnSentAt;
        } else {
          src.movedOut = (src.movedOut || []).concat({ to: norm, when: stamp });
          src.mergedFrom = (src.mergedFrom || []);
          if (countedCrates(src) < src.crates) {
            src.status = 'open';
            if (src.wtn) src.amended = true;   // WTN already out for the old count — flag it to resend
          }
        }
        saveDb();
        json(res, 200, { ok: true, from: src.so, to: norm, created,
          toCounted: countedCrates(dst), toCrates: dst.crates, removed });
      } catch (e) { json(res, 400, { error: 'Bad request' }); }
    });
  }
  /* Attach the real SO to a drop-off once NetSuite raises it. The office does this
     from the No SO Yet tab; the collection keeps its counts, WTN and audit trail. */
  /* Undo a wrongly attached SO/TFO: the collection goes back to its DROP- reference
     (and onto No SO Yet) with its counts, WTN and audit trail intact. Only possible
     for a drop-off that had an SO attached (it has a dropRef) and is not invoiced.
     If attaching had absorbed an empty NetSuite order, the next sync brings it back. */
  if (req.method === 'POST' && p === '/api/unset-so') {
    return readBody(req, body => {
      try {
        const { orderId } = JSON.parse(body);
        const o = db.orders.find(x => x.id === Number(orderId));
        if (!o) return json(res, 404, { error: 'Order not found' });
        if (rollGuard(res, [o])) return;
        if (!o.dropRef) return json(res, 400, { error: `${o.so} came from NetSuite, not a drop-off — there is nothing to undo` });
        if (o.invoicedAt) return json(res, 400, { error: `${o.so} is already invoiced — untick Invoiced first` });
        const was = o.so;
        o.unsetSo = (o.unsetSo || []).concat({ so: was, when: nowStamp().split(',')[0] });
        o.so = o.dropRef;
        delete o.dropRef; delete o.matchedAt; delete o.soDate;
        saveDb();
        json(res, 200, { ok: true, from: was, to: o.so });
      } catch (e) { json(res, 400, { error: 'Bad request' }); }
    });
  }
  if (req.method === 'POST' && p === '/api/set-so') {
    return readBody(req, body => {
      try {
        const { orderId, so } = JSON.parse(body);
        const o = db.orders.find(x => x.id === Number(orderId));
        if (!o) return json(res, 404, { error: 'Order not found' });
        if (rollGuard(res, [o])) return;
        const norm = normaliseSO(so);
        if (!norm) return json(res, 400, { error: 'Enter an SO number' });
        const clash = db.orders.find(x => x.so === norm && x.id !== o.id);
        if (clash && rollGuard(res, [clash])) return;
        let absorbed = false;
        /* An SO turning up proves this was never a drop-off-only customer — usually a
           site name (Safestore, Big Yellow) that one of our customers raises SOs for.
           Take the name back off the drop-only list so its next drop-off queues again. */
        if (o.noSoExpected || (db.dropOnly || []).length) {
          const key = String(o.cust || '').trim().toLowerCase();
          if (db.dropOnly) db.dropOnly = db.dropOnly.filter(k => k !== key);
          o.noSoExpected = null;
        }
        if (clash) {
          if (clash.invoicedAt)
            return json(res, 400, { error: `${norm} is already invoiced — nothing can be added to it` });
          /* The SO is already live on the dashboard — part-counted, fully counted, or
             bigger than a closed drop-off. Add the drop-off's crates to the SO rather
             than refusing: the SO keeps its own record, date and WTN, the drop-off's
             counts join its crate log, and any WTN the drop-off had is kept on record. */
          if (clash.status !== 'open' || countedCrates(clash) > 0
              || (o.wtn && clash.crates > (countedCrates(o) || 0))) {
            const keep = clash;
            let at = countedCrates(keep);
            (o.counts || []).forEach(c => {
              const n = c.crateTo ? (c.crateTo - c.crateFrom + 1) : 1;
              keep.counts.push(Object.assign({}, c, { crateFrom: at + 1, crateTo: at + n }));
              at += n;
            });
            if (!keep.collectionAddress && o.collectionAddress) keep.collectionAddress = o.collectionAddress;
            if (!keep.photoId && o.photoId) keep.photoId = o.photoId;
            keep.crates = Math.max(countedCrates(keep), keep.crates || 0);
            keep.mergedFrom = (keep.mergedFrom || []).concat(o.dropRef || o.so);
            if (o.wtn) keep.mergedWtns = (keep.mergedWtns || []).concat(o.wtn);
            keep.mergedAt = nowStamp().split(',')[0];
            if (countedCrates(keep) >= keep.crates) {
              keep.status = 'done';
              if (!keep.wtn) keep.wtn = nextWTN();
            }
            db.orders.splice(db.orders.indexOf(o), 1);
            saveDb();
            return json(res, 200, { ok: true, so: norm, added: true, from: o.so,
              counted: countedCrates(keep), crates: keep.crates, completed: keep.status === 'done' });
          }
          /* Normal case: the drop-off was counted before NetSuite raised the SO, so a
             later sync pulled that SO in as its own empty order. Absorb it — the
             drop-off record takes the SO number. */
          o.cust = clash.cust; o.by = clash.by;        // NetSuite owns the customer and raiser
          o.soDate = clash.date;                        // keep the SO's own date for reference
          /* Do NOT overwrite o.date when crates have already been counted: that is the date
             the collection was physically counted, and month-end reporting runs off it. */
          if (!countedCrates(o)) o.date = clash.date;
          o.crates = Math.max(clash.crates, countedCrates(o) || 1, o.crates || 1);
          db.orders.splice(db.orders.indexOf(clash), 1);
          absorbed = true;
        }
        o.dropRef = o.dropRef || o.so;     // keep the DROP- reference for the audit trail
        o.so = norm;
        o.matchedAt = nowStamp().split(',')[0];
        saveDb();
        json(res, 200, { ok: true, so: norm, absorbed });
      } catch (e) { json(res, 400, { error: 'Bad request' }); }
    });
  }

  /* ================= redesign endpoints (all additive) ================= */
  const post = (path, fn) => req.method === 'POST' && p === path
    ? (readBody(req, body => { let b; try { b = JSON.parse(body || '{}'); } catch (e) { return json(res, 400, { error: 'Bad request' }); }
        try { fn(b); } catch (e) { console.error('[' + path + ']', e.message); json(res, 500, { error: 'Something went wrong — nothing was saved' }); } }), true)
    : false;
  const day = () => nowStamp().split(',')[0];
  const admin = () => Pipeline.adminCheck(ADMIN_KEY, req.headers['x-admin-key'], safeEqual);

  /* Dashboard switch for the evidence photos step on /count. Behind the access key like the
     rest of the dashboard; photos already saved stay on their counts either way. */
  if (post('/api/settings', b => {
    if (typeof b.extraPhotos !== 'boolean') return json(res, 400, { error: 'Nothing to change' });
    db.settings = Object.assign({}, db.settings, { extraPhotos: b.extraPhotos, extraPhotosAt: nowStamp(), extraPhotosBy: String(b.by || '').trim() || 'Rec admin' });
    if (!saveDb()) return json(res, 503, { error: 'Data store not ready — nothing was saved' });
    json(res, 200, { ok: true, extraPhotos: extraPhotosOn() });
  })) return;

  /* Processed on NetSuite — the per-order end of the pipeline. Sets the same
     invoicedAt the classic Invoiced tick sets, plus the NetSuite number. */
  if (post('/api/process', b => {
    const o = db.orders.find(x => x.id === Number(b.orderId));
    if (!o) return json(res, 404, { error: 'Order not found' });
    if (rollGuard(res, [o])) return;
    if (o.status !== 'done') return json(res, 400, { error: 'Order not counted yet' });
    if (Pipeline.hasBilled(o)) return json(res, 409, { error: `${o.so} has crates billed on a season WTN — bill it from Monthly accounts` });
    const ref = String(b.nsRef || '').trim().toUpperCase();
    if (!ref) return json(res, 400, { error: 'Enter the NetSuite SO or invoice number' });
    o.nsRef = ref; o.invoicedAt = day(); o.processedAt = nowStamp(); o.processedBy = String(b.by || '').trim() || 'Rec admin';
    saveDb(); json(res, 200, { ok: true, so: o.so, nsRef: ref, stamp: o.invoicedAt });
  })) return;

  /* Confirm (or reject) an alias match on a monthly account. Rejected visits leave
     the roll-up for good and go to No SO yet like any unknown drop-off. */
  if (post('/api/roll-confirm', b => {
    const ids = Array.isArray(b.orderIds) ? b.orderIds.map(Number) : [Number(b.orderId)];
    const list = ids.map(i => db.orders.find(x => x.id === i));
    if (!list.length || list.some(o => !o)) return json(res, 404, { error: 'Order not found — refresh and try again' });
    const bad = list.find(o => Pipeline.rollState(o, db.customers) !== 'pending');
    if (bad) return json(res, 400, { error: `${bad.so} is not waiting for a confirm` });
    const by = String(b.by || '').trim() || 'Rec admin';
    list.forEach(o => {
      const code = Pipeline.rollMatch(o, db.customers).code;
      if (b.confirm === false) { o.rollRejectCode = code; o.rollOutAt = day(); o.rollOutWhy = 'rejected by ' + by; o.noSoExpected = o.rollCode ? null : o.noSoExpected; }
      else {
        o.typedCust = o.typedCust || o.cust; o.rollConfirmedAt = day(); o.rollConfirmedBy = by; o.rollConfirmCode = code;
        if (o.dropOff) o.cust = (Pipeline.findCustomer(db.customers, code) || {}).name || o.cust;   // NetSuite owns an SO's customer
      }
    });
    saveDb(); json(res, 200, { ok: true, so: list[0].so, count: list.length, confirmed: b.confirm !== false });
  })) return;

  /* Process <customer>: close the open roll-up (Rec Admin's click, not the calendar)
     into one season WTN covering every confirmed, fully counted visit. */
  if (post('/api/rollup-process', b => {
    const c = Pipeline.findCustomer(db.customers, b.code);
    if (!c) return json(res, 404, { error: 'Customer not found' });
    const r0 = Pipeline.openRollup(db.orders, c.code, db.customers);
    if (c.billing !== 'monthly' && !r0.ready.length) return json(res, 400, { error: `${c.name} is billed per order now — switch it back to monthly before processing a roll-up` });
    if (!r0.ready.length) return json(res, 400, { error: `No counted crates on confirmed orders on the ${c.name} roll-up` });
    db.rollups = db.rollups || [];
    db.rollSeq = (db.rollSeq || 0) + 1;
    const days = r0.ready.map(o => o.date).filter(Boolean).sort();
    const billed = r0.ready.map(o => ({ o, list: Pipeline.unbilled(o) }));
    const all = [].concat(...billed.map(x => x.list));
    const r = { id: db.rollSeq, code: c.code, name: c.name, visitIds: r0.ready.map(o => o.id), wtn: nextWTN(),
      from: days[0] || '', to: days[days.length - 1] || '', crates: Pipeline.entriesCrates(all), units: Pipeline.entriesUnits(all), entries: all.length,
      createdAt: nowStamp(), createdBy: String(b.by || '').trim() || 'Rec admin', sentAt: null, nsRef: null, processedAt: null };
    db.rollups.unshift(r);
    /* stamp each crate entry with this pack; an order that is complete and now fully billed
       leaves the roll-up with the pack, a part-counted one stays for its next crates */
    billed.forEach(({ o, list }) => { list.forEach(e => { e.packId = r.id; }); o.rollCode = c.code; if (o.status === 'done') o.rollupId = r.id; });
    saveDb(); json(res, 200, { ok: true, rollup: r, left: r0.members.filter(o => o.status === 'open').length + r0.pending.length });
  })) return;

  /* Already billed: crates invoiced outside the app. Every UNBILLED crate entry on each order is
     marked packId 'ext:<n>' (packed crates untouched), with an order-level audit record. Marking an
     order that was waiting for Confirm confirms it — the person marking it has the invoice in hand.
     Anyone with the access key can mark; undo needs the admin key. */
  if (post('/api/roll-extbill', b => {
    const ref = String(b.ref || '').trim(), note = String(b.note || '').trim(), by = String(b.by || '').trim() || 'Rec admin';
    if (!ref) return json(res, 400, { error: 'Enter the NetSuite invoice or SO number it was billed on' });
    const ids = [...new Set(Array.isArray(b.orderIds) ? b.orderIds.map(Number) : [Number(b.orderId)])];   // the same order twice = once
    const list = ids.map(i => db.orders.find(x => x.id === i));
    if (!list.length || list.some(o => !o)) return json(res, 404, { error: 'Order not found — refresh and try again' });
    const off = list.find(o => !Pipeline.rollState(o, db.customers));
    if (off) return json(res, 400, { error: `${off.so} is not on a monthly roll-up` });
    const none = list.find(o => !Pipeline.unbilled(o).length);
    if (none) return json(res, 400, { error: `${none.so} has no unbilled crates to mark` });
    db.extSeq = (db.extSeq || 0) + 1;
    const n = db.extSeq, id = 'ext:' + n, when = nowStamp();
    let units = 0, crates = 0;
    list.forEach(o => {
      const m = Pipeline.rollMatch(o, db.customers), es = Pipeline.unbilled(o);
      const rec = { n, ref, note, by, when, crates: Pipeline.entriesCrates(es), units: Pipeline.entriesUnits(es),
        packsAtMark: [...new Set(o.counts.map(c => c.packId).filter(x => typeof x === 'number'))] };
      if (m.trust === 'confirm') {   // marking it billed is the confirmation; remember exactly what was there
        rec.confirmedByMark = { rollConfirmedAt: o.rollConfirmedAt || null, rollConfirmedBy: o.rollConfirmedBy || null, rollConfirmCode: o.rollConfirmCode || null };
        o.rollConfirmedAt = day(); o.rollConfirmedBy = by + ' (already billed ' + ref + ')'; o.rollConfirmCode = m.code; o.typedCust = o.typedCust || o.cust;
      }
      es.forEach(c => { c.packId = id; });
      o.rollCode = m.code;
      o.extBills = (o.extBills || []).concat(rec);
      units += rec.units; crates += rec.crates;
    });
    saveDb(); json(res, 200, { ok: true, n, ref, count: list.length, crates, units });
  })) return;
  /* Unmark already billed (admin key): only while none of the order's crates has been put on a
     season pack since; restores the order to the roll-up exactly as it was. */
  if (post('/api/roll-extbill-undo', b => {
    const chk = admin();
    if (!chk.ok) return json(res, chk.status, { error: chk.error });
    const o = db.orders.find(x => x.id === Number(b.orderId));
    if (!o) return json(res, 404, { error: 'Order not found' });
    const rec = Pipeline.lastExtBill(o);
    if (!rec) return json(res, 400, { error: `${o.so} has no already-billed mark to undo` });
    const packsNow = [...new Set(o.counts.map(c => c.packId).filter(x => typeof x === 'number'))];
    if (packsNow.some(p => !rec.packsAtMark.includes(p))) return json(res, 400, { error: `${o.so} has crates on a season WTN since it was marked — it cannot be unmarked` });
    if (o.invoicedAt || o.rollupId) return json(res, 400, { error: `${o.so} has been processed since — it cannot be unmarked` });
    o.counts.forEach(c => { if (c.packId === 'ext:' + rec.n) delete c.packId; });
    if (rec.confirmedByMark) { ['rollConfirmedAt', 'rollConfirmedBy', 'rollConfirmCode'].forEach(k => { if (rec.confirmedByMark[k] == null) delete o[k]; else o[k] = rec.confirmedByMark[k]; }); }
    rec.undoneAt = nowStamp(); rec.undoneBy = String(b.by || '').trim() || 'Admin';
    saveDb(); json(res, 200, { ok: true, so: o.so, ref: rec.ref });
  })) return;

  /* Remove empty drop-off: a member with no crates counted. Marked void and audited, never deleted. */
  if (post('/api/roll-remove', b => {
    const o = db.orders.find(x => x.id === Number(b.orderId));
    if (!o) return json(res, 404, { error: 'Order not found' });
    if (!Pipeline.rollState(o, db.customers)) return json(res, 400, { error: `${o.so} is not on a monthly roll-up` });
    if ((o.counts || []).length) return json(res, 400, { error: `${o.so} has crates counted — it cannot be removed` });
    if (!o.dropOff) return json(res, 400, { error: `${o.so} is a NetSuite order — close it in NetSuite` });
    o.rollVoidAt = nowStamp(); o.rollVoidBy = String(b.by || '').trim() || 'Rec admin'; o.rollVoidWhy = 'empty drop-off removed from the monthly roll-up';
    saveDb(); json(res, 200, { ok: true, so: o.so });
  })) return;
  /* Put back (override): undo Remove empty drop-off, e.g. when a crate for it turns up after all.
     It rejoins its roll-up and the tablet can count on it again. Logged on the order. */
  if (post('/api/roll-unremove', b => {
    const o = db.orders.find(x => x.id === Number(b.orderId));
    if (!o) return json(res, 404, { error: 'Order not found' });
    if (!o.rollVoidAt) return json(res, 400, { error: `${o.so} has not been removed` });
    if (o.invoicedAt || Pipeline.hasBilled(o)) return json(res, 400, { error: `${o.so} has been billed — it cannot be put back` });
    if (!Pipeline.rollMatch(Object.assign({}, o, { rollVoidAt: null }), db.customers)) return json(res, 400, { error: `${o.so} is not on a monthly account any more — it cannot be put back` });
    const by = String(b.by || '').trim() || 'Rec admin';
    (o.rollPutBack = o.rollPutBack || []).push({ rollVoidAt: o.rollVoidAt, rollVoidBy: o.rollVoidBy || null, putBackAt: nowStamp(), putBackBy: by });
    delete o.rollVoidAt; delete o.rollVoidBy; delete o.rollVoidWhy;
    saveDb(); json(res, 200, { ok: true, so: o.so });
  })) return;
  /* ---- No SO yet tidy (17/12/2026) ----
     Take off: a drop-off on No SO yet that should never be billed (RMA return, came back by
     mistake, duplicate, untraceable). A reason is required; nothing is billed or deleted, the
     order is frozen, and its crates stay in the Defra export because they were received.
     Put back undoes it. Both are logged on the order in nosoClearLog. */
  if (post('/api/noso-clear', b => {
    const o = db.orders.find(x => x.id === Number(b.orderId));
    if (!o) return json(res, 404, { error: 'Order not found' });
    if (!Pipeline.canTakeOff(o, db.customers)) return json(res, 400, { error: `${o.so} can only be taken off from No SO yet, or from Counted if it is a drop-off` });
    if (rollGuard(res, [o])) return;
    const from = Pipeline.stageOf(o, undefined, db.customers);
    const reason = String(b.reason || '').trim(), note = String(b.note || '').trim().replace(/\s+/g, ' ').slice(0, 300);
    if (!Pipeline.CLEAR_REASONS.includes(reason)) return json(res, 400, { error: 'Pick a reason' });
    if (reason === 'Other' && note.length < 3) return json(res, 400, { error: 'Say why in the note' });
    const by = String(b.by || '').trim() || 'Rec admin', when = nowStamp();
    o.nosoClear = { reason, note, by, when, from };
    (o.nosoClearLog = o.nosoClearLog || []).push({ action: 'off', reason, note, by, when, from });
    saveDb(); json(res, 200, { ok: true, so: o.so });
  })) return;
  if (post('/api/noso-unclear', b => {
    const o = db.orders.find(x => x.id === Number(b.orderId));
    if (!o) return json(res, 404, { error: 'Order not found' });
    if (!o.nosoClear) return json(res, 400, { error: `${o.so} has not been taken off` });
    const by = String(b.by || '').trim() || 'Rec admin';
    (o.nosoClearLog = o.nosoClearLog || []).push({ action: 'back', by, when: nowStamp() });
    delete o.nosoClear;
    saveDb(); json(res, 200, { ok: true, so: o.so, stage: Pipeline.stageOf(o, undefined, db.customers) });
  })) return;
  /* Change customer: fix the name typed on the tablet for a drop-off on No SO yet ("Ch" for Chubb,
     "Unknown — see photo"). A name that matches a monthly account lands on its card as needs
     Confirm, never straight onto a bill. Old and new names are logged in custLog. */
  if (post('/api/noso-customer', b => {
    const o = db.orders.find(x => x.id === Number(b.orderId));
    if (!o) return json(res, 404, { error: 'Order not found' });
    if (Pipeline.stageOf(o, undefined, db.customers) !== 'noso') return json(res, 400, { error: `${o.so} is not on No SO yet` });
    if (rollGuard(res, [o])) return;
    const cust = String(b.cust || '').trim().replace(/\s+/g, ' ');
    if (Pipeline.norm(cust).length < 2) return json(res, 400, { error: 'Enter the customer name' });
    if (cust.length > 120) return json(res, 400, { error: 'Name is too long (120 characters at most)' });
    if (cust === o.cust) return json(res, 400, { error: 'That is already the name on it' });
    /* The new name may put it on a monthly account, which splits its Defra receipt row per count day.
       Refused when that would change a row for waste received in an earlier quarter (return may be
       filed) — the same rule as moving a not-sent WTN onto a roll-up. */
    const after = Object.assign({}, o, { cust, custLog: (o.custLog || []).concat({}), custCode: o.custMatch === 'picked' ? null : o.custCode,
      custMatch: o.custMatch === 'picked' ? null : o.custMatch, rollConfirmedAt: null, rollConfirmCode: null });
    const qNow = Pipeline.quarterOf(Pipeline.ukIso(day()));
    const rows = x => JSON.stringify(Pipeline.defraOrders([x], db.rollups, db.customers).map(r => [r.wtn, r.defraDay || null, r.crates, (r.counts || []).length]));
    if ((o.counts || []).some(c => Pipeline.quarterOf(Pipeline.ukIso(c.when)) !== qNow) && rows(o) !== rows(after))
      return json(res, 400, { error: `${o.so} was counted over several days, some in an earlier quarter — moving it to a monthly account would change a Defra return that may be filed. Link the SO or take it off instead.` });
    const by = String(b.by || '').trim() || 'Rec admin';
    (o.custLog = o.custLog || []).push({ from: o.cust, to: cust, by, when: nowStamp() });
    o.cust = cust;
    if (o.custMatch === 'picked') { delete o.custCode; delete o.custMatch; }   // a list pick no longer stands for the new name
    delete o.rollConfirmedAt; delete o.rollConfirmCode;                         // an old Confirm does not carry to a new name
    const m = Pipeline.rollMatch(o, db.customers);
    saveDb(); json(res, 200, { ok: true, so: o.so, cust, monthly: m ? m.code : null, stage: Pipeline.stageOf(o, undefined, db.customers) });
  })) return;
  /* Finish: a part-counted member whose counted crates are all billed and no more are
     coming. It closes at what came in and leaves the roll-up with its last pack. */
  if (post('/api/roll-finish', b => {
    const o = db.orders.find(x => x.id === Number(b.orderId));
    if (!o) return json(res, 404, { error: 'Order not found' });
    if (Pipeline.rollState(o, db.customers) !== 'member') return json(res, 400, { error: `${o.so} is not a confirmed roll-up order` });
    if (!Pipeline.hasBilled(o) || Pipeline.unbilled(o).length) return json(res, 400, { error: `${o.so} still has crates to bill — Process them first` });
    const last = Math.max(0, ...o.counts.map(c => c.packId).filter(x => typeof x === 'number')), r = (db.rollups || []).find(x => x.id === last);
    if (!last) {   // billed outside the roll-up only: close it at what came in; it stays in Processed
      if (o.status === 'open') { o.short = { expected: o.crates, received: countedCrates(o), reason: 'finished — already billed outside the roll-up', when: day() }; o.crates = countedCrates(o); o.status = 'done'; }
      o.rollFinishedAt = nowStamp(); saveDb(); return json(res, 200, { ok: true, so: o.so, pack: (Pipeline.lastExtBill(o) || {}).ref });
    }
    if (o.status === 'open') { o.short = { expected: o.crates, received: countedCrates(o), reason: 'finished on the monthly roll-up', when: day() }; o.crates = countedCrates(o); o.status = 'done'; }
    o.rollupId = last; o.rollFinishedAt = nowStamp();
    if (r && r.sentAt) o.wtnSentAt = r.sentAt;
    if (r && r.processedAt) { o.invoicedAt = String(r.processedAt).split(',')[0]; o.nsRef = r.nsRef; }
    saveDb(); json(res, 200, { ok: true, so: o.so, pack: r && r.wtn });
  })) return;

  /* Season WTN: sent / processed on NetSuite (and back). The visits carry the same
     wtnSentAt / invoicedAt stamps so /classic and the reports read them correctly. */
  if (post('/api/rollup-mark', b => {
    const r = (db.rollups || []).find(x => x.id === Number(b.id));
    if (!r || r.voidedAt) return json(res, 404, { error: 'Roll-up not found' });
    const visits = db.orders.filter(o => o.rollupId === r.id);   // part-counted ones stay on the open roll-up
    const on = b.value !== false, stamp = on ? day() : null;
    if (b.field === 'sent' && !on && r.processedAt) return json(res, 400, { error: `${r.wtn} is processed on NetSuite — undo that first` });
    if (b.field === 'sent') {
      r.sentAt = stamp; visits.forEach(o => { o.wtnSentAt = stamp; });
    } else if (b.field === 'processed') {
      const ref = String(b.nsRef || '').trim().toUpperCase();
      if (on && !ref) return json(res, 400, { error: 'Enter the NetSuite SO or invoice number' });
      if (on && !r.sentAt) return json(res, 400, { error: 'Mark the season WTN as sent first' });
      r.processedAt = on ? nowStamp() : null; r.nsRef = on ? ref : null; r.processedBy = on ? (String(b.by || '').trim() || 'Rec admin') : null;
      visits.forEach(o => { o.invoicedAt = stamp; o.nsRef = on ? ref : o.nsRef; });
    } else return json(res, 400, { error: 'Unknown field' });
    saveDb(); json(res, 200, { ok: true, id: r.id, stamp });
  })) return;

  /* A pack generated by mistake, not yet sent: void it and put the visits back on the
     open roll-up. The season WTN number is kept on the record as void, never reused. */
  if (post('/api/rollup-undo', b => {
    const r = (db.rollups || []).find(x => x.id === Number(b.id));
    if (!r || r.voidedAt) return json(res, 404, { error: 'Roll-up not found' });
    if (r.processedAt) return json(res, 400, { error: `${r.wtn} is processed on NetSuite — it cannot be voided` });
    if (r.sentAt) return json(res, 400, { error: `${r.wtn} is marked as sent — untick that first` });
    r.voidedAt = nowStamp(); r.voidedBy = String(b.by || '').trim() || 'Rec admin';
    const still = (Pipeline.findCustomer(db.customers, r.code) || {}).billing === 'monthly';
    db.orders.forEach(o => (o.counts || []).forEach(c => { if (c.packId === r.id) delete c.packId; }));
    db.orders.forEach(o => { if (o.rollupId !== r.id) return; delete o.rollupId;
      if (!still && o.rollCode) o.noSoExpected = null; });   // per order again: back to its own stage
    saveDb(); json(res, 200, { ok: true, wtn: r.wtn });
  })) return;

  /* Customer billing (admin key). Per order -> monthly pulls the customer's open orders
     into the roll-up; monthly -> per order puts them back (refused while a pack is unsent). */
  if (post('/api/customer-billing', b => {
    const chk = admin();
    if (!chk.ok) return json(res, chk.status, { error: chk.error });
    const c = Pipeline.findCustomer(db.customers, b.code);
    if (!c) return json(res, 404, { error: 'Customer not found' });
    const to = b.billing === 'monthly' ? 'monthly' : 'per-order';
    if (c.billing === to) return json(res, 400, { error: `${c.name} is already ${to}` });
    if (to === 'per-order' && (db.rollups || []).some(r => r.code === c.code && !r.sentAt && !r.voidedAt))
      return json(res, 400, { error: 'Mark the pack sent or void it first' });
    if (to === 'per-order') {
      const part = db.orders.filter(o => Pipeline.partBilled(o) && (o.rollCode === c.code || (Pipeline.rollMatch(o, db.customers) || {}).code === c.code));
      if (part.length) return json(res, 400, { error: `${part.length} order(s) have crates already billed (on a season WTN or marked already billed) and are not finished: ${part.slice(0, 8).map(o => o.so).join(', ')}${part.length > 8 ? '…' : ''}. Finish them first so every later crate is billed exactly once.` });
    }
    /* Membership is derived, so switching billing is all it takes: monthly pulls every open
       order of this customer into the roll-up now; per order puts each back in its stage. */
    const moved = Pipeline.movesOnToggle(db.orders, db.customers, c.code, to);
    if (to === 'per-order') db.orders.forEach(o => { if (o.rollCode === c.code && !o.rollupId && !o.invoicedAt) o.noSoExpected = null; });
    const split = to === 'per-order' ? moved.total : 0;
    c.history = c.history || [];
    c.history.unshift({ by: String(b.by || '').trim() || 'Admin', when: nowStamp(), from: c.billing, to });
    c.billing = to;
    saveDb(); json(res, 200, { ok: true, code: c.code, billing: to, split, moved });
  })) return;

  /* Add a customer to the billing list (admin key). It starts per order, so nothing moves until
     it is switched to monthly with the button above. Logged on the record (addedBy / addedAt). */
  if (post('/api/customer-add', b => {
    const chk = admin();
    if (!chk.ok) return json(res, chk.status, { error: chk.error });
    const aliases = (Array.isArray(b.aliases) ? b.aliases : []).map(a => String(a || '').trim().replace(/\s+/g, ' ')).filter(Boolean);
    const name = String(b.name || '').trim().replace(/\s+/g, ' '), code = Pipeline.cleanCode(b.code);
    const bad = Pipeline.customerProblem(db.customers, code, name, aliases);
    if (bad) return json(res, 400, { error: bad });
    const by = String(b.by || '').trim() || 'Admin', when = nowStamp();
    const c = { code, name, aliases, billing: 'per-order', history: [], note: '', addedBy: by, addedAt: when,
      aliasLog: aliases.map(alias => ({ alias, action: 'add', by, when })) };
    db.customers.push(c);
    saveDb(); json(res, 200, { ok: true, customer: c });
  })) return;

  /* Take off a customer added by mistake (admin key) — only while nothing depends on it. */
  if (post('/api/customer-remove', b => {
    const chk = admin();
    if (!chk.ok) return json(res, chk.status, { error: chk.error });
    const c = Pipeline.findCustomer(db.customers, b.code);
    if (!c) return json(res, 404, { error: 'Customer not found' });
    const bad = Pipeline.customerRemovable(c, db.orders, db.rollups);
    if (bad) return json(res, 400, { error: bad });
    db.customers = db.customers.filter(x => x !== c);
    (db.customerLog = db.customerLog || []).push({ action: 'remove', code: c.code, name: c.name, by: String(b.by || '').trim() || 'Admin', when: nowStamp() });
    saveDb(); json(res, 200, { ok: true, code: c.code });
  })) return;

  /* Aliases (admin key). An alias only widens 'needs Confirm' matching, so what it catches waits
     for Rec Admin to confirm. Every add and remove is logged on the customer record. */
  if (post('/api/customer-alias', b => {
    const chk = admin();
    if (!chk.ok) return json(res, chk.status, { error: chk.error });
    const c = Pipeline.findCustomer(db.customers, b.code);
    if (!c) return json(res, 404, { error: 'Customer not found' });
    const alias = String(b.alias || '').trim().replace(/\s+/g, ' '), by = String(b.by || '').trim() || 'Admin';
    const action = b.action === 'remove' ? 'remove' : 'add';
    let next;
    if (action === 'remove') {
      const i = (c.aliases || []).findIndex(x => Pipeline.norm(x) === Pipeline.norm(alias));
      if (i < 0) return json(res, 400, { error: `“${alias}” is not an alias of ${c.name}` });
      next = c.aliases.filter((_, j) => j !== i);
    } else {
      const bad = Pipeline.aliasProblem(db.customers, c.code, alias);
      if (bad) return json(res, 400, { error: bad });
      next = (c.aliases || []).concat(alias);
    }
    const moved = Pipeline.aliasMoves(db.orders, db.customers, c.code, next);
    c.aliases = next;
    (c.aliasLog = c.aliasLog || []).push({ alias, action, by, when: nowStamp() });
    saveDb(); json(res, 200, { ok: true, code: c.code, aliases: c.aliases, moved });
  })) return;

  /* Per-order WTNs marked sent that never went out (admin key): the same as "Not sent — back to
     Counted" on each order, in one go. Only orders that then join this account's roll-up. */
  if (post('/api/customer-wtn-unsend', b => {
    const chk = admin();
    if (!chk.ok) return json(res, chk.status, { error: chk.error });
    const c = Pipeline.findCustomer(db.customers, b.code);
    if (!c) return json(res, 404, { error: 'Customer not found' });
    const ok = Pipeline.sentOffRoll(db.orders, db.customers, c.code);
    const ids = [...new Set((Array.isArray(b.orderIds) ? b.orderIds : []).map(Number))];
    if (!ids.length) return json(res, 400, { error: 'No orders picked' });
    const bad = ids.find(i => !ok.some(o => o.id === i));
    if (bad != null) return json(res, 400, { error: `${(db.orders.find(o => o.id === bad) || {}).so || 'An order'} cannot move — refresh and try again` });
    /* Moving onto a roll-up splits the Defra receipt row per count day. Refused only when that
       would change a row for waste received in an earlier quarter (its return may be filed); an
       order counted on one day keeps exactly the same row. */
    const qNow = Pipeline.quarterOf(Pipeline.ukIso(day()));
    const rows = o => JSON.stringify(Pipeline.defraOrders([o], db.rollups, db.customers).map(r => [r.wtn, r.defraDay || null, r.crates, (r.counts || []).length]));
    const old = ids.map(i => db.orders.find(x => x.id === i)).find(o => (o.counts || []).some(c => Pipeline.quarterOf(Pipeline.ukIso(c.when)) !== qNow)
      && rows(o) !== rows(Object.assign({}, o, { wtnSentAt: null })));
    if (old) return json(res, 400, { error: `${old.so} was counted over several days, some in an earlier quarter — moving it would change a Defra return that may be filed, so it stays per order. Untick it and move the rest.` });
    const by = String(b.by || '').trim() || 'Admin', when = nowStamp();
    ids.forEach(i => { const o = db.orders.find(x => x.id === i);
      o.wtnUnsent = (o.wtnUnsent || []).concat({ was: o.wtnSentAt, wtn: o.wtn, by, when, why: 'not sent — moved to the ' + c.code + ' roll-up' });
      o.wtnSentAt = null; });
    saveDb(); json(res, 200, { ok: true, code: c.code, count: ids.length });
  })) return;

  json(res, 404, { error: 'Not found' });
});

function sendFile(res, name) {
  const f = path.join(__dirname, 'public', name);
  fs.readFile(f, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Missing ' + name); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(name)] || 'text/plain' });
    res.end(data);
  });
}

server.listen(process.env.PORT || CONFIG.port, () => {
  console.log(`CheckFire Recycling Returns running:`);
  console.log(`  Dashboard:    http://localhost:${CONFIG.port}/`);
  console.log(`  Counter form: http://localhost:${CONFIG.port}/count`);
  console.log(`  Auto-sync every ${CONFIG.netsuite.autoSyncMinutes} min from NetSuite web query`);
});
