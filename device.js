/* ---------- On this device: storage, trips, backups ----------
   Each trip is kept in this browser's own storage (IndexedDB) on this device only. Nothing is sent anywhere:
   the page's security policy blocks every connection except loading its own files. */
const A = TripApp, VERSION_TEXT = '2.0'; // set by build.py
let IDB = null, TRIPS = [], CUR = null, DBT = null, META = {};
function idb() {
  return IDB || (IDB = new Promise((res, rej) => {
    const r = indexedDB.open('trip-tracker', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
}
async function kvGet(k) {
  const d = await idb();
  return new Promise((res, rej) => { const q = d.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
}
/* Several keys in one transaction: all are saved, or none. */
async function kvSet(pairs) {
  const d = await idb();
  return new Promise((res, rej) => {
    const t = d.transaction('kv', 'readwrite'), s = t.objectStore('kv');
    for (const [k, v] of pairs) v === undefined ? s.delete(k) : s.put(v, k);
    t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('Saving was stopped.'));
  });
}
let asked = false;
async function keepStorage() { // asks the browser not to clear this page's storage when the device is low on space
  if (asked) return; asked = true;
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) { /* not offered on this browser */ }
}
const indexEntry = (id, db) => ({ id, uid: db.trip.uid || null, name: db.trip.name, kind: db.trip.kind, start_date: db.trip.start_date, end_date: db.trip.end_date,
  status: db.trip.status, created_at: db.trip.created_at });
async function boot() {
  TRIPS = (await kvGet('trips')) || [];
  CUR = (await kvGet('current')) || null;
  DBT = CUR ? await kvGet('trip:' + CUR) : null;
  META = CUR ? ((await kvGet('meta:' + CUR)) || {}) : {};
  if (!DBT) { CUR = null; META = {}; }
}
async function saveTrip(nd) {
  DBT = nd;
  META.last_change_at = A.now();
  TRIPS = TRIPS.map(t => t.id === CUR ? indexEntry(CUR, nd) : t);
  await kvSet([['trip:' + CUR, nd], ['meta:' + CUR, META], ['trips', TRIPS]]);
  keepStorage();
}
async function openId(id) {
  const db = await kvGet('trip:' + id);
  if (!db) throw new A.InputError('That trip is no longer on this device.');
  CUR = id; DBT = db; META = (await kvGet('meta:' + id)) || {};
  await kvSet([['current', id]]);
}
function uniqueId(name) {
  const base = A.slug(name); let id = base, k = 1;
  while (TRIPS.some(t => t.id === id)) { k++; id = `${base}-${k}`; }
  return id;
}
const LOCAL = {
  trip_new: async d => {
    const db = A.newTrip(d), id = uniqueId(db.trip.name);
    TRIPS.push(indexEntry(id, db));
    CUR = id; DBT = db; META = { last_change_at: A.now() };
    await kvSet([['trip:' + id, db], ['meta:' + id, META], ['trips', TRIPS], ['current', id]]);
    keepStorage();
  },
  trip_open: async d => openId(String(d.file || '')),
  trip_leave: async () => { CUR = null; DBT = null; META = {}; await kvSet([['current', undefined]]); },
};
/* The page asks for its data the same way it asked the Python server, so the screens did not need to change. */
async function get(u) {
  if (u === '/api/state') {
    if (!CUR) return { no_trip: true, trips: TRIPS.map(t => ({ ...t, file: t.id })), kinds: A.TRIP_KINDS, today: A.todayStr() };
    return Object.assign(A.state(DBT), { meta: META });
  }
  if (u.startsWith('/api/rates')) return A.rates(DBT, decodeURIComponent(u.split('date=')[1] || A.todayStr()));
  throw new Error('Unknown request.');
}
async function post(u, b) {
  const action = u.replace('/api/', '');
  try {
    if (LOCAL[action]) await LOCAL[action](b || {});
    else {
      if (!CUR) throw new A.InputError('Open a trip first.');
      await saveTrip(A.write(DBT, action, b || {}));
      toast('Saved.');
    }
    return true;
  } catch (e) {
    uiAlert(e instanceof A.InputError ? e.message : 'Something went wrong, and nothing was saved. ' + (e && e.message ? e.message : ''));
    return false;
  }
}

/* ---------- Files: backups and CSV ---------- */
/* On a phone the share sheet opens, with Save to Files. On a computer the file downloads. */
async function deliver(name, text, type) {
  const file = new File([text], name, { type });
  if (matchMedia('(pointer:coarse)').matches && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return true; }
    catch (e) { if (e && e.name === 'AbortError') return false; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = name;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  return true;
}
/* One file per day, holding the whole trip so far. A second backup on the same day uses the same name. */
async function backupNow() {
  if (!CUR) return;
  const ok = await deliver(`${CUR}-${A.todayStr()}.json`, A.makeBackup(DBT), 'application/json');
  if (!ok) return;
  Object.assign(META, { last_backup_date: A.todayStr(), last_backup_at: A.now(), backed_change_at: META.last_change_at, backed_log_len: DBT.audit_log.length });
  await kvSet([['meta:' + CUR, META]]);
  load();
}
async function csvNow() { if (CUR) await deliver(`${CUR}-${A.todayStr()}.csv`, A.exportCsv(DBT), 'text/csv'); }
function pickBackup() {
  let i = document.getElementById('bkfile');
  if (!i) { // one hidden file picker kept in the page, which iPhone Safari handles more reliably than a temporary one
    i = document.createElement('input');
    Object.assign(i, { type: 'file', id: 'bkfile', hidden: true });
    document.body.appendChild(i);
  }
  i.value = '';
  i.onchange = async () => {
    const f = i.files && i.files[0];
    if (!f) return;
    let r;
    try { r = A.readBackup(await f.text()); } catch (e) { uiAlert(e instanceof A.InputError ? e.message : 'This file could not be read.'); return; }
    // the same trip: its own id, or for trips from older versions the time it was created
    const s = r.summary, u = r.db.trip.uid, same = TRIPS.find(t => (u && t.uid === u) || ((!u || !t.uid) && t.created_at && t.created_at === r.db.trip.created_at));
    let msg = `Load the backup of ${s.name}${s.start_date ? ' (' + s.start_date + (s.end_date ? ' to ' + s.end_date : '') + ')' : ''}, saved ${String(s.saved_at).replace('T', ' ')}, with ${s.entries} entries?`;
    if (same) {
      const dev = await kvGet('trip:' + same.id);
      msg += ' This replaces the copy of this trip on this device.';
      if (dev && dev.audit_log.length > r.db.audit_log.length)
        msg += ` The copy on this device has ${dev.audit_log.length - r.db.audit_log.length} more changes than this backup, and they will be lost.`;
    }
    if (!await uiConfirm(msg, same ? 'Replace' : 'Load')) return;
    const id = same ? same.id : uniqueId(r.db.trip.name);
    TRIPS = same ? TRIPS.map(t => t.id === id ? indexEntry(id, r.db) : t) : [...TRIPS, indexEntry(id, r.db)];
    const t0 = A.now(), saved = String(s.saved_at || '');
    const meta = { last_change_at: t0, backed_change_at: t0, last_backup_at: saved, last_backup_date: saved.slice(0, 10), backed_log_len: r.db.audit_log.length, loaded_from: f.name }; // it came from a backup, so nothing is unsaved yet
    await kvSet([['trip:' + id, r.db], ['meta:' + id, meta], ['trips', TRIPS], ['current', id]]);
    CUR = id; DBT = r.db; META = meta;
    keepStorage();
    await load(); toast('Loaded ' + s.name + '.');
  };
  i.click();
}
async function removeTrip(id) {
  const t = TRIPS.find(x => x.id === id);
  if (!t) return;
  const typed = await uiPrompt(`This removes ${t.name} from this device only. Backup files are not touched, so make sure you have one. Type the trip name to remove it.`, { required: true, max: 40 });
  if (typed == null) return;
  if (typed.trim() !== t.name) { uiAlert('The name did not match, so nothing was removed.'); return; }
  TRIPS = TRIPS.filter(x => x.id !== id);
  await kvSet([['trip:' + id, undefined], ['meta:' + id, undefined], ['trips', TRIPS]]);
  load();
}
/* Once a day: when there are changes not in a backup and no backup was made today, a reminder shows above the tabs. */
function backupBar() {
  const m = S.meta || {}, today = S.today;
  const unsaved = m.last_change_at && m.last_change_at !== m.backed_change_at;
  const el = document.getElementById('bkbar');
  if (!unsaved || (m.last_backup_date || '') >= today || m.dismissed === today) { el.innerHTML = ''; return; }
  el.innerHTML = `<div class="box warnbox"><b>Back up your entries?</b> <span class="mut">${m.last_backup_date ? 'Changes since your backup on ' + shortDate(m.last_backup_date) : 'This trip has not been backed up yet, and its entries'} are only on this device.</span><div class="row" style="margin:8px 0 0"><button class="go" onclick="backupNow()">Back up</button><button class="x" onclick="laterToday()">Later today</button></div></div>`;
}
/* A quiet card in the top strip: how many changes are not in a backup file yet. Every saved change adds one line to
   the change history, so the count is the lines added since the last backup. */
function backupMark() {
  const n = Math.max((DBT ? DBT.audit_log.length : 0) - ((S.meta || {}).backed_log_len || 0), 0);
  return n ? `<button class="acard warnc" onclick="backupNow()" aria-label="Back up now"><small>Backup</small><b class="warn">${n}</b><small>${n === 1 ? 'change' : 'changes'} not saved</small></button>`
    : '<button class="acard" onclick="tab(\'sum\');document.getElementById(\'bkcard\').scrollIntoView()"><small>Backup</small><b>Up to date</b><small>on this device</small></button>';
}
/* ---------- The file for the main tracker (from a closed trip) ---------- */
function mainBlock() {
  let f;
  try { f = A.exportMain(DBT); } catch (e) { return `<p class="bad note">${esc(e.message)}</p>`; }
  const L = f.lines, c = f.checks, n = t => L.filter(l => l.type === t).length;
  const owed = c.still_owed_to_you, sum = t => L.filter(l => l.type === t).reduce((a, l) => a + l.amount, 0);
  const who = l => l.type === 'transfer' ? `${esc(l.from || 'Not recorded')} to ${esc(l.to || 'Not recorded')}` : esc(l.account) + ' · ' + esc(l.category || l.kind);
  return `<h3>File for your daily tracker</h3>
    <p class="note" style="margin:0 0 8px">${L.length} lines in RM, dated on the spending dates: ${n('expense')} expenses (${rm(sum('expense'))}), ${n('transfer')} transfers and ${n('income')} credits.
    Card and bank charges are one line each. Cash, kitty and friend-paid spending are one line per category per day. Entries marked as already in the daily tracker are left out.</p>
    <div class="cl"><span>Travel cash ends at</span><span>${rm(c.travel_cash_end + c.cash_bought_already_in_main)}</span></div>
    <div class="cl"><span>Trip IOUs ends at</span><span>${owed > 0 ? rm(owed) + ' owed to you' : owed < 0 ? rm(-owed) + ' you owe' : 'RM 0.00, all settled'}</span></div>
    <div class="cl"><span>Accounts it uses</span><span style="text-align:right">${f.accounts.used.map(esc).join(', ')}</span></div>
    ${f.accounts.not_recorded ? '<p class="warn note">Some cash purchases or RM settlements have no account recorded. The import will ask which account paid.</p>' : ''}
    <div class="row" style="margin-top:10px"><button class="go" onclick="mainNow()">Download the file</button></div>
    <details><summary>See every line</summary><div style="margin-top:8px">${L.map(l => `<div class="item"><div><small>${l.date} · ${l.type} · ${who(l)}</small><br>${esc(l.vendor || l.note)}</div><div>${rm(l.amount)}</div></div>`).join('')}</div></details>`;
}
async function mainNow() {
  try { await deliver(`${CUR}-main-tracker.json`, JSON.stringify(A.exportMain(DBT), null, 1), 'application/json'); }
  catch (e) { uiAlert(e instanceof A.InputError ? e.message : 'The file could not be made.'); }
}
async function laterToday() { META.dismissed = A.todayStr(); await kvSet([['meta:' + CUR, META]]); load(); }
if ('serviceWorker' in navigator && (location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname)))
  navigator.serviceWorker.register('sw.js').catch(() => {});
