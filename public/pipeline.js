/* =========================================================================
   Pipeline rules — shared by server.js (require) and the dashboard (<script>).
   Zero dependencies. Nothing here writes to the store: it only DERIVES the stage
   of a collection from the fields the live app has always kept, plus a few new
   ones that are only ever added (never renamed or removed), so /classic and a
   rollback to the pre-redesign tag still read the same data correctly.

   Stage of a collection (first rule that matches wins):
     monthly    on a monthly customer's open roll-up (or waiting for Rec Admin to
                confirm an alias match) — shown under Monthly accounts
     rolled     covered by a season WTN — the roll-up record carries its stage
     archive    still uncounted 90+ days after the SO was raised (live meaning)
     awaiting   status 'open'
     noso       counted on a DROP-/MANUAL- placeholder: no real SO attached yet
     processed  invoicedAt set (processed on NetSuite; nsRef holds the number)
     wtn        wtnSentAt set
     counted    everything else that is 'done'
   New, additive order fields: custCode, custMatch ('picked'|'alias'), rollCode,
   rollConfirmedAt/By, rollOutAt/Why, rollupId, nsRef, processedAt, processedBy.
   ========================================================================= */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Pipeline = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const AGED_DAYS = 90;
  const STAGES = ['awaiting', 'noso', 'counted', 'wtn', 'processed'];

  function isPlaceholder(so) { return /^(DROP|MANUAL)-/.test(String(so || '')); }
  /* Same test the live No SO Yet tab uses: the reference, not o.source, so it
     clears the moment set-so swaps the DROP- ref for the real SO. */
  /* noSoExpected on an order that was stamped for a roll-up (rollCode, 385cc58) only hid it
     from /classic — it does not make it a drop-only customer, so it still needs an SO. */
  function noSo(o) { return isPlaceholder(o.so) && !(o.noSoExpected && !o.rollCode); }
  function ageDays(iso, now) {
    const d = new Date(String(iso || '') + 'T00:00:00');
    if (isNaN(d)) return 0;
    return Math.max(0, Math.floor(((now || Date.now()) - d.getTime()) / 86400000));
  }
  function isAged(o, now) { return o.status === 'open' && !o.keepOpen && ageDays(o.date, now) > AGED_DAYS; }

  /* ---------- customers ---------- */
  function norm(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
  function findCustomer(customers, code) {
    const c = String(code || '').trim().toUpperCase();
    return c ? (customers || []).find(x => String(x.code || '').toUpperCase() === c) || null : null;
  }
  /* Typed text that is EXACTLY a code, name or alias (ignoring case/punctuation).
     Strict on purpose: "chubb" matches the alias, "chubb fire alarms ltd" does not. */
  function matchTyped(customers, text) {
    const t = norm(text);
    if (!t) return null;
    for (const c of customers || []) {
      if (norm(c.code) === t) return { customer: c, by: 'code' };
      if (norm(c.name) === t) return { customer: c, by: 'name' };
      if ((c.aliases || []).some(a => norm(a) === t)) return { customer: c, by: 'alias' };
    }
    return null;
  }
  /* Suggestions for the /count picker — substring on code, name or alias. */
  function suggest(customers, text, max) {
    const t = norm(text);
    if (!t) return [];
    return (customers || []).filter(c =>
      norm(c.code).includes(t) || norm(c.name).includes(t) || (c.aliases || []).some(a => norm(a).includes(t))
    ).slice(0, max || 6);
  }
  /* How a new drop-off is attributed. Picked from the list = trusted. Typed text that
     only matches = flagged for Rec Admin to confirm. No match = today's behaviour. */
  function classifyDropoff(customers, pickedCode, typed) {
    const picked = findCustomer(customers, pickedCode);
    if (picked) return { customer: picked, match: 'picked', roll: picked.billing === 'monthly' };
    const m = matchTyped(customers, typed);
    if (m && m.customer.billing === 'monthly') return { customer: m.customer, match: 'alias', roll: true };
    return { customer: null, match: null, roll: false };
  }
  /* Aliases added after the store was seeded. Applied once, additively, to the live record:
     an alias only ever widens 'needs Confirm' matching, it never makes an order trusted. */
  const ALIAS_ADDS = [{ code: 'CNI0222', alias: 'chubby fire and security ltd', why: 'David confirmed DROP-2026-0002 is Chubb (26/10/2026)' },
    { code: 'FP704', alias: 'Firemark Scrap Warehouse', why: 'NetSuite name for Firemark orders; David asked (29/10/2026)' }];
  /* An alias removed on the Customers tab stays removed: it is never re-added here. */
  function addAliases(customers) {
    let n = 0;
    ALIAS_ADDS.forEach(a => { const c = findCustomer(customers, a.code);
      if (c && (c.aliasLog || []).some(x => x.action === 'remove' && norm(x.alias) === norm(a.alias))) return;
      if (c && !(c.aliases || []).some(x => norm(x) === norm(a.alias))) { c.aliases = (c.aliases || []).concat(a.alias); (c.aliasLog = c.aliasLog || []).push({ alias: a.alias, why: a.why }); n++; } });
    return n;
  }
  function seedCustomers(config) {
    const out = [{ code: 'CNI0222', name: 'Chubb Fire and Security Ltd', aliases: ['chubb', 'chubb fire', 'chubby fire and security ltd'],
      billing: 'monthly', history: [], note: '' }];
    ((config && config.monthlyCustomers) || []).forEach(m => {
      if (out.some(c => c.code && c.code === m.code && m.code)) return;
      out.push({ code: m.code || '', name: m.name || m.match || '', aliases: m.match ? [m.match] : [],
        billing: 'per-order', history: [], note: 'previously tagged monthly in config' });
    });
    return out;
  }

  /* ---------- roll-ups ---------- */
  /* 'member' = counts towards the open roll-up; 'pending' = alias match waiting for
     Confirm (excluded until then); null = not on a roll-up. */
  /* ---------- roll-up membership (derived, never stored) ----------
     While a customer is on Monthly rolling, EVERY open order of theirs belongs to the
     open roll-up: NetSuite SOs and drop-offs, whenever they were created, whether they
     are still being counted, waiting for an SO or fully counted. Not members: orders
     already on a pack (rollupId), WTN sent, invoiced, or archived (90+ days uncounted).
     Membership is worked out from the customer list every time, so switching billing
     pulls orders in or puts them back with nothing written to the orders themselves.
     Strict matching, because a mix-up bills the wrong customer:
       trusted  picked from the list on /count, or a NetSuite order whose company name
                (or code) equals the account exactly, ignoring case, punctuation, Ltd/Limited
       confirm  anything typed on the tablet (drop-offs) that matches the name or code,
                and any alias match — excluded from Process until Rec Admin confirms
       none     no match: stays per order
     "Not <code>" (rollRejectCode) takes an order off that account for good. */
  function companyNorm(s) { return norm(String(s || '').replace(/&/g, ' and ')).replace(/\b(ltd|limited)\b/g, ' ').replace(/\s+/g, ' ').trim(); }
  function rejectedCode(o) {
    if (o.rollRejectCode) return o.rollRejectCode;
    return (o.rollOutAt && /^rejected/.test(o.rollOutWhy || '')) ? o.rollCode : null;   // 385cc58 data
  }
  /* An RMA return logged on the tablet (the paperwork photo shows an RMA number, e.g. 'Rma16435'),
     not a recycling crate. Label only: it changes no stage or billing. Needs digits after RMA so
     names like 'Armagh' or 'Carmarthen' never match. */
  function rmaRef(o) {
    for (const f of [o && o.claimedRef, o && o.so, o && o.typedCust, o && o.cust]) {   // each field on its own
      const m = /\br\s*m\s*a\s*(?:no\.?|number|#|:|[-–_])?\s*(\d{3,})/i.exec(String(f || '')) || /rma(\d{3,})/i.exec(String(f || ''));   // glued, e.g. 2cratesRma16435
      if (m) return 'RMA' + m[1];
    }
    return null;
  }
  /* Taken off No SO yet by the office with a reason (RMA return, came back by mistake, duplicate…).
     Not billed anywhere and frozen until Put back, but the crates were physically received, so
     they stay in the Defra receipt-of-waste export. Logged on the order, never deleted. */
  function isCleared(o) { return !!(o && o.nosoClear); }
  /* Take off is offered on No SO yet, and on Counted for drop-offs only (a NetSuite SO is closed in
     NetSuite). Nothing once a WTN is marked sent or it is billed. */
  function canTakeOff(o, customers, now) {
    const st = stageOf(o, now, customers);
    if (hasBilled(o)) return false;
    return st === 'noso' || (st === 'counted' && isPlaceholder(o.so));   // a drop-off given a real SO is a NetSuite order now
  }
  const CLEAR_REASONS = ['RMA return — not a rec count', 'Came back by mistake — not ours to scrap', 'Duplicate of another drop-off', 'Can\'t trace the customer', 'Other'];
  function rollMatch(o, customers, now) {
    if (!o || o.rollVoidAt || o.nosoClear || o.rollupId || o.invoicedAt || o.wtnSentAt) return null;
    if (isAged(o, now) && !hasBilled(o)) return null;   // part-billed: stays until Finish, never drops into Archive
    /* Per-order billing is whole-order (one Invoiced tick), so it can never bill just the crates
       left on a part-billed order. Such an order therefore stays on the roll-up of the account that
       billed it (rollCode) until it is finished — whatever that account's billing is now — so every
       later crate is billed exactly once, on the next roll-up. */
    if (o.rollCode && partBilled(o)) { const c = findCustomer(customers, o.rollCode); if (c) return { code: c.code, trust: 'trusted', sticky: true }; }
    const rej = rejectedCode(o), typed = !!o.dropOff || o.source === 'unmatched' || o.source === 'moved' || !!(o.custLog && o.custLog.length);   // a name changed by hand always needs Confirm
    const cn = companyNorm(o.cust), n = norm(o.cust);
    for (const c of customers || []) {
      if (c.billing !== 'monthly' || !c.code || rej === c.code) continue;
      let trust = null;
      if (o.custCode === c.code && o.custMatch === 'picked') trust = 'trusted';
      else if (cn && (cn === companyNorm(c.name) || n === norm(c.code))) trust = typed ? 'confirm' : 'trusted';
      else if (n && (c.aliases || []).some(a => norm(a) === n || companyNorm(a) === cn)) trust = 'confirm';
      if (!trust) continue;
      if (trust === 'confirm' && o.rollConfirmedAt && (o.rollConfirmCode || o.rollCode) === c.code) trust = 'trusted';
      return { code: c.code, trust };
    }
    return null;
  }
  /* 'member' = trusted on the open roll-up; 'pending' = waiting for Confirm; null = not on one. */
  function rollState(o, customers, now) {
    const m = rollMatch(o, customers, now);
    return m ? (m.trust === 'trusted' ? 'member' : 'pending') : null;
  }
  function stageOf(o, now, customers) {
    if (o.rollVoidAt) return 'removed';            // empty drop-off taken off a roll-up (kept, audited)
    if (o.nosoClear) return 'cleared';             // taken off No SO yet with a reason (kept, audited, not billed)
    if (extDone(o)) return 'processed';            // already billed outside the roll-up
    if (rollState(o, customers, now)) return 'monthly';
    if (o.rollupId) return 'rolled';
    if (o.status === 'open') return isAged(o, now) ? 'archive' : 'awaiting';
    if (noSo(o)) return 'noso';
    if (o.invoicedAt) return 'processed';
    if (o.wtnSentAt) return 'wtn';
    return 'counted';
  }
  function rollupStage(r) {
    if (!r || r.voidedAt) return 'void';
    if (r.processedAt) return 'processed';
    if (r.sentAt) return 'wtn';
    return 'pack';
  }
  /* The open roll-up for one account: confirmed visits (counted or still counting),
     visits waiting for Confirm, and the ones a Process click would take now. */
  function openRollup(orders, code, customers, now) {
    const mine = (orders || []).filter(o => !extDone(o)).map(o => ({ o, m: rollMatch(o, customers, now) })).filter(x => x.m && x.m.code === code);
    const byDate = (a, b) => String(a.date || '').localeCompare(String(b.date || '')) || a.id - b.id;
    const members = mine.filter(x => x.m.trust === 'trusted').map(x => x.o).sort(byDate);
    const pending = mine.filter(x => x.m.trust === 'confirm').map(x => x.o).sort(byDate);
    /* Monthly accounts bill every crate counted, not whole orders: a confirmed member with
       any crate not yet on a pack is ready, complete or part-counted. */
    const ready = members.filter(o => unbilled(o).length);
    return { code, members, pending, ready,
      empty: members.filter(o => !(o.counts || []).length),                         // nothing counted: not billable
      billedOpen: members.filter(o => (o.counts || []).length && !unbilled(o).length) };   // all billed, still open
  }
  /* ---------- per-crate billing ----------
     Each crate entry (order.counts[i]) records the pack that billed it in packId. Packs
     from 385cc58 billed whole orders (order.rollupId) — their entries count as billed too. */
  function entryPack(o, c) { return (c && c.packId) || (o && o.rollupId) || null; }
  /* Billed outside the monthly roll-up ("Already billed"): the crate entry carries packId 'ext:<n>'.
     It is billed like any packed crate — hasBilled, unbilled() and every guard treat it so — but no
     season pack exists for it. An order whose counted crates are all billed and at least one
     externally is done: it sits in Processed on NetSuite until a new crate is counted on it. */
  function isExt(id) { return typeof id === 'string' && /^ext:/.test(id); }
  function extDone(o) { return !!o && (o.counts || []).length > 0 && !unbilled(o).length && (o.counts || []).some(c => isExt(c.packId)); }
  /* Billed crates (season pack or already billed) on an order that is not invoiced and not finished. */
  function partBilled(o) { return !!o && hasBilled(o) && !o.invoicedAt && !o.rollupId && !(o.status === 'done' && !unbilled(o).length); }
  /* Is this crate entry billed? ONE rule, used by Reports and anything else that asks:
       - its order is invoiced (per-order billing, or a processed pack stamped it), or
       - it was marked Already billed (packId 'ext:<n>'), or
       - it is on a season pack that is processed on NetSuite.
     A crate on a pack that is only generated or sent is NOT billed yet — the same as the Processed
     stage, which takes a pack only once it is processed (WTN sent is still waiting for NetSuite). */
  function crateBilled(o, c, rollups) {
    if (o && o.invoicedAt) return true;
    const p = entryPack(o, c);
    if (isExt(p)) return true;
    if (p == null) return false;
    const r = (rollups || []).find(x => x.id === p);
    return !!(r && !r.voidedAt && r.processedAt);
  }
  function lastExtBill(o) { return ((o && o.extBills) || []).filter(x => !x.undoneAt).slice(-1)[0] || null; }
  function unbilled(o) { return (o.counts || []).filter(c => !entryPack(o, c)); }
  function billedOn(o, packId) { return (o.counts || []).filter(c => entryPack(o, c) === packId); }
  function hasBilled(o) { return (o.counts || []).some(c => entryPack(o, c)); }
  function crateN(c) { return c.crateTo ? (c.crateTo - c.crateFrom + 1) : 1; }
  function entriesCrates(list) { return (list || []).reduce((a, c) => a + crateN(c), 0); }
  function entriesUnits(list) { return (list || []).reduce((a, c) => a + (c.lines || []).reduce((s, l) => s + (Number(l.q) || 0), 0), 0); }
  /* The rows the Defra receipt of waste export should see. Receipt reporting is by when the
     waste came in, never by billing, so Process can never change a filed return:
       one row per order per count day, dated by that day's crate entries (the export dates a
       row by its last entry), under the order's OWN WTN — the season WTN only rides along as
       seasonWtn for reference. Open orders are included as soon as they have a WTN; drop-offs
       and monthly-roll-up orders get theirs on their first counted crate. */
  function countDay(c) { return String((c && c.when) || '').split(',')[0].trim(); }
  /* The per-day split applies ONLY to roll-up orders (members, billed crates, or stamped by a
     pack). Every other collection keeps the 385cc58 row exactly: one row per WTN, dated by its
     last count — so no filed quarter changes. */
  function defraOrders(orders, rollups, customers) {
    const packs = new Map((rollups || []).filter(r => !r.voidedAt && r.wtn).map(r => [r.id, r.wtn]));
    const out = [];
    (orders || []).forEach(o => {
      if (!o.wtn || o.rollVoidAt || !(o.counts || []).length) return;
      if (!(o.rollCode || hasBilled(o) || rollMatch(o, customers))) { out.push(o); return; }   // per-order: untouched
      const days = new Map();
      o.counts.forEach(c => { const d = countDay(c) || 'undated'; (days.get(d) || days.set(d, []).get(d)).push(c); });
      if (days.size === 1) { const only = [...days.values()][0]; out.push(Object.assign({}, o, { seasonWtn: packs.get(entryPack(o, only[0])) || null })); return; }
      days.forEach((counts, d) => out.push(Object.assign({}, o, { counts, crates: entriesCrates(counts), defraDay: d,
        seasonWtn: [...new Set(counts.map(c => packs.get(entryPack(o, c))).filter(Boolean))].join(', ') || null })));
    });
    return out;
  }
  function countedCrates(o) { return (o.counts || []).reduce((a, c) => a + (c.crateTo ? (c.crateTo - c.crateFrom + 1) : 1), 0); }
  function orderUnits(o) { return (o.counts || []).reduce((a, c) => a + (c.lines || []).reduce((s, l) => s + (Number(l.q) || 0), 0), 0); }
  /* What a billing switch would move, by the stage each order is in now. */
  function movesOnToggle(orders, customers, code, to, now) {
    const after = (customers || []).map(c => c.code === code ? Object.assign({}, c, { billing: to }) : c);
    const by = {}; let total = 0;
    (orders || []).forEach(o => {
      const was = stageOf(o, now, customers), will = stageOf(o, now, after);
      if (was === will || (was !== 'monthly' && will !== 'monthly')) return;
      const k = to === 'monthly' ? was : will; by[k] = (by[k] || 0) + 1; total++;
    });
    return { total, by };
  }
  /* ---------- aliases (admin key) ----------
     An alias only widens 'needs Confirm' matching. Refused when it would also match another
     account (bills the wrong customer) or is too short to mean anything. */
  function aliasProblem(customers, code, alias) {
    const a = norm(alias), ca = companyNorm(alias), c = findCustomer(customers, code);
    if (!c) return 'Customer not found';
    if (a.length < 3 || !ca) return 'Type at least 3 letters of the name';
    const hits = x => norm(x.code) === a || norm(x.name) === a || companyNorm(x.name) === ca
      || (x.aliases || []).some(y => norm(y) === a || companyNorm(y) === ca);
    if (hits(c)) return `${c.name} already matches “${String(alias).trim()}”`;
    const other = (customers || []).find(x => x !== c && hits(x));
    return other ? `“${String(alias).trim()}” already matches ${other.name}${other.code ? ' (' + other.code + ')' : ''}` : null;
  }
  /* ---------- adding a customer (admin key) ----------
     A new account starts per order, so adding one moves nothing; switching it to monthly does.
     A code is required: roll-up matching skips accounts without one. Refused when the code is
     taken, or the name / an alias would also match an account already on the list. */
  function cleanCode(code) { return String(code || '').trim().toUpperCase(); }
  function customerProblem(customers, code, name, aliases) {
    const k = cleanCode(code), n = String(name || '').trim();
    if (!k) return 'Enter the NetSuite account code';
    if (!/^[A-Z0-9][A-Z0-9-]{1,19}$/.test(k)) return 'Account code: letters, numbers and dashes only (e.g. FP704)';
    if (findCustomer(customers, k)) return `${k} is already on the list`;
    if (norm(n).length < 3 || !companyNorm(n)) return 'Enter the customer name (at least 3 letters)';
    if (n.length > 120) return 'Customer name is too long (120 characters at most)';
    if ((aliases || []).filter(a => String(a || '').trim()).length > 10) return 'Ten other names at most';
    /* The code matches orders too (rollMatch trusts a NetSuite order whose name equals a code), so it
       must not be another account's name or alias either. */
    const nk = norm(k), owner = (customers || []).find(c => norm(c.name) === nk || companyNorm(c.name) === nk
      || (c.aliases || []).some(y => norm(y) === nk || companyNorm(y) === nk));
    if (owner) return `Code ${k} is a name of ${owner.name}${owner.code ? ' (' + owner.code + ')' : ''} — use the NetSuite account code`;
    const names = [n].concat((aliases || []).map(a => String(a || '').trim()).filter(Boolean));
    const seen = new Set();
    for (const a of names) {
      const x = norm(a), cx = companyNorm(a);
      if (x.length < 3 || !cx) return `“${a}” is too short — type at least 3 letters`;
      if (seen.has(cx)) return `“${a}” is the same as the name or another alias`;
      seen.add(cx);
      const other = (customers || []).find(c => norm(c.code) === x || norm(c.name) === x || companyNorm(c.name) === cx
        || (c.aliases || []).some(y => norm(y) === x || companyNorm(y) === cx));
      if (other) return `“${a}” already matches ${other.name}${other.code ? ' (' + other.code + ')' : ''}`;
    }
    return null;
  }
  /* Company names on orders that no account on the list matches yet — the picker for Add customer.
     Grouped the way roll-up matching groups them (case, punctuation, Ltd/Limited ignored). */
  function unlistedNames(orders, customers) {
    const taken = new Set();
    (customers || []).forEach(c => [c.name].concat(c.aliases || []).forEach(x => { const k = companyNorm(x); if (k) taken.add(k); }));
    const by = new Map();
    (orders || []).forEach(o => {
      const raw = String(o.cust || '').trim(), k = companyNorm(raw);
      if (!k || k === 'unknown' || taken.has(k)) return;
      const g = by.get(k) || { name: raw, orders: 0, open: 0, last: '', names: {} };
      g.orders++; if (!o.rollVoidAt && !o.nosoClear && !o.invoicedAt && !o.wtnSentAt && !o.rollupId) g.open++;
      if (String(o.date || '') > g.last) g.last = String(o.date || '');
      g.names[raw] = (g.names[raw] || 0) + 1;
      by.set(k, g);
    });
    return [...by.values()].map(g => ({ name: Object.entries(g.names).sort((a, b) => b[1] - a[1])[0][0], orders: g.orders, open: g.open, last: g.last }))
      .sort((a, b) => b.orders - a.orders || a.name.localeCompare(b.name));
  }
  /* A customer added on the Customers tab can be taken off again only while nothing depends on it. */
  function customerRemovable(c, orders, rollups) {
    if (!c || !c.addedAt) return 'Only customers added on this screen can be removed';
    if (c.billing === 'monthly' || (c.history || []).length) return 'It has been on monthly rolling, so it stays on the list for the record';
    if ((rollups || []).some(r => r.code === c.code)) return 'It has a season WTN, so it stays on the list';
    if ((orders || []).some(o => o.custCode === c.code || o.rollCode === c.code || o.rollConfirmCode === c.code || o.rollRejectCode === c.code)) return 'Orders are linked to it, so it stays on the list';
    return null;
  }
  /* What changing one account's aliases would move on or off its roll-up, by stage. */
  function aliasMoves(orders, customers, code, aliases, now) {
    const after = (customers || []).map(c => c.code === code ? Object.assign({}, c, { aliases }) : c);
    const res = { into: 0, out: 0, by: {} };
    (orders || []).forEach(o => {
      const was = stageOf(o, now, customers), will = stageOf(o, now, after);
      if (was === will || (was !== 'monthly' && will !== 'monthly')) return;
      const k = will === 'monthly' ? was : will; res.by[k] = (res.by[k] || 0) + 1;
      if (will === 'monthly') res.into++; else res.out++;
    });
    return res;
  }
  /* Orders of an account kept off its roll-up only because a per-order WTN is marked sent
     (e.g. marked before the name matched the account). Not invoiced, nothing billed. */
  function ukIso(s) { const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(String(s || '').trim()); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : ''; }
  function quarterOf(isoDay) { return isoDay ? isoDay.slice(0, 4) + 'Q' + (Math.floor((Number(isoDay.slice(5, 7)) - 1) / 3) + 1) : ''; }
  /* The day an account last switched to monthly (ISO), or '' — a WTN marked sent before it was
     most likely really sent; one marked after it most likely went per order by mistake. */
  function monthlySince(c) { const h = ((c && c.history) || []).find(x => x.to === 'monthly'); return h ? ukIso(h.when) : ''; }
  function sentOffRoll(orders, customers, code, now) {
    return (orders || []).filter(o => o && o.wtnSentAt && o.status === 'done' && !o.invoicedAt && !o.rollupId && !o.rollVoidAt && !o.nosoClear && !hasBilled(o)
      && (rollMatch(Object.assign({}, o, { wtnSentAt: null }), customers, now) || {}).code === code);
  }

  /* ---------- admin key ---------- */
  function adminCheck(adminKey, supplied, safeEqual) {
    if (!adminKey) return { ok: false, status: 403, error: 'Set ADMIN_KEY on Render to enable changes' };
    const s = String(supplied || '');
    const same = safeEqual ? safeEqual(adminKey, s) : adminKey === s;
    return same ? { ok: true } : { ok: false, status: 403, error: 'Admin key not accepted' };
  }

  return { AGED_DAYS, STAGES, isCleared, canTakeOff, CLEAR_REASONS, isPlaceholder, noSo, ageDays, isAged, norm, findCustomer, matchTyped, suggest,
    classifyDropoff, seedCustomers, addAliases, companyNorm, rollMatch, rollState, stageOf, rollupStage, openRollup,
    movesOnToggle, aliasProblem, aliasMoves, cleanCode, customerProblem, unlistedNames, customerRemovable, sentOffRoll, ukIso, quarterOf, monthlySince, countedCrates, orderUnits, entryPack, unbilled, billedOn, hasBilled, isExt, extDone, lastExtBill, partBilled, crateBilled, entriesCrates, entriesUnits, defraOrders, adminCheck, rmaRef };
});
