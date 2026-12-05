/* Trip expense tracker: the save actions.
   A line-for-line port of the Python version. Every action checks its input with the same rules and messages,
   writes rows into the trip, and adds a line to the change history. Entries are never deleted: a wrong entry is reversed.
   The page calls write(), which works on a copy of the trip and keeps it only when every check passes. */
(function (root) {
  'use strict';
  const E = (typeof module !== 'undefined' && module.exports) ? require('./engine.js') : root.TripEngine;
  const { HOME, ledger, guard, fmt, parseMinor, buildShares, kittyShares, InputError } = E;
  const fail = m => { throw new InputError(m); };

  const KNOWN = { MYR: 2, JPY: 0, KRW: 0, SGD: 2, THB: 2, IDR: 2, VND: 0, PHP: 2, CNY: 2, HKD: 2, TWD: 2, MOP: 2,
    USD: 2, EUR: 2, GBP: 2, CHF: 2, AUD: 2, NZD: 2, CAD: 2, INR: 2, AED: 2, SAR: 2, TRY: 2, KWD: 3, BHD: 3, OMR: 3, JOD: 3 };
  const TRIP_KINDS = ['Overseas', 'Local', 'Business'];
  const ACCOUNT_TYPES = ['Credit card', 'Debit card', 'Bank', 'eWallet'];
  const TABLES = ['currencies', 'travellers', 'categories', 'accounts', 'cash_in', 'expenses', 'expense_shares', 'settlements',
    'confirmations', 'reversals', 'kitties', 'kitty_members', 'kitty_moves', 'audit_log', 'claim_payments', 'claim_items'];
  const NEWER_TABLES = ['claim_payments', 'claim_items']; // trips saved before claims do not have these
  const FORMAT = 'trip-tracker', VERSION = 1;
  /* Travel cost is what the trip itself cost; shopping is what was bought to keep. Both make up the full trip cost. */
  const GROUPS = { travel: 'Travel cost', shopping: 'Shopping' };
  const DEFAULT_CATEGORIES = [
    ['Restaurant and cafe', 'travel', 'Sit-down meals, cafes, food courts and street food'],
    ['Drinks and snacks', 'travel', 'Drinks, desserts and convenience store snacks'],
    ['Activities and tickets', 'travel', 'Tickets, tours, attractions, shows and experiences'],
    ['Trains and buses', 'travel', 'Trains, subways, buses, trams, ferries and transit passes'],
    ['Taxi and ride hailing', 'travel', 'Taxis, Grab, Uber and airport transfers'],
    ['Souvenirs and other shopping', 'travel', 'Gifts, local specialties, keepsakes and other purchases'],
    ['Flights', 'travel', 'Air tickets, seat selection, checked baggage and other airline fees'],
    ['Accommodations', 'travel', 'Hotels, homestays, deposits and city or tourist tax'],
    ['Fees (visa, travel insurance etc)', 'travel', 'Visa, travel insurance, SIM and data, bank and ATM fees'],
    ['Car hire, parking and tolls', 'travel', 'Car rental, fuel or charging, parking and tolls'],
    ['Apparel', 'shopping', 'Shirts, pants, dresses, outerwear and innerwear'],
    ['Shoes and accessories', 'shopping', 'Shoes, bags, belts, hats, jewellery and watches'],
  ];
  const isStr = v => typeof v === 'string';
  /* Claims: a business claim is paid back by an employer, a tax refund is the tax given back on shopping. */
  const CLAIMS = { business: 'Business claim', tax_refund: 'Tax refund' };

  /* ---------- Clock. The tests can set a fixed date. ---------- */
  const clock = { today: null };
  const pad = n => String(n).padStart(2, '0');
  function todayStr() {
    if (clock.today) return clock.today;
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  function addDays(s, n) {
    const [y, m, d] = s.split('-').map(Number), t = new Date(Date.UTC(y, m - 1, d + n));
    return `${String(t.getUTCFullYear()).padStart(4, '0')}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
  }
  function now() {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  const maxDate = () => addDays(todayStr(), 1);

  /* ---------- Text rules (the same as the main tracker) ---------- */
  const SPACES = new Set([...'\t\n\x0b\x0c\r\x1c\x1d\x1e\x1f \x85\xa0                　']);
  const FIRST_OK = /^[A-Za-z0-9㐀-䶿一-鿿]/;
  const TEXT_OK = /^[A-Za-z0-9㐀-䶿一-鿿\x20-\x7e、-〃〈-】〔-〟·‘’“”–—…]*$/;
  const CONTROL = /^[\p{Cc}\p{Cf}]$/u, ODD = /^[\p{Cn}\p{Co}\p{Cs}]$/u;

  /* Full width letters become normal ones, every kind of space becomes one space, invisible and control characters
     are removed, runs of spaces become one space, and both ends are trimmed. */
  function cleanText(x) {
    if (x != null && (typeof x === 'boolean' || (typeof x !== 'string' && typeof x !== 'number'))) fail('The text is not in the right format.');
    let s = (x == null ? '' : String(x)).normalize('NFKC');
    s = [...s].map(ch => SPACES.has(ch) ? ' ' : ch).filter(ch => !CONTROL.test(ch)).join('');
    return s.replace(/ {2,}/g, ' ').replace(/^ +| +$/g, '');
  }
  function vText(x, label, maxlen, required = false) {
    const s = cleanText(x);
    if (!s) { if (required) fail(`${label} is required.`); return ''; }
    if ([...s].length > maxlen) fail(`${label} can have at most ${maxlen} characters.`);
    if (!TEXT_OK.test(s) || [...s].some(ch => ODD.test(ch)))
      fail(`${label} can use English letters, Chinese characters, digits, spaces and the symbols on a standard keyboard only.`);
    if (!FIRST_OK.test(s)) fail(`${label} must start with an English letter, a Chinese character or a digit.`);
    return s;
  }
  const vReason = x => vText(x, 'A reason', 200, true);
  function vDate(x, label = 'The date') {
    if (typeof x !== 'string' || !x.trim()) fail(`${label} is required.`);
    x = x.trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(x);
    let ok = false;
    if (m) {
      const y = +m[1], mo = +m[2], d = +m[3], t = new Date(Date.UTC(2000, mo - 1, d));
      const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
      const dim = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
      ok = y >= 1 && mo >= 1 && mo <= 12 && d >= 1 && d <= dim[mo - 1] && !isNaN(t);
    }
    if (!ok) fail(`${label} must be a valid date.`);
    return x;
  }
  /* Any date from 2000 up to one day ahead of today, because a place abroad can already be on tomorrow's date. */
  function checkDate(x, label = 'The date') {
    const s = vDate(x, label);
    if (s < '2000-01-01') fail(`${label} must be in the year 2000 or later.`);
    if (s > maxDate()) fail(`${label} can be at most one day ahead of today.`);
    return s;
  }
  const vMinor = (x, dec, label = 'The amount', allowZero = false) => parseMinor(x, dec, label, allowZero);
  const vRm = (x, label = 'The RM amount', allowZero = false) => parseMinor(x, 2, label, allowZero);
  function vId(x, label) {
    const s = String(x).trim();
    if (!/^[+-]?\d+$/.test(s) || BigInt(s) <= 0n || BigInt(s) >= 2n ** 63n) fail(`Pick ${label}.`);
    return Number(s);
  }
  const rmf = sen => sen == null ? 'RM ?' : fmt(sen, 'RM', 2);
  /* An id typed or sent by the page, compared the way the database compares a number with text. */
  const idOf = v => typeof v === 'number' ? v : typeof v === 'boolean' ? (v ? 1 : 0) : (typeof v === 'string' && /^\s*[+-]?\d+\s*$/.test(v) ? Number(v) : NaN);
  const truthy = v => !(v == null || v === false || v === 0 || v === '' || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length));

  /* ---------- Small lookups ---------- */
  const decs = db => Object.fromEntries(db.currencies.map(c => [c.code, c.decimals]));
  const meId = db => db.travellers.find(t => t.is_me).id;
  const byId = (rows, v) => rows.find(r => r.id === idOf(v));
  const nextId = rows => rows.reduce((m, r) => Math.max(m, r.id), 0) + 1;
  const nextSeq = db => ++db.seq;
  const isReversed = (db, kind, i) => db.reversals.some(r => r.kind === kind && r.row_id === i);
  const nameTaken = (rows, name, selfId) => rows.some(r => r.id !== selfId && r.name.toLowerCase() === name.toLowerCase());
  function log(db, action, detail) { db.audit_log.push({ id: nextId(db.audit_log), at: now(), action, detail }); }
  function getCurrency(db, code, foreign = false) {
    code = String(truthy(code) ? code : '').trim().toUpperCase();
    const r = db.currencies.find(c => c.code === code);
    if (!r) fail('Pick a currency. Add it under Settings first if it is not listed.');
    if (foreign && code === HOME) fail('Pick a foreign currency. RM is not held as cash notes here.');
    return [r.code, r.decimals];
  }

  /* ---------- A new trip ---------- */
  function slug(name) {
    const s = name.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    return s || 'trip';
  }
  /* A random id for each trip, so the lines of two trips can never share an id in the main tracker. */
  function randomId() {
    const b = new Uint8Array(12);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(b); else for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
    return [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  }
  /* Name, type, dates and budget of a trip, checked the same way when it is created and when it is changed. */
  function tripFields(d) {
    const name = vText(d.name, 'The trip name', 40, true);
    const kind = d.kind;
    if (!isStr(kind) || !TRIP_KINDS.includes(kind)) fail('Choose the trip type.');
    const start = truthy(d.start_date) ? vDate(d.start_date, 'The start date') : null;
    const end = truthy(d.end_date) ? vDate(d.end_date, 'The end date') : null;
    if (start && end && end < start) fail('The end date cannot be before the start date.');
    const budget = String(truthy(d.budget) ? d.budget : '').trim() ? vRm(d.budget, 'The budget', true) : null;
    return [name, kind, start, end, budget];
  }
  function newTrip(d) {
    const [name, kind, start, end, budget] = tripFields(d);
    const me = vText(truthy(d.me) ? d.me : 'Me', 'Your name', 40, true);
    const db = { format: FORMAT, version: VERSION, seq: 0,
      trip: { id: 1, name, kind, start_date: start, end_date: end, budget_sen: budget, settle_currency: null, status: 'open', created_at: now(), uid: randomId() } };
    TABLES.forEach(t => { db[t] = []; });
    db.currencies.push({ code: HOME, decimals: 2, added_at: now() });
    db.travellers.push({ id: 1, name: me, is_me: 1 });
    log(db, 'trip', `The trip ${name} was created (${kind}).`);
    if (d.default_categories === true) {
      DEFAULT_CATEGORIES.forEach(([n, grp, hint], i) => db.categories.push({ id: i + 1, name: n, grp, hint, pos: null }));
      log(db, 'settings', 'Added the ready-made categories: ' + DEFAULT_CATEGORIES.map(x => x[0]).join(', ') + '.');
    }
    return db;
  }

  /* ---------- Settings ---------- */
  function tripSettings(db, d) {
    const t = db.trip, changes = [];
    const [name, kind, start, end, budget] = tripFields(d);
    const settle = String(truthy(d.settle_currency) ? d.settle_currency : '').toUpperCase() || null;
    if (settle) getCurrency(db, settle, true);
    if (settle !== t.settle_currency && db.settlements.some(s => !isReversed(db, 'settlement', s.id)))
      fail('The settlement currency cannot change after settlements are recorded. Reverse them first.');
    for (const [label, old, nw] of [['Name', t.name, name], ['Type', t.kind, kind], ['Start date', t.start_date, start], ['End date', t.end_date, end],
      ['Budget', t.budget_sen != null ? rmf(t.budget_sen) : 'none', budget != null ? rmf(budget) : 'none'],
      ['Settlement currency', t.settle_currency || 'none', settle || 'none']]) {
      if ((old || null) !== (nw || null)) changes.push(`${label} changed from ${old || 'none'} to ${nw || 'none'}.`);
    }
    Object.assign(t, { name, kind, start_date: start, end_date: end, budget_sen: budget, settle_currency: settle });
    changes.forEach(x => log(db, 'settings', x));
  }
  function currencyAdd(db, d) {
    const code = String(truthy(d.code) ? d.code : '').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) fail('A currency code has three letters, for example JPY.');
    if (db.currencies.some(c => c.code === code)) fail(`${code} is already in this trip.`);
    let dec = KNOWN[code];
    if (dec == null) {
      const s = String(d.decimals === undefined ? '' : d.decimals === null ? 'None' : d.decimals).trim();
      dec = ['0', '1', '2', '3'].includes(s) ? Number(s) : null;
      if (dec == null) fail(`Enter how many decimal places ${code} has, from 0 to 3.`);
    }
    db.currencies.push({ code, decimals: dec, added_at: now() });
    log(db, 'settings', `Currency ${code} was added with ${dec} decimal places.`);
    if (!db.trip.settle_currency) { db.trip.settle_currency = code; log(db, 'settings', `Settlement currency set to ${code}.`); }
  }
  function currencyDelete(db, d) {
    const code = String(truthy(d.code) ? d.code : '').toUpperCase();
    if (code === HOME) fail('RM cannot be removed.');
    const n = db.cash_in.filter(r => r.currency === code || r.from_currency === code).length + db.expenses.filter(r => r.currency === code).length
      + db.kitties.filter(r => r.currency === code).length;
    if (n) fail(`${code} is used by ${n} entries, so it cannot be removed.`);
    if (db.trip.settle_currency === code) fail(`${code} is the settlement currency. Choose another one first.`);
    db.currencies = db.currencies.filter(c => c.code !== code);
    log(db, 'settings', `Currency ${code} was removed.`);
  }
  const ITEM_TABLES = { category: 'categories', account: 'accounts', traveller: 'travellers' };
  const ITEM_WORDS = { category: 'category', account: 'payment method', traveller: 'traveller' };
  /* Categories in the order they are shown: their place, or the order they were added in. */
  const catOrder = rows => [...rows].sort((a, b) => ((a.pos ?? a.id) - (b.pos ?? b.id)) || (a.id - b.id));
  /* Swaps a category with its neighbour in the same group, then numbers every category in order. */
  function moveCategory(db, me, direction) {
    if (direction !== 'up' && direction !== 'down') fail('Choose up or down.');
    const rows = catOrder(db.categories), sib = rows.filter(r => r.grp === me.grp);
    const j = sib.findIndex(r => r.id === me.id) + (direction === 'up' ? -1 : 1);
    if (j < 0 || j >= sib.length) return;
    const a = rows.findIndex(r => r.id === me.id), b = rows.indexOf(sib[j]);
    [rows[a], rows[b]] = [rows[b], rows[a]];
    rows.forEach((r, n) => { r.pos = n + 1; });
    log(db, 'settings', `Moved category ${me.name} ${direction}, ${direction === 'up' ? 'before' : 'after'} ${sib[j].name}.`);
  }
  function manage(db, d) {
    const k = d.kind, op = d.op;
    if (!isStr(k) || !(k in ITEM_TABLES) || !['add', 'rename', 'delete', 'group', 'hint', 'move'].includes(op)
      || (['group', 'hint', 'move'].includes(op) && k !== 'category')) fail('Unknown operation.');
    const t = ITEM_TABLES[k], w = ITEM_WORDS[k], rows = db[t];
    const grp = truthy(d.group) ? d.group : 'travel';
    if (k === 'category' && (op === 'add' || op === 'group') && (!isStr(grp) || !(grp in GROUPS))) fail('Choose Travel cost or Shopping.');
    const name = vText(d.name, 'The name', 40, op === 'add' || op === 'rename');
    let old = null;
    if (op !== 'add') {
      const i = vId(d.id, 'an item');
      old = rows.find(r => r.id === i);
      if (!old) fail('That item no longer exists.');
    }
    if ((op === 'add' || op === 'rename') && nameTaken(rows, name, old ? old.id : null)) fail('That name already exists. Capital and small letters count as the same.');
    if (op === 'add') {
      if (k === 'account') {
        if (!ACCOUNT_TYPES.includes(d.type)) fail('The type must be one of: ' + ACCOUNT_TYPES.join(', ') + '.');
        rows.push({ id: nextId(rows), type: d.type, name });
      } else if (k === 'traveller') rows.push({ id: nextId(rows), name, is_me: 0 });
      else rows.push({ id: nextId(rows), name, grp, hint: '', pos: rows.reduce((m, r) => Math.max(m, r.pos ?? r.id), 0) + 1 });
      log(db, 'settings', `Added ${w} ${name}` + (k === 'category' ? ` under ${GROUPS[grp]}.` : '.'));
    } else if (op === 'move') {
      moveCategory(db, old, d.dir);
    } else if (op === 'hint') {
      const hint = vText(d.hint, 'The hint', 80);
      if (hint !== old.hint) { old.hint = hint; log(db, 'settings', `Hint for category ${old.name}: ` + (hint ? hint : 'removed') + '.'); }
    } else if (op === 'group') {
      if (old.grp !== grp) { log(db, 'settings', `Moved category ${old.name} from ${GROUPS[old.grp] || old.grp} to ${GROUPS[grp]}.`); old.grp = grp; }
    } else if (op === 'rename') {
      log(db, 'settings', `Renamed ${w} ${old.name} to ${name}.`);
      old.name = name;
    } else {
      const i = old.id;
      if (k === 'traveller' && old.is_me) fail('You cannot delete yourself. You can rename yourself instead.');
      const n = k === 'category' ? db.expenses.filter(e => e.category_id === i).length
        : k === 'account' ? db.expenses.filter(e => e.account_id === i).length + db.cash_in.filter(e => e.account_id === i).length + db.settlements.filter(e => e.account_id === i).length
        : db.expense_shares.filter(e => e.traveller_id === i).length + db.expenses.filter(e => e.payer_id === i).length
          + db.settlements.filter(e => e.traveller_id === i).length + db.kitty_members.filter(e => e.traveller_id === i).length;
      if (n) fail(`${old.name} is used by ${n} ${n === 1 ? 'entry' : 'entries'}, so it cannot be deleted. You can rename it instead.`);
      db[t] = rows.filter(r => r.id !== i);
      log(db, 'settings', `Deleted ${w} ${old.name}.`);
    }
  }

  /* ---------- Entries ---------- */
  /* Already in the main tracker: a card or bank charge, or a cash purchase, that the main tracker recorded before the trip,
     such as a flight paid months earlier. It still counts in every trip total, but the file for the main tracker leaves it out.
     Unless the page says otherwise, anything dated before the trip starts is taken as already there. */
  const inMainDefault = (db, date) => (db.trip.start_date && date < db.trip.start_date ? 1 : 0);
  const inMainOf = (db, d, date) => (d.in_main === undefined || d.in_main === null ? inMainDefault(db, date) : (truthy(d.in_main) ? 1 : 0));
  function kittyMemberIds(db, kid) { return db.kitty_members.filter(m => m.kitty_id === kid).map(m => m.traveller_id).sort((a, b) => a - b); }
  function insertExpense(db, d, replaces = null) {
    const date = checkDate(d.date);
    const [cur, dec] = getCurrency(db, d.currency);
    const amt = vMinor(d.amount, dec);
    const cat = byId(db.categories, d.category_id);
    if (!cat) fail('Pick a category.');
    const me = meId(db);
    const pay = d.pay;
    let acct = null, payer = me, k = null;
    if (pay === 'account') {
      const a = byId(db.accounts, d.account_id);
      if (!a) fail('Pick the card or account that paid.');
      acct = a.id;
    } else if (pay === 'other') {
      const r = db.travellers.find(t => t.id === idOf(d.payer_id) && !t.is_me);
      if (!r) fail('Pick the traveller who paid.');
      payer = r.id;
    } else if (pay === 'kitty') {
      k = byId(db.kitties, d.kitty_id);
      if (!k) fail('Pick the kitty that paid.');
      if (k.currency !== cur) fail(`The ${k.name} kitty holds ${k.currency} only. Record the spend in ${k.currency}.`);
    } else if (pay !== 'cash') fail('Choose how it was paid.');
    const vendor = vText(d.vendor, 'The vendor', 60), country = vText(d.country, 'The country', 40), city = vText(d.city, 'The city', 40), note = vText(d.note, 'The note', 200);
    const sh = pay === 'kitty' ? kittyShares(k, kittyMemberIds(db, k.id), d.members, amt)
      : buildShares(truthy(d.split) ? d.split : null, amt, payer, me, dec, new Set(db.travellers.map(t => t.id)));
    if (payer !== me && !sh.some(([t]) => t === me)) fail('You did not pay this and you have no share in it, so there is nothing to record.');
    const old = replaces ? db.expenses.find(e => e.id === replaces) : null;
    const claim = old && (d.claim === undefined || d.claim === null) ? old.claim : vClaim(d.claim); // a correction keeps the claim unless the page changes it
    const sent = old && claim === old.claim ? old.claim_sent : null;
    if (replaces && paidIds(db).has(replaces) && claim !== old.claim) fail('This expense has a claim payment. Reverse the payment under Claims first.');
    const i = nextId(db.expenses);
    db.expenses.push({ id: i, seq: nextSeq(db), date, category_id: cat.id, currency: cur, amount: amt, pay, account_id: acct, payer_id: payer, vendor, country, city, note,
      replaces_id: replaces, created_at: now(), kitty_id: pay === 'kitty' ? k.id : null, in_main: pay === 'account' ? inMainOf(db, d, date) : 0,
      claim, claim_sent: sent });
    sh.forEach(([t, s]) => db.expense_shares.push({ expense_id: i, traveller_id: t, share: s }));
    if (replaces) db.claim_items.forEach(r => { if (r.expense_id === replaces && !isReversed(db, 'claim_payment', r.payment_id)) r.expense_id = i; }); // a paid claim follows the correction
    return i;
  }
  function addExpense(db, d) { const i = insertExpense(db, d); log(db, 'add', `Expense #${i} added.`); }
  function correctExpense(db, d) {
    const reason = vReason(d.reason);
    const old = vId(d.id, 'an entry');
    if (!db.expenses.some(e => e.id === old) || isReversed(db, 'expense', old)) fail('That entry cannot be corrected.');
    db.reversals.push({ kind: 'expense', row_id: old, reason, at: now() });
    const n = insertExpense(db, d, old);
    log(db, 'correct', `Expense #${old} was replaced by expense #${n}. Reason: ${reason}`);
  }
  /* ---------- Claims ----------
     A claim is to claim, then submitted (with the date), then paid when the money comes in. The money received lowers the trip
     cost. One payment can cover several expenses of the same kind, and it can be recorded after the trip is closed. */
  function vClaim(x) {
    if (!truthy(x)) return null;
    if (!isStr(x) || !(x in CLAIMS)) fail('Choose Business claim or Tax refund.');
    return x;
  }
  const paidIds = db => new Set(db.claim_items.filter(r => !isReversed(db, 'claim_payment', r.payment_id)).map(r => r.expense_id));
  function claimRows(db, d, maxN = 500) {
    const ids = d.ids;
    if (!Array.isArray(ids) || !ids.length) fail('Pick at least one expense.');
    if (ids.length > maxN) fail(`Pick at most ${maxN} expenses at a time.`);
    const out = [];
    for (const x of ids) {
      const i = vId(x, 'an expense');
      const r = db.expenses.find(e => e.id === i);
      if (!r || isReversed(db, 'expense', i)) fail(`Expense #${i} is no longer in the trip.`);
      if (!out.some(o => o.id === i)) out.push(r);
    }
    return out;
  }
  const refs = rows => rows.map(r => `#${r.id}`).join(', ');
  function claimSet(db, d) {
    const kind = vClaim(d.claim);
    const rows = claimRows(db, d), paid = paidIds(db);
    for (const r of rows) if (paid.has(r.id) && r.claim !== kind) fail(`Expense #${r.id} has a claim payment. Reverse the payment first.`);
    const change = rows.filter(r => r.claim !== kind);
    if (!change.length) return;
    change.forEach(r => { r.claim = kind; r.claim_sent = null; });
    log(db, 'claim', `${change.length === 1 ? 'Expense' : 'Expenses'} ${refs(change)} ` + (kind ? `marked as ${CLAIMS[kind]}.` : 'no longer a claim.'));
  }
  function claimSubmit(db, d) {
    const date = truthy(d.date) ? checkDate(d.date) : null;
    const rows = claimRows(db, d), paid = paidIds(db);
    for (const r of rows) {
      if (!r.claim) fail(`Expense #${r.id} is not marked as a claim.`);
      if (paid.has(r.id)) fail(`Expense #${r.id} is already paid.`);
    }
    const change = rows.filter(r => r.claim_sent !== date);
    if (!change.length) return;
    change.forEach(r => { r.claim_sent = date; });
    log(db, 'claim', (date ? `Claim submitted on ${date}: ` : 'Submitted date removed: ') + (change.length === 1 ? 'expense ' : 'expenses ') + refs(change) + '.');
  }
  function claimPaid(db, d) {
    const date = checkDate(d.date);
    const rm = vRm(d.rm, 'The RM received');
    let acct = null;
    if (truthy(d.account_id)) { const a = byId(db.accounts, d.account_id); if (!a) fail('That account does not exist.'); acct = a.id; }
    const note = vText(d.note, 'The note', 200);
    const rows = claimRows(db, d), paid = paidIds(db);
    for (const r of rows) {
      if (!r.claim) fail(`Expense #${r.id} is not marked as a claim.`);
      if (paid.has(r.id)) fail(`Expense #${r.id} is already paid.`);
    }
    const kinds = new Set(rows.map(r => r.claim));
    if (kinds.size > 1) fail('Record business claims and tax refunds as separate payments.');
    const kind = [...kinds][0], i = nextId(db.claim_payments);
    db.claim_payments.push({ id: i, seq: nextSeq(db), date, kind, rm_sen: rm, account_id: acct, note, created_at: now() });
    rows.forEach(r => db.claim_items.push({ payment_id: i, expense_id: r.id }));
    log(db, 'claim', `Claim payment #${i}: received ${rmf(rm)} for ${CLAIMS[kind].toLowerCase()} ` + (rows.length === 1 ? 'expense ' : 'expenses ') + refs(rows) + '.');
  }
  const REV_TABLES = { expense: 'expenses', cash_in: 'cash_in', settlement: 'settlements', kitty_move: 'kitty_moves', claim_payment: 'claim_payments' };
  const REV_WORDS = { expense: 'Expense', cash_in: 'Cash entry', settlement: 'Settlement', kitty_move: 'Kitty entry', claim_payment: 'Claim payment' };
  function reverse(db, d) {
    const k = d.kind;
    if (!isStr(k) || !(k in REV_TABLES)) fail('Unknown entry type.');
    const reason = vReason(d.reason);
    const i = vId(d.id, 'an entry');
    if (!db[REV_TABLES[k]].some(r => r.id === i) || isReversed(db, k, i)) fail('That entry cannot be reversed.');
    if (k === 'expense' && paidIds(db).has(i)) fail('This expense has a claim payment. Reverse the payment under Claims first.');
    db.reversals.push({ kind: k, row_id: i, reason, at: now() });
    log(db, 'reverse', `${REV_WORDS[k]} #${i} was reversed. Reason: ${reason}`);
  }
  /* Foreign cash coming in: bought at a counter (RM known), from an ATM (RM can come later) or left over from an earlier trip (RM 0). */
  function cashAdd(db, d) {
    const kind = d.kind;
    if (!['counter', 'atm', 'leftover'].includes(kind)) fail('Choose how the cash came in.');
    const date = checkDate(d.date);
    const [cur, dec] = getCurrency(db, d.currency, true);
    const amt = vMinor(d.amount, dec, `The ${cur} amount`);
    let rm = null, acct = null;
    if (kind === 'counter') rm = vRm(d.rm, 'The RM paid');
    else if (kind === 'atm' && String(truthy(d.rm) ? d.rm : '').trim()) rm = vRm(d.rm, 'The RM charged');
    else if (kind === 'leftover') rm = 0;
    if (kind !== 'leftover' && truthy(d.account_id)) {
      const r = byId(db.accounts, d.account_id);
      if (!r) fail('That account does not exist.');
      acct = r.id;
    }
    const note = vText(d.note, 'The note', 200);
    const i = nextId(db.cash_in);
    db.cash_in.push({ id: i, seq: nextSeq(db), date, currency: cur, amount: amt, kind, account_id: acct, rm_sen: rm, from_currency: null, from_amount: null, note, created_at: now(),
      in_main: kind === 'leftover' ? 0 : inMainOf(db, d, date) });
    const how = kind === 'counter' ? 'bought at a counter for ' + rmf(rm) : kind === 'atm' ? 'from an ATM' + (rm != null ? ', RM ' + rmf(rm).slice(3) : ', RM pending') : 'left over from an earlier trip, at RM 0';
    log(db, 'cash', `Cash entry #${i}: ${fmt(amt, cur, dec)} ${how}.`);
  }
  function swapAdd(db, d) {
    const date = checkDate(d.date);
    const [fc, fd] = getCurrency(db, d.from_currency, true);
    const [tc, td] = getCurrency(db, d.to_currency, true);
    if (fc === tc) fail('Pick two different currencies.');
    const fa = vMinor(d.from_amount, fd, `The ${fc} amount`), ta = vMinor(d.to_amount, td, `The ${tc} amount`);
    const note = vText(d.note, 'The note', 200);
    const i = nextId(db.cash_in);
    db.cash_in.push({ id: i, seq: nextSeq(db), date, currency: tc, amount: ta, kind: 'swap', account_id: null, rm_sen: null, from_currency: fc, from_amount: fa, note, created_at: now(), in_main: 0 });
    log(db, 'cash', `Cash entry #${i}: ${fmt(fa, fc, fd)} changed into ${fmt(ta, tc, td)}.`);
  }
  /* The final RM of a foreign card charge or an ATM withdrawal. A second confirmation needs a reason, and the latest counts. */
  function confirm(db, d) {
    const k = d.kind;
    const i = vId(d.id, 'an entry');
    const rm = vRm(d.rm, 'The RM amount');
    let had, what;
    if (k === 'expense') {
      const r = db.expenses.find(e => e.id === i);
      if (!r || isReversed(db, 'expense', i) || r.pay !== 'account' || r.currency === HOME) fail('Only a foreign card or account charge can be confirmed.');
      had = db.confirmations.some(c => c.kind === 'expense' && c.row_id === i);
      what = `Expense #${i}`;
    } else if (k === 'cash_in') {
      const r = db.cash_in.find(e => e.id === i);
      if (!r || isReversed(db, 'cash_in', i) || r.kind !== 'atm') fail('Only an ATM withdrawal can be confirmed.');
      had = r.rm_sen != null || db.confirmations.some(c => c.kind === 'cash_in' && c.row_id === i);
      what = `ATM withdrawal #${i}`;
    } else fail('Unknown entry type.');
    const reason = vText(d.reason, 'A reason', 200, had);
    db.confirmations.push({ id: nextId(db.confirmations), kind: k, row_id: i, rm_sen: rm, reason, at: now() });
    log(db, 'confirm', `${what} confirmed at ${rmf(rm)}.` + (had ? ` This replaces the earlier figure. Reason: ${reason}` : ''));
  }
  function setInMain(db, d) {
    const k = d.kind, i = vId(d.id, 'an entry'), v = truthy(d.value) ? 1 : 0;
    let r, what;
    if (k === 'expense') {
      r = db.expenses.find(e => e.id === i);
      if (!r || isReversed(db, 'expense', i) || r.pay !== 'account') fail('Only a card or bank charge can be marked as already in the main tracker.');
      what = `Expense #${i}`;
    } else if (k === 'cash_in') {
      r = db.cash_in.find(e => e.id === i);
      if (!r || isReversed(db, 'cash_in', i) || !['counter', 'atm'].includes(r.kind)) fail('Only cash bought at a counter or from an ATM can be marked as already in the main tracker.');
      what = `Cash entry #${i}`;
    } else fail('Unknown entry type.');
    if ((r.in_main ? 1 : 0) === v) return;
    r.in_main = v;
    log(db, 'main', `${what} marked as ${v ? 'already in' : 'not yet in'} the main tracker.`);
  }
  function kittyAdd(db, d) {
    const name = vText(d.name, 'The kitty name', 40, true);
    if (nameTaken(db.kitties, name)) fail('That kitty name already exists. Capital and small letters count as the same.');
    const [cur] = getCurrency(db, d.currency, true);
    const me = meId(db), known = new Set(db.travellers.map(t => t.id)), ids = new Set([me]);
    const members = truthy(d.members) ? d.members : [];
    if (!Array.isArray(members)) fail('Pick the members from the list.'); // a text such as "23" would otherwise be read as travellers 2 and 3
    for (const m0 of members) {
      const m = vId(m0, 'a member');
      if (!known.has(m)) fail('Each member must be in the travellers list.');
      ids.add(m);
    }
    const i = nextId(db.kitties);
    db.kitties.push({ id: i, name, currency: cur, created_at: now() });
    [...ids].sort((a, b) => a - b).forEach(m => db.kitty_members.push({ kitty_id: i, traveller_id: m }));
    const names = db.travellers.filter(t => ids.has(t.id)).sort((a, b) => (b.is_me - a.is_me) || (a.id - b.id)).map(t => t.name);
    log(db, 'kitty', `The ${name} kitty was created in ${cur}, with ${names.join(', ')}.`);
  }
  function kittyMember(db, d) {
    const k = byId(db.kitties, d.kitty_id), t = byId(db.travellers, d.traveller_id);
    if (!k || !t) fail('Pick a kitty and a traveller.');
    if (db.kitty_members.some(m => m.kitty_id === k.id && m.traveller_id === t.id)) fail(`${t.name} is already in the ${k.name} kitty.`);
    db.kitty_members.push({ kitty_id: k.id, traveller_id: t.id });
    log(db, 'kitty', `${t.name} joined the ${k.name} kitty.`);
  }
  /* The kitty and the kind of move, shared by a single move and a mass update. */
  function kittyHead(db, d) {
    const k = byId(db.kitties, d.kitty_id);
    if (!k) fail('Pick the kitty.');
    const kind = d.kind;
    if (!['topup', 'return'].includes(kind)) fail('Choose a top-up or a return.');
    return [k, kind];
  }
  function kittyMemberOf(db, k, tid0) {
    const tid = idOf(tid0);
    const t = db.kitty_members.some(m => m.kitty_id === k.id && m.traveller_id === tid) ? db.travellers.find(x => x.id === tid) : null;
    if (!t) fail(`Pick a member of the ${k.name} kitty.`);
    return t;
  }
  function kittyInsert(db, k, t, kind, amt, date, note) {
    const dec = decs(db)[k.currency], i = nextId(db.kitty_moves);
    db.kitty_moves.push({ id: i, seq: nextSeq(db), date, kitty_id: k.id, traveller_id: t.id, kind, amount: amt, note, created_at: now() });
    log(db, 'kitty', `Kitty entry #${i}: ${t.name} ${kind === 'topup' ? 'put' : 'took back'} ${fmt(amt, k.currency, dec)} ${kind === 'topup' ? 'into' : 'from'} the ${k.name} kitty.`);
  }
  /* A member puts notes into the kitty, or takes notes back. Your own top-up leaves your cash wallet at its average cost. */
  function kittyMove(db, d) {
    const [k, kind] = kittyHead(db, d);
    const t = kittyMemberOf(db, k, d.traveller_id);
    const date = checkDate(d.date);
    const amt = vMinor(d.amount, decs(db)[k.currency], `The ${k.currency} amount`);
    kittyInsert(db, k, t, kind, amt, date, vText(d.note, 'The note', 200));
  }
  /* A mass update: several members put in, or take back, on the same date in one go. Each member gets their own kitty entry,
     so any one of them can be reversed later. All are saved together or none. */
  function kittyMoves(db, d) {
    const [k, kind] = kittyHead(db, d);
    const date = checkDate(d.date), note = vText(d.note, 'The note', 200);
    const items = d.items;
    if (!Array.isArray(items) || !items.length) fail('Enter an amount for at least one member.');
    if (items.length > 50) fail('A mass update can have at most 50 members.');
    const dec = decs(db)[k.currency], seen = new Set(), rows = [];
    for (const x of items) {
      if (!x || typeof x !== 'object' || Array.isArray(x)) fail('Pick the members from the list.');
      const t = kittyMemberOf(db, k, x.traveller_id);
      if (seen.has(t.id)) fail(`${t.name} is listed twice.`);
      seen.add(t.id);
      rows.push([t, vMinor(x.amount, dec, `The ${k.currency} amount for ${t.name}`)]);
    }
    for (const [t, amt] of rows) kittyInsert(db, k, t, kind, amt, date, note);
    const total = rows.reduce((a, [, v]) => a + v, 0);
    log(db, 'kitty', `Mass update of the ${k.name} kitty: ${rows.length} ${rows.length === 1 ? 'member' : 'members'} `
      + `${kind === 'topup' ? 'put in' : 'took back'} ${fmt(total, k.currency, dec)} in total.`);
  }
  function settleAdd(db, d) {
    const S = db.trip.settle_currency;
    if (!S) fail('Choose the settlement currency under Settings first.');
    const dd = decs(db);
    const date = checkDate(d.date);
    const r = db.travellers.find(t => t.id === idOf(d.traveller_id) && !t.is_me);
    if (!r) fail('Pick the traveller.');
    const direction = d.direction;
    if (!['in', 'out'].includes(direction)) fail('Choose whether you received or paid.');
    const amt = vMinor(d.amount, dd[S], `The ${S} amount`);
    const method = d.method;
    let rm = null, acct = null;
    if (method === 'rm') {
      rm = vRm(d.rm, 'The RM amount');
      if (truthy(d.account_id)) {
        const a = byId(db.accounts, d.account_id);
        if (!a) fail('That account does not exist.');
        acct = a.id;
      }
    } else if (method !== 'cash') fail(`Choose whether it was settled in ${S} cash or in RM.`);
    const note = vText(d.note, 'The note', 200);
    const pool = ledger(db).pools[r.id];
    const owed = (pool ? pool.amt : 0) * (direction === 'in' ? 1 : -1);
    if (amt > owed)
      fail(`That is more than ${direction === 'in' ? 'what ' + r.name + ' owes you' : 'what you owe ' + r.name} (${fmt(Math.max(owed, 0), S, dd[S])}). Record only what is owed.`);
    const i = nextId(db.settlements);
    db.settlements.push({ id: i, seq: nextSeq(db), date, traveller_id: r.id, direction, amount: amt, method, rm_sen: rm, account_id: acct, note, created_at: now() });
    log(db, 'settle', `Settlement #${i}: ${direction === 'in' ? 'received from' : 'paid to'} ${r.name}, ${fmt(amt, S, dd[S])}` + (rm != null ? ` as ${rmf(rm)}.` : ' in cash.'));
  }
  function closeTrip(db) {
    const L = ledger(db), p = L.pending;
    if (p.count) fail(`${p.count} ${p.count === 1 ? 'item still has' : 'items still have'} RM pending. Key in the RM of every card charge and ATM withdrawal under Pending RM first.`);
    if (Object.keys(L.neg).length || L.over.length) fail('Fix the cash or settlement problems first.');
    const T = L.totals;
    db.trip.status = 'closed';
    const left = Object.entries(L.wallets).filter(([, v]) => v.amt > 0).map(([k, v]) => `${k} ${v.amt}`).join(', ') || 'none';
    const shop = db.expenses.filter(e => { const v = L.expenses[e.id]; const g = db.categories.find(c => c.id === e.category_id);
      return v && v.my_rm && g && g.grp === 'shopping'; }).reduce((a, e) => a + L.expenses[e.id].my_rm, 0);
    log(db, 'trip', `The trip was closed. Full trip cost ${rmf(T.total)}: travel cost ${rmf(T.total - shop)}, shopping ${rmf(shop)}. Spending ${rmf(T.spend)}, settlement differences ${rmf(T.fx)}, leftover cash charged ${rmf(T.leftover)} `
      + `(notes left in minor units: ${left}), rounding difference ${rmf(T.rounding)}, trip total ${rmf(T.total)}.`);
  }
  function reopenTrip(db, d) {
    const reason = vReason(d.reason);
    if (db.trip.status === 'open') fail('The trip is already open.');
    db.trip.status = 'open';
    log(db, 'trip', `The trip was reopened. Reason: ${reason}`);
  }

  const ACTIONS = { settings: tripSettings, currency_add: currencyAdd, currency_delete: currencyDelete, item: manage, expense: addExpense,
    expense_correct: correctExpense, reverse, cash: cashAdd, swap: swapAdd, confirm, settle: settleAdd, close_trip: closeTrip,
    kitty_add: kittyAdd, kitty_member: kittyMember, kitty_move: kittyMove, kitty_moves: kittyMoves, claim_set: claimSet, claim_submit: claimSubmit, claim_paid: claimPaid, reopen_trip: reopenTrip, set_in_main: setInMain };

  /* Run one action on a copy of the trip. Returns the new trip, or throws InputError with the reason it was refused.
     A change is refused when the trip is closed (except reopening), when its input is wrong, or when it would leave
     cash or a kitty below zero on any day. */
  const CLOSED_OK = ['claim_set', 'claim_submit', 'claim_paid']; // claims are paid after the trip, so these work on a closed trip too
  function write(db, action, d) {
    const fn = ACTIONS[action];
    if (!fn) fail('Unknown operation.');
    const dd0 = d && typeof d === 'object' ? d : {};
    if (db.trip.status !== 'open' && action !== 'reopen_trip' && !CLOSED_OK.includes(action) && !(action === 'reverse' && dd0.kind === 'claim_payment'))
      fail('This trip is closed. Reopen it under Summary to make changes.');
    const copy = upgrade(JSON.parse(JSON.stringify(db)));
    const before = ledger(copy);
    fn(copy, d && typeof d === 'object' ? d : {});
    const msg = guard(before, ledger(copy), decs(copy));
    if (msg) fail(msg);
    return copy;
  }

  /* A trip saved by an older version of this page: every category counts as a travel cost, with no hint, in the order it was added. */
  function upgrade(db) {
    for (const t of NEWER_TABLES) if (!Array.isArray(db[t])) db[t] = [];
    for (const e of db.expenses) {
      if (e.claim === undefined) e.claim = null;
      if (e.claim_sent === undefined) e.claim_sent = null;
    }
    for (const c of db.categories) {
      if (!isStr(c.grp) || !(c.grp in GROUPS)) c.grp = 'travel';
      if (!isStr(c.hint)) c.hint = '';
      if (c.pos === undefined) c.pos = null;
    }
    return db;
  }

  /* ---------- Reading ---------- */
  function state(db) {
    upgrade(db);
    const L = ledger(db), t = { ...db.trip }, dd = decs(db);
    const catRows = catOrder(db.categories).map(r => ({ id: r.id, name: r.name, grp: r.grp, hint: r.hint }));
    const cats = new Map(catRows.map(r => [r.id, r.name])), catGrp = new Map(catRows.map(r => [r.id, r.grp]));
    const accts = new Map(db.accounts.map(r => [r.id, { ...r }]));
    const travList = [...db.travellers].sort((a, b) => (b.is_me - a.is_me) || (a.id - b.id)).map(r => ({ ...r }));
    const trav = new Map(travList.map(r => [r.id, r]));
    const rev = new Map(db.reversals.map(r => [r.kind + ':' + r.row_id, r.reason]));
    const conf = new Map();
    [...db.confirmations].sort((a, b) => a.id - b.id).forEach(r => conf.set(r.kind + ':' + r.row_id, r));
    const shares = new Map();
    db.expense_shares.forEach(r => { if (!shares.has(r.expense_id)) shares.set(r.expense_id, []); shares.get(r.expense_id).push({ traveller_id: r.traveller_id, share: r.share }); });
    const newest = (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.seq - a.seq);
    const kitNames = new Map(db.kitties.map(k => [k.id, k.name]));
    const g = (m, k) => m.has(k) ? m.get(k) : null;
    const items = new Map();
    [...db.claim_items].sort((a, b) => a.expense_id - b.expense_id).forEach(r => { if (!items.has(r.payment_id)) items.set(r.payment_id, []); items.get(r.payment_id).push(r.expense_id); });
    const pays = [...db.claim_payments].sort(newest).map(r => ({ ...r, expense_ids: items.get(r.id) || [], acct: (accts.get(r.account_id) || {}).name ?? null,
      reversed: g(rev, 'claim_payment:' + r.id) }));
    const paidBy = new Map();
    pays.filter(p => !p.reversed).forEach(p => p.expense_ids.forEach(i => paidBy.set(i, p.id)));
    const exps = [...db.expenses].sort(newest).map(r => ({ ...r, cat: cats.has(r.category_id) ? cats.get(r.category_id) : '?', grp: catGrp.has(r.category_id) ? catGrp.get(r.category_id) : 'travel',
      acct: (accts.get(r.account_id) || {}).name ?? null, payer: (trav.get(r.payer_id) || {}).name ?? null, shares: shares.get(r.id) || [],
      reversed: g(rev, 'expense:' + r.id), res: L.expenses[r.id] ?? null, confirmed: (conf.get('expense:' + r.id) || {}).rm_sen ?? null, claim_paid: paidBy.has(r.id) ? paidBy.get(r.id) : null, kitty: g(kitNames, r.kitty_id) }));
    const cash = [...db.cash_in].sort(newest).map(r => ({ ...r, acct: (accts.get(r.account_id) || {}).name ?? null, reversed: g(rev, 'cash_in:' + r.id),
      res: L.cash[r.id] ?? null, confirmed: conf.has('cash_in:' + r.id) ? conf.get('cash_in:' + r.id).rm_sen : null }));
    const sets = [...db.settlements].sort(newest).map(r => ({ ...r, name: (trav.get(r.traveller_id) || {}).name ?? null, reversed: g(rev, 'settlement:' + r.id), res: L.settlements[r.id] ?? null }));
    const kitties = [...db.kitties].sort((a, b) => a.id - b.id).map(r => ({ ...r,
      members: db.kitty_members.filter(m => m.kitty_id === r.id).map(m => trav.get(m.traveller_id)).filter(Boolean).sort((a, b) => (b.is_me - a.is_me) || (a.id - b.id)).map(x => x.id),
      state: L.kitties[r.id] ?? { notes: 0, members: {}, stake: { amt: 0, rm: 0, pending: false } } }));
    const kmoves = [...db.kitty_moves].sort(newest).map(r => ({ ...r, kitty: g(kitNames, r.kitty_id), name: (trav.get(r.traveller_id) || {}).name ?? null,
      reversed: g(rev, 'kitty_move:' + r.id), res: L.kitty_moves[r.id] ?? null }));
    const sug = {};
    for (const k of ['vendor', 'country', 'city']) {
      const best = new Map();
      db.expenses.forEach(e => { if (e[k]) best.set(e[k], Math.max(best.get(e[k]) || 0, e.seq)); });
      sug[k] = [...best].sort((a, b) => b[1] - a[1]).slice(0, 200).map(x => x[0]);
    }
    const hist = [...db.audit_log].sort((a, b) => b.id - a.id).slice(0, 80).map(r => ({ at: r.at, action: r.action, detail: r.detail }));
    const rep = { cat: {}, day: {}, place: {}, cur: {}, groups: Object.fromEntries(Object.keys(GROUPS).map(g => [g, 0])), cat_grp: {}, before: 0 };
    for (const x of exps) {
      const v = x.res;
      if (x.reversed || !v) continue;
      rep.cur[x.currency] = (rep.cur[x.currency] || 0) + v.mine;
      if (v.my_rm == null) continue;
      if (t.start_date && x.date < t.start_date) rep.before += v.my_rm;
      rep.groups[x.grp] = (rep.groups[x.grp] || 0) + v.my_rm;
      rep.cat_grp[x.cat] = x.grp;
      for (const [k, key] of [['cat', x.cat], ['day', x.date], ['place', [x.country, x.city].filter(Boolean).join(' / ') || 'No place']]) rep[k][key] = (rep[k][key] || 0) + v.my_rm;
    }
    rep.claims = claimReport(exps, pays);
    return { trip: t, home: HOME, dec: dd, known: KNOWN, kinds: TRIP_KINDS, account_types: ACCOUNT_TYPES, today: todayStr(), max_date: maxDate(),
      categories: catRows, groups: GROUPS, claims: CLAIMS, claim_payments: pays, accounts: [...accts.values()].sort((a, b) => a.id - b.id),
      travellers: travList, L, expenses: exps, cash, settlements: sets, kitties, kitty_moves: kmoves, sug, history: hist, report: rep };
  }
  /* The full trip cost in two parts. Travel cost is the travel spending plus the cost of exchanging money: settlement differences,
     leftover cash and rounding. Shopping is what was bought to keep. The two parts always add up to the full trip cost. */
  function splitTotal(T, groups, claims) {
    const shop = groups.shopping || 0, spendTravel = T.spend - shop, travel = spendTravel + T.fx + T.leftover + T.rounding;
    const back = (claims || {}).by_group || {}, got = (claims || {}).received || 0;
    return { travel_spend: spendTravel, travel, shopping: shop, received: got,
      travel_net: travel - (back.travel || 0), shopping_net: shop - (back.shopping || 0), net: T.total - got };
  }
  /* Claim totals from my share of each expense, in RM. A payment is shared out over its expenses by my share, so its RM comes off
     travel cost or shopping in the right part; the last expense takes what is left after rounding down. */
  function claimReport(exps, pays) {
    const out = { types: Object.fromEntries(Object.keys(CLAIMS).map(k => [k, { todo: 0, sent: 0, paid: 0, n_todo: 0, n_sent: 0, n_paid: 0, pending: 0, received: 0 }])),
      received: 0, by_group: Object.fromEntries(Object.keys(GROUPS).map(g => [g, 0])) };
    const byId = new Map(exps.map(x => [x.id, x]));
    for (const x of exps) {
      if (x.reversed || !x.claim || !(x.claim in CLAIMS)) continue;
      const t = out.types[x.claim], st = x.claim_paid ? 'paid' : x.claim_sent ? 'sent' : 'todo', my = (x.res || {}).my_rm;
      t['n_' + st] += 1;
      if (my == null) t.pending += 1; else t[st] += my;
    }
    for (const p of pays) {
      if (p.reversed) continue;
      out.received += p.rm_sen;
      if (p.kind in out.types) out.types[p.kind].received += p.rm_sen;
      const its = p.expense_ids.filter(i => byId.has(i)).map(i => byId.get(i));
      if (!its.length) continue;
      const w = its.map(x => Math.max((x.res || {}).my_rm || 0, 0)), tot = w.reduce((a, b) => a + b, 0);
      let left = p.rm_sen;
      its.forEach((x, n) => {
        let part = n === its.length - 1 ? left : (!tot ? 0 : Number(BigInt(p.rm_sen) * BigInt(w[n]) / BigInt(tot)));
        if (!tot) part = n === 0 ? p.rm_sen : 0;
        left -= part;
        out.by_group[x.grp] = (out.by_group[x.grp] || 0) + part;
      });
    }
    return out;
  }
  const claimState = x => x.claim_paid ? 'Paid' : x.claim_sent ? `Submitted ${x.claim_sent}` : 'To claim';
  /* The list to send with a claim: one kind, oldest first. scope open: not paid yet; all: every claim of that kind.
     photos gives the receipt file names of each expense. */
  function claimsCsv(db, kind, scope, photos) {
    if (!(isStr(kind) && kind in CLAIMS)) fail('Choose Business claim or Tax refund.');
    const s = state(db), dd = s.dec;
    const safe = x => (x && '=+-@\t\r'.includes(String(x)[0])) ? "'" + x : x;
    const num = (m, cur) => m == null ? '' : numStr(m, dd[cur] != null ? dd[cur] : 2);
    const cell = v => { if (v == null) return ''; const t = String(v); return /[",\r\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
    const L = s.expenses.filter(x => !x.reversed && x.claim === kind && (scope === 'all' || !x.claim_paid))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.seq - b.seq));
    if (!L.length) fail('There is nothing to claim here.');
    const rows = [], w = r => rows.push(r.map(cell).join(','));
    w([safe(s.trip.name), CLAIMS[kind], scope !== 'all' ? 'Not paid yet' : 'All']);
    w(['Ref', 'Date', 'Vendor', 'Category', 'Country', 'City', 'Currency', 'Bill amount', 'My share', 'My RM', 'Paid with', 'Status', 'Receipt files', 'Note']);
    let tot = 0, pend = 0;
    for (const x of L) {
      const v = x.res || {};
      const paid = x.pay === 'cash' ? 'Cash' : x.pay === 'account' ? (x.acct || '') : x.pay === 'kitty' ? `${x.kitty} kitty` : 'Paid by ' + (x.payer || '');
      if (v.my_rm == null) pend++; else tot += v.my_rm;
      w([`E#${x.id}`, x.date, safe(x.vendor), safe(x.cat), safe(x.country), safe(x.city), x.currency, num(x.amount, x.currency), num(v.mine, x.currency), num(v.my_rm, 'MYR'),
        safe(paid), claimState(x), ((photos || {})[x.id] || []).join('; '), safe(x.note)]);
    }
    w([]);
    w(['Total my RM', num(tot, 'MYR')].concat(pend ? [`plus ${pend} with RM pending`] : []));
    return '\ufeff' + rows.map(r => r + '\r\n').join('');
  }
  function rates(db, upto) {
    upto = vDate(upto, 'The date');
    const L = ledger(db, upto);
    const buys = db.cash_in.filter(r => r.date <= upto && !isReversed(db, 'cash_in', r.id))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.seq - b.seq))
      .map(r => ({ ...r, rm: (L.cash[r.id] || {}).rm ?? null }));
    return { date: upto, quoted: L.quoted, wallets: L.wallets, buys };
  }
  function history(db) { return [...db.audit_log].sort((a, b) => b.id - a.id).slice(0, 200).map(r => ({ at: r.at, action: r.action, detail: r.detail })); }

  /* ---------- CSV, the same columns as the Python version ---------- */
  function numStr(m, dec) {
    if (m == null) return '';
    const s = String(Math.abs(m)).padStart(dec + 1, '0');
    return (m < 0 ? '-' : '') + (dec ? s.slice(0, s.length - dec) + '.' + s.slice(s.length - dec) : s);
  }
  function rateStr(rm, m) {
    if (rm == null || !m) return '';
    // rm / 100 / m to 8 places, halves to even, then trailing zeros dropped
    const num = BigInt(rm) * 1000000n, den = BigInt(m);
    let q = num / den; const r = num % den;
    if (r * 2n > den || (r * 2n === den && q % 2n === 1n)) q += 1n;
    let s = numStr(Number(q), 8);
    if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s;
  }
  function exportCsv(db) {
    const safe = x => (x && '=+-@\t\r'.includes(String(x)[0])) ? "'" + x : x; // stops spreadsheet formulas. Never used on amounts
    const s = state(db), dd = s.dec;
    const num = (m, cur) => m == null ? '' : numStr(m, dd[cur] != null ? dd[cur] : 2);
    const cell = v => { if (v == null) return ''; const t = String(v); return /[",\r\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
    const rows = [];
    const w = r => rows.push(r.map(cell).join(','));
    const t = s.trip;
    w([safe(t.name), t.kind, t.start_date || '', t.end_date || '', t.status === 'closed' ? 'closed' : 'open']);
    w([]); w(['Expenses']);
    w(['Ref', 'Date', 'Category', 'Group', 'Vendor', 'Country', 'City', 'Currency', 'Bill amount', 'Paid with', 'My share', 'Bill RM', 'My RM', 'RM per minor unit', 'Status', 'Note',
      'Claim', 'Claim status']);
    for (const x of [...s.expenses].reverse()) {
      const v = x.res || {};
      const paid = x.pay === 'cash' ? 'Cash' : x.pay === 'account' ? (x.acct || '') : x.pay === 'kitty' ? `${x.kitty} kitty` : 'Paid by ' + (x.payer || '');
      const status = x.reversed ? 'Reversed' : v.pending ? 'Pending' : 'Confirmed';
      w([`E#${x.id}`, x.date, safe(x.cat), GROUPS[x.grp] || '', safe(x.vendor), safe(x.country), safe(x.city), x.currency, num(x.amount, x.currency), safe(paid), num(v.mine, x.currency),
        num(v.bill_rm, 'MYR'), num(v.my_rm, 'MYR'), rateStr(v.bill_rm, x.amount), status, safe(x.reversed || x.note),
        CLAIMS[x.claim] || '', x.claim ? claimState(x) : '']);
    }
    w([]); w(['Cash']);
    w(['Ref', 'Date', 'Kind', 'Currency', 'Amount', 'From', 'RM', 'RM per minor unit', 'Status']);
    for (const x of [...s.cash].reverse()) {
      const v = x.res || {};
      w([`C#${x.id}`, x.date, x.kind, x.currency, num(x.amount, x.currency), x.kind === 'swap' ? `${x.from_currency} ${num(x.from_amount, x.from_currency)}` : safe(x.acct || ''),
        num(v.rm, 'MYR'), rateStr(v.rm, x.amount), x.reversed ? 'Reversed' : v.pending ? 'Pending' : 'Confirmed']);
    }
    w([]); w(['Kitty top-ups and returns']);
    w(['Ref', 'Date', 'Kitty', 'Member', 'Kind', 'Amount', 'My RM', 'Status']);
    for (const x of [...s.kitty_moves].reverse()) {
      const k = s.kitties.find(k => k.id === x.kitty_id), cur = k ? k.currency : '', v = x.res || {};
      w([`K#${x.id}`, x.date, safe(x.kitty), safe(x.name), x.kind === 'topup' ? 'Top-up' : 'Return', `${cur} ${num(x.amount, cur)}`, num(v.rm, 'MYR'), x.reversed ? 'Reversed' : 'Confirmed']);
    }
    const S = s.L.settle;
    w([]); w(['Settlements']);
    w(['Ref', 'Date', 'Traveller', 'Direction', `Amount (${S || ''})`, 'Method', 'RM', 'Difference charged to trip', 'Status']);
    for (const x of [...s.settlements].reverse()) {
      const v = x.res || {};
      w([`S#${x.id}`, x.date, safe(x.name), x.direction === 'in' ? 'Received' : 'Paid', num(x.amount, S), x.method, num(x.rm_sen, 'MYR'), num(v.fx, 'MYR'),
        x.reversed ? 'Reversed' : v.fx == null ? 'Pending' : 'Confirmed']);
    }
    w([]); w(['Claim payments']);
    w(['Ref', 'Date', 'Kind', 'RM received', 'Account', 'Expenses', 'Status', 'Note']);
    for (const x of [...s.claim_payments].reverse())
      w([`P#${x.id}`, x.date, CLAIMS[x.kind] || '', num(x.rm_sen, 'MYR'), safe(x.acct || ''), x.expense_ids.map(i => `E#${i}`).join(' '), x.reversed ? 'Reversed' : 'Received', safe(x.reversed || x.note)]);
    const T = s.L.totals;
    const G = splitTotal(T, s.report.groups, s.report.claims);
    w([]); w(['Trip cost (RM)']);
    [['Travel spending', G.travel_spend], ['Settlement differences', T.fx], ['Leftover cash charged', T.leftover], ['Rounding difference', T.rounding],
      ['Travel cost', G.travel], ['Shopping', G.shopping], ['Full trip cost', T.total], ['Claims received', G.received], ['Trip cost after claims', G.net]]
      .forEach(([label, v]) => w([label, num(v, 'MYR')]));
    w(['Items with RM pending', s.L.pending.count]);
    w([]); w(['Change history']);
    w(['Date and time', 'Area', 'Change']);
    for (const x of history(db).reverse()) w([x.at.replace('T', ' '), x.action, safe(x.detail)]);
    return '﻿' + rows.map(r => r + '\r\n').join('');
  }

  /* ---------- The file for the main tracker ----------
     Made from a closed trip. Every line is in RM, dated with the spending date, and carries an id that never changes, so the
     main tracker can import the file twice without adding anything twice. Two helper accounts in the main tracker:
       Travel cash (a Cash account): foreign notes and my money in kitties, at their RM cost. It ends at exactly zero.
       Trip IOUs (a card-style account): what I and the other travellers owe each other. It ends at what is still owed.
     Card and bank charges go in one by one. Cash, kitty and friend-paid spending go in as one line per category per day. */
  const TRAVEL = 'Travel cash', IOU = 'Trip IOUs', RMCASH = 'Cash (RM)', NOT_RECORDED = '';
  const CAT_LEFT = 'Leftover foreign cash', CAT_ROUND = 'Rounding difference', CAT_FX = 'FX difference', KIND_FX = 'Trip FX difference', KIND_SHARED = 'Shared trip cost';
  const KIND_CLAIM = 'Trip claim paid'; // claim money that has no expense line of its own in the file
  /* What each business claim got back from the payments recorded in the trip, shared out by my share the same way as the totals. */
  function claimGot(db, L) {
    const rev = new Set(db.reversals.map(r => r.kind + ':' + r.row_id)), out = new Map();
    for (const p of db.claim_payments) {
      if (rev.has('claim_payment:' + p.id) || p.kind !== 'business') continue;
      const ids = db.claim_items.filter(r => r.payment_id === p.id).map(r => r.expense_id).sort((a, b) => a - b).filter(i => L.expenses[i]);
      if (!ids.length) continue;
      const w = ids.map(i => Math.max(L.expenses[i].my_rm || 0, 0)), tot = w.reduce((a, b) => a + b, 0);
      let left = p.rm_sen;
      ids.forEach((i, n) => {
        let part = n === ids.length - 1 ? left : (!tot ? 0 : Number(BigInt(p.rm_sen) * BigInt(w[n]) / BigInt(tot)));
        if (!tot) part = n === 0 ? p.rm_sen : 0;
        left -= part;
        out.set(i, { amount: part, date: p.date, account_id: p.account_id, pid: p.id });
      });
    }
    return out;
  }
  function exportMain(db) {
    if (db.trip.status !== 'closed') fail('Close the trip first. The file for the main tracker is made from a closed trip, when every RM is final.');
    const L = ledger(db), t = db.trip, dd = decs(db), me = meId(db);
    if (L.pending.count) fail('Some RM is still pending, so the file cannot be made yet.');
    const cats = new Map(db.categories.map(c => [c.id, c.name])), accts = new Map(db.accounts.map(a => [a.id, a.name]));
    const rev = new Set(db.reversals.map(r => r.kind + ':' + r.row_id));
    const live = (kind, rows) => rows.filter(r => !rev.has(kind + ':' + r.id));
    const exps = live('expense', db.expenses), cash = live('cash_in', db.cash_in), moves = live('kitty_move', db.kitty_moves), sets = live('settlement', db.settlements);
    const lines = [], tag = `Trip ${t.name}`;
    const dates = [...exps, ...cash, ...moves, ...sets].map(r => r.date).concat(t.end_date ? [t.end_date] : []);
    const closing = dates.length ? dates.reduce((a, b) => (a > b ? a : b)) : todayStr();
    const tripKey = t.uid || `${t.created_at}|${t.name}`; // trips made before trip ids existed use their creation time and name
    const add = (o) => {
      if (o.amount < 0) { // a negative amount, which can come from netting debts booked at different rates, is written the other way round
        o = Object.assign({}, o, { amount: -o.amount });
        if (o.type === 'transfer') Object.assign(o, { from: o.to, to: o.from });
        else if (o.type === 'expense') Object.assign(o, { type: 'income', kind: KIND_FX, category: undefined, note: o.note + ' (a credit, from netting amounts booked at different rates)' });
        else Object.assign(o, { type: 'expense', category: CAT_FX, kind: undefined });
      }
      if (o.amount > 0) lines.push(Object.assign({ uid: `${tripKey}|${o.source}`, vendor: '', note: '' }, o));
    };
    const fxLine = (fx, date, source, why) => {
      if (fx > 0) add({ type: 'expense', date, account: IOU, category: CAT_FX, amount: fx, source: source + '|fx', note: `${tag}: ${why}` });
      if (fx < 0) add({ type: 'income', date, account: IOU, kind: KIND_FX, amount: -fx, source: source + '|fx', note: `${tag}: ${why}` });
    };
    const groups = new Map(); // one line per category per day for cash, kitty and friend-paid spending
    const group = (key, base, amt, ref) => {
      if (!amt) return;
      const g = groups.get(key) || Object.assign({ amount: 0, refs: [] }, base);
      g.amount += amt; g.refs.push(ref); groups.set(key, g);
    };
    let tickedBills = 0;
    /* A business claim goes in as its own line, marked reimbursable, so the main tracker keeps track of it until the money comes
       back. A claim already paid in the trip goes in as received, with the money in the account it was paid into. Tax refunds
       are not marked: the refund is only part of the price, and is not known until it is paid. */
    const got = claimGot(db, L), payAcct = g => (g.account_id ? accts.get(g.account_id) : NOT_RECORDED);
    const extra = (x, ref, g, amt, why) => add({ type: 'income', date: g.date, account: payAcct(g), kind: KIND_CLAIM, amount: amt, source: `P#${g.pid}|${ref}`,
      note: `${tag}: claim payment P#${g.pid} for ${ref}${x.vendor ? ' ' + x.vendor : ''}, ${why}` });
    const claimLines = (x, ref, cat, parts, note) => {
      const g = got.get(x.id), sum = parts.reduce((a, q) => a + Math.max(q.amount, 0), 0);
      let R = g ? Math.min(g.amount, sum) : 0, left = R;
      parts.forEach((q, n) => {
        if (q.amount <= 0) return;
        const last = parts.slice(n + 1).every(z => z.amount <= 0);
        const r = !g ? 0 : last ? left : Number(BigInt(R) * BigInt(q.amount) / BigInt(sum));
        left -= r;
        add(Object.assign({ type: 'expense', date: x.date, account: q.account, category: cat, amount: q.amount, vendor: x.vendor, source: ref + q.tail,
          note: `${tag}: ${note}`, reimb: q.amount }, r > 0 ? { reimb_received: { date: g.date, amount: r, account: payAcct(g) } } : {}));
      });
      if (g && g.amount > R) extra(x, ref, g, g.amount - R, 'above your share of the cost');
    };
    for (const x of [...exps].sort((a, b) => a.seq - b.seq)) {
      const v = L.expenses[x.id], cat = cats.get(x.category_id), ref = `E#${x.id}`;
      const others = (v.bill_rm || 0) - v.my_rm, foreign = fmt(x.amount, x.currency, dd[x.currency]);
      const biz = x.claim === 'business';
      if (biz && x.pay !== 'account') {
        const parts = x.pay === 'cash' ? [{ account: x.currency === HOME ? RMCASH : TRAVEL, amount: v.my_rm, tail: '' }]
          : x.pay === 'other' ? [{ account: IOU, amount: v.my_rm, tail: '' }]
          : [{ account: TRAVEL, amount: v.from_stake, tail: '|stake' }, { account: IOU, amount: v.owed, tail: '|owed' }];
        claimLines(x, ref, cat, parts, `${foreign}, business claim`);
        if (x.pay === 'cash') group(`${x.date}|${parts[0].account}|others`, { type: 'transfer', date: x.date, from: parts[0].account, to: IOU }, others, ref);
        continue;
      }
      if (x.pay === 'account') {
        const acct = accts.get(x.account_id);
        if (x.in_main) {
          if (biz && got.get(x.id)) extra(x, ref, got.get(x.id), got.get(x.id).amount, 'an expense already in the main tracker');
          tickedBills += v.bill_rm;
          add({ type: 'income', date: x.date, account: IOU, kind: KIND_SHARED, amount: others, source: ref + '|shared',
            note: `${tag}: the other travellers' share of ${ref}${x.vendor ? ' ' + x.vendor : ''}, which is already in the main tracker in full` });
          continue;
        }
        if (biz) claimLines(x, ref, cat, [{ account: acct, amount: v.my_rm, tail: '' }], `${foreign}` + (others > 0 ? `, your share of ${rmf(v.bill_rm)}` : '') + ', business claim');
        else add({ type: 'expense', date: x.date, account: acct, category: cat, amount: v.my_rm, vendor: x.vendor, source: ref,
          note: `${tag}: ${foreign}` + (others > 0 ? `, your share of ${rmf(v.bill_rm)}` : '') });
        add({ type: 'transfer', date: x.date, from: acct, to: IOU, amount: others, source: ref + '|others',
          note: `${tag}: the other travellers' share of ${ref}${x.vendor ? ' ' + x.vendor : ''}` });
      } else if (x.pay === 'cash') {
        const acct = x.currency === HOME ? RMCASH : TRAVEL;
        group(`${x.date}|${acct}|${cat}`, { type: 'expense', date: x.date, account: acct, category: cat }, v.my_rm, ref);
        group(`${x.date}|${acct}|others`, { type: 'transfer', date: x.date, from: acct, to: IOU }, others, ref);
      } else if (x.pay === 'other') {
        group(`${x.date}|${IOU}|${cat}`, { type: 'expense', date: x.date, account: IOU, category: cat }, v.my_rm, ref);
      } else if (x.pay === 'kitty') {
        group(`${x.date}|${TRAVEL}|${cat}`, { type: 'expense', date: x.date, account: TRAVEL, category: cat }, v.from_stake, ref);
        group(`${x.date}|${IOU}|${cat}`, { type: 'expense', date: x.date, account: IOU, category: cat }, v.owed, ref);
      }
    }
    for (const [key, g] of [...groups].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const what = g.type === 'transfer' ? "the other travellers' share of cash bills" : g.account === IOU ? 'paid by other travellers or from their kitty money' : 'cash spending';
      add({ type: g.type, date: g.date, account: g.account, from: g.from, to: g.to, category: g.category, amount: g.amount, source: 'day|' + key,
        note: `${tag}: ${what} (${g.refs.join(' ')})` });
    }
    let tickedCash = 0;
    for (const x of [...cash].sort((a, b) => a.seq - b.seq)) {
      if (x.kind !== 'counter' && x.kind !== 'atm') continue; // swaps and leftover notes stay inside Travel cash
      const rm = L.cash[x.id].rm;
      if (x.in_main) { tickedCash += rm; continue; }
      add({ type: 'transfer', date: x.date, from: x.account_id ? accts.get(x.account_id) : NOT_RECORDED, to: TRAVEL, amount: rm, source: `C#${x.id}`,
        note: `${tag}: ${fmt(x.amount, x.currency, dd[x.currency])} ${x.kind === 'atm' ? 'from an ATM' : 'bought at a counter'}` });
    }
    for (const x of [...moves].sort((a, b) => a.seq - b.seq)) {
      if (x.traveller_id !== me || x.kind !== 'topup') continue;
      const v = L.kitty_moves[x.id];
      add({ type: 'transfer', date: x.date, from: TRAVEL, to: IOU, amount: v.to_iou, source: `K#${x.id}`, note: `${tag}: kitty top-up that paid back what you owed the kitty` });
      fxLine(v.fx, x.date, `K#${x.id}`, 'difference on paying back the kitty');
    }
    for (const x of [...sets].sort((a, b) => a.seq - b.seq)) {
      const v = L.settlements[x.id], name = (db.travellers.find(r => r.id === x.traveller_id) || {}).name;
      const acct = x.method === 'cash' ? TRAVEL : (x.account_id ? accts.get(x.account_id) : NOT_RECORDED);
      const tr = x.direction === 'in' ? { from: IOU, to: acct } : { from: acct, to: IOU };
      add(Object.assign({ type: 'transfer', date: x.date, amount: v.moved, source: `S#${x.id}`,
        note: `${tag}: ${x.direction === 'in' ? 'received from' : 'paid to'} ${name}, ${fmt(x.amount, L.settle, dd[L.settle])}` }, tr));
      fxLine(v.fx, x.date, `S#${x.id}`, `settling with ${name}`);
    }
    const T = L.totals;
    add({ type: 'expense', date: closing, account: TRAVEL, category: CAT_LEFT, amount: T.leftover, source: 'close|leftover',
      note: `${tag}: notes still in hand and your money left in kitties, at their RM cost` });
    add({ type: 'expense', date: closing, account: TRAVEL, category: CAT_ROUND, amount: T.rounding, source: 'close|rounding', note: `${tag}: sen left over from rounding down cash costs` });
    // checks the main tracker can repeat after importing
    const bal = {};
    const mv = (a, d) => { bal[a] = (bal[a] || 0) + d; };
    for (const l of lines) {
      if (l.type === 'expense') mv(l.account, -l.amount);
      else if (l.type === 'income') mv(l.account, l.amount);
      else { mv(l.from, -l.amount); mv(l.to, l.amount); }
    }
    const isClaim = l => l.type === 'income' && l.kind === KIND_CLAIM; // claim money is not part of the trip cost, so the checks leave it out
    const spent = lines.filter(l => l.type === 'expense').reduce((a, l) => a + l.amount, 0), back = lines.filter(l => l.type === 'income' && !isClaim(l)).reduce((a, l) => a + l.amount, 0);
    const named = new Set(lines.flatMap(l => [l.account, l.from, l.to, l.reimb_received && l.reimb_received.account]).filter(a => a !== undefined));
    return { app: FORMAT, kind: 'main-tracker-file', version: 1, made_at: now(),
      trip: { name: t.name, kind: t.kind, start_date: t.start_date, end_date: t.end_date, created_at: t.created_at, uid: tripKey, closing_date: closing },
      accounts: { travel_cash: TRAVEL, ious: IOU, rm_cash: RMCASH, used: [...named].filter(a => a !== NOT_RECORDED).sort(), not_recorded: lines.some(l => l.from === NOT_RECORDED || l.to === NOT_RECORDED) },
      categories: [...new Set(lines.filter(l => l.type === 'expense').map(l => l.category))].sort(),
      income_kinds: [...new Set(lines.filter(l => l.type === 'income').map(l => l.kind))].sort(),
      checks: { trip_total: T.total, spending_minus_income: spent - back, already_in_main: tickedBills, cash_bought_already_in_main: tickedCash,
        travel_cash_end: bal[TRAVEL] || 0, ious_end: bal[IOU] || 0, still_owed_to_you: T.outstanding,
        claims_reimbursable: lines.reduce((a, l) => a + (l.reimb || 0), 0),
        claims_received: lines.reduce((a, l) => a + (l.reimb_received ? l.reimb_received.amount : 0), 0) + lines.filter(isClaim).reduce((a, l) => a + l.amount, 0) },
      lines };
  }

  /* ---------- Backup files ---------- */
  /* A check value over the trip data, so a damaged or cut short file is noticed before it replaces anything. */
  function crc32(str) {
    const bytes = new TextEncoder().encode(str);
    let c, crc = 0xFFFFFFFF;
    for (let n = 0; n < bytes.length; n++) {
      c = (crc ^ bytes[n]) & 0xFF;
      for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xEDB88320 : c >>> 1;
      crc = (crc >>> 8) ^ c;
    }
    return ((crc ^ 0xFFFFFFFF) >>> 0).toString(16).padStart(8, '0');
  }
  function makeBackup(db) {
    const data = JSON.stringify(db);
    const entries = db.expenses.length + db.cash_in.length + db.settlements.length + db.kitty_moves.length;
    return JSON.stringify({ app: FORMAT, version: VERSION, saved_at: now(), trip_name: db.trip.name, start_date: db.trip.start_date, end_date: db.trip.end_date,
      entries, check: crc32(data), data }, null, 0);
  }
  /* Read a backup file. Returns { db, summary } or throws InputError saying what is wrong with the file. */
  function readBackup(text) {
    let f;
    try { f = JSON.parse(text); } catch (e) { fail('This file is not a trip backup, or it is damaged.'); }
    if (!f || f.app !== FORMAT || typeof f.data !== 'string') fail('This file is not a trip backup from this app.');
    if (typeof f.version !== 'number' || f.version > VERSION) fail('This backup was made by a newer version of the app. Update the page first.');
    if (crc32(f.data) !== f.check) fail('This backup is damaged or incomplete, so it was not loaded.');
    let db;
    try { db = JSON.parse(f.data); } catch (e) { fail('This backup is damaged or incomplete, so it was not loaded.'); }
    if (db && typeof db === 'object') for (const t of NEWER_TABLES) if (db[t] === undefined) db[t] = [];
    if (!db || !db.trip || TABLES.some(t => !Array.isArray(db[t])) || !db.travellers.some(t => t.is_me)) fail('This backup is missing parts of the trip, so it was not loaded.');
    try { upgrade(db); ledger(db); } catch (e) { fail('This backup could not be read, so it was not loaded.'); }
    return { db, summary: { name: db.trip.name, start_date: db.trip.start_date, end_date: db.trip.end_date, status: db.trip.status, saved_at: f.saved_at, entries: f.entries } };
  }

  const api = { KNOWN, TRIP_KINDS, GROUPS, CLAIMS, claimsCsv, DEFAULT_CATEGORIES, splitTotal, ACCOUNT_TYPES, clock, todayStr, now, slug, newTrip, write, state, rates, history, exportCsv, exportMain, makeBackup, readBackup,
    cleanText, vText, crc32, TABLES, InputError, ACTIONS: Object.keys(ACTIONS) };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TripApp = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
