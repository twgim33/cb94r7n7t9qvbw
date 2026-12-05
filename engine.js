/* Trip expense tracker: the money engine.
   A line-for-line port of the Python version (travel-expenses.py). It holds no data and draws nothing on screen.
   It takes the trip's entries and works out every wallet, rate, debt, kitty and total from them, each time.

   Money is whole minor units (sen for RM, yen for JPY, fils for KWD). Products and divisions use BigInt, so a large
   amount times a large amount never loses a digit, and division rounds down the same way Python's // does, also for
   negative numbers. Nothing here uses decimals. */
(function (root) {
  'use strict';
  const HOME = 'MYR';
  const B = BigInt;

  /* Python style floor division for BigInt: -7 // 2 is -4, not -3. */
  function fdiv(a, b) {
    const q = a / b, r = a % b;
    return (r !== 0n && ((r < 0n) !== (b < 0n))) ? q - 1n : q;
  }
  /* floor(a * b / c), exact. */
  function mulDiv(a, b, c) { return Number(fdiv(B(a) * B(b), B(c))); }
  /* The RM share of part out of whole, rounded down. When part is the whole, it takes everything that is left. */
  function portion(rm, part, whole) { return part === whole ? rm : mulDiv(rm, part, whole); }
  /* A rate is kept as a fraction: n sen for d minor units. floor(rate x m). */
  function floorRate(q, m) { return Number(fdiv(B(q.n) * B(m), B(q.d))); }

  const key = (kind, id) => kind + ':' + id;
  const getOr = (m, k, make) => { if (!m.has(k)) m.set(k, make()); return m.get(k); };

  /* ---------------- The ledger ----------------
     db holds the trip's tables as arrays of rows, with the same names and fields as the Python database:
     trip, travellers, cash_in, expenses, expense_shares, settlements, confirmations, reversals, kitties, kitty_moves.
     Order inside one day: money coming into cash, then currency swaps, then kitty top-ups and returns, then spending,
     then settlements. */
  function ledger(db, upto) {
    const S = db.trip.settle_currency || null;
    const me = db.travellers.find(t => t.is_me).id;
    const rev = new Set(db.reversals.map(r => key(r.kind, r.row_id)));
    const conf = new Map();
    [...db.confirmations].sort((a, b) => a.id - b.id).forEach(r => conf.set(key(r.kind, r.row_id), r.rm_sen)); // the latest one wins
    const cut = d => upto == null || d <= upto;
    const bySeq = (a, b) => a.seq - b.seq;
    const cis = db.cash_in.filter(r => !rev.has(key('cash_in', r.id))).sort(bySeq);
    const exps = db.expenses.filter(r => !rev.has(key('expense', r.id))).sort(bySeq);
    const sets = db.settlements.filter(r => !rev.has(key('settlement', r.id))).sort(bySeq);
    const shares = new Map();
    [...db.expense_shares].sort((a, b) => a.traveller_id - b.traveller_id)
      .forEach(r => getOr(shares, r.expense_id, () => []).push([r.traveller_id, r.share]));
    const kits = new Map(db.kitties.map(k => [k.id, k]));
    const kms = db.kitty_moves.filter(r => !rev.has(key('kitty_move', r.id))).sort(bySeq);

    const ciRm = x => x.kind === 'atm' ? (conf.has(key('cash_in', x.id)) ? conf.get(key('cash_in', x.id)) : x.rm_sen) : x.rm_sen;

    const qall = new Map(); // every confirmed counter or ATM purchase of the trip, used when none is dated on or before a bill
    for (const x of cis) {
      const r = ciRm(x);
      if ((x.kind === 'counter' || x.kind === 'atm') && r != null) { const q = getOr(qall, x.currency, () => [0, 0]); q[0] += x.amount; q[1] += r; }
    }
    const ev = [];
    for (const x of cis) if (cut(x.date)) ev.push([x.date, x.kind === 'swap' ? 1 : 0, x.seq, 'cash', x]);
    for (const x of kms) if (cut(x.date)) ev.push([x.date, 2, x.seq, 'kitty', x]);
    for (const x of exps) if (cut(x.date)) ev.push([x.date, 3, x.seq, 'expense', x]);
    for (const x of sets) if (cut(x.date)) ev.push([x.date, 4, x.seq, 'settle', x]);
    ev.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] - b[1]) || (a[2] - b[2]));

    const W = new Map(), Q = new Map(), P = new Map(), K = new Map();
    let residue = 0, netPaid = 0;
    const residueParts = [], neg = new Map(), over = [], pendItems = [];
    const moves = new Map(); // every change to a traveller's balance, in the settlement currency, so the balance can be shown line by line
    const cashRes = new Map(), expRes = new Map(), setRes = new Map(), kitRes = new Map();

    const wal = cur => getOr(W, cur, () => ({ amt: 0, rm: 0, pending: false }));
    function wIn(cur, amt, rm) {
      const w = wal(cur);
      w.amt += amt;
      if (rm == null) w.pending = true; else w.rm += rm;
    }
    function wOut(cur, amt, date) {
      const w = wal(cur);
      if (w.amt < amt) { // not enough notes: recorded as a problem, the spend has no RM cost
        const b = w.amt - amt, k = cur + ' cash';
        if (!neg.has(k) || b < neg.get(k).b) neg.set(k, { b, date, cur, kitty: false });
        w.amt = b; w.rm = 0;
        return null;
      }
      const cost = w.pending ? null : portion(w.rm, amt, w.amt);
      w.amt -= amt;
      if (cost != null) w.rm -= cost;
      if (w.amt === 0) { // the wallet is empty: sen left over from rounding down go to the rounding line
        if (!w.pending && w.rm) { residue += w.rm; residueParts.push({ currency: cur, date, rm: w.rm }); }
        w.rm = 0; w.pending = false;
      }
      return cost;
    }
    function quoted(cur) {
      if (cur === HOME) return { n: 1, d: 1 };
      // a rate of zero (notes that cost nothing, such as leftovers changed into another currency) is not a rate
      for (const q of [Q.get(cur), qall.get(cur)]) if (q && q[0] > 0 && q[1] > 0) return { n: q[1], d: q[0] };
      return null;
    }
    /* What a traveller owes me (positive) or I owe them (negative), added to their balance in the settlement currency. */
    function debt(tid, cur, amt, rm, x) {
      const p = getOr(P, tid, () => ({ amt: 0, rm: 0, pending: false }));
      let a;
      if (cur === S) a = amt;
      else {
        const rs = S ? quoted(S) : null;
        if (rm == null || rs == null) {
          pendItems.push({ traveller_id: tid, expense_id: x.id, currency: cur, amount: amt,
            why: !S ? 'Choose the settlement currency under Settings.' : rm == null ? 'Its RM is still pending.' : `No ${S} has been bought yet, so it cannot be converted.` });
          return;
        }
        // round half up of |rm| / rate:  floor((2|rm|d + n) / 2n)
        a = Number(fdiv(2n * B(Math.abs(rm)) * B(rs.d) + B(rs.n), 2n * B(rs.n))) * (amt > 0 ? 1 : -1);
      }
      p.amt += a;
      getOr(moves, tid, () => []).push({ kind: 'expense', id: x.id, amt: a });
      if (rm == null) p.pending = true; else p.rm += rm;
    }
    const kit = kid => getOr(K, kid, () => ({ notes: 0, members: new Map(), stake: { amt: 0, rm: 0, pending: false } }));
    function kitNeg(kid, date) {
      const k = K.get(kid);
      if (k.notes < 0) {
        const nk = kits.get(kid).name + ' kitty';
        if (!neg.has(nk) || k.notes < neg.get(nk).b) neg.set(nk, { b: k.notes, date, cur: kits.get(kid).currency, kitty: true });
      }
    }
    /* My top-up into a kitty. If I owed the kitty, it first clears that, and the RM difference goes to the trip. */
    let lastToIou = 0;
    function stakeIn(s, a, c) {
      let fx = 0;
      lastToIou = 0;
      if (s.amt < 0) {
        const part = Math.min(a, -s.amt);
        const booked = s.pending ? null : portion(s.rm, part, -s.amt);
        const cpart = c == null ? null : portion(c, part, a);
        fx = booked == null || cpart == null ? null : cpart + booked;
        lastToIou = cpart;
        s.amt += part;
        if (booked != null) s.rm -= booked;
        if (s.amt === 0) { s.rm = 0; s.pending = false; }
        a -= part;
        if (c != null) c -= cpart;
      }
      if (a) {
        s.amt += a;
        if (c == null) s.pending = true; else s.rm += c;
      }
      return fx;
    }
    /* My share of a kitty spend: my own money in the kitty at its average RM. Beyond that the others' money paid for me,
       so I owe the kitty, valued at the quoted rate. */
    let lastSplit = null; // for the main tracker export: the part paid from my own kitty money, and the part owed to the others
    function stakeSpend(s, share, cur) {
      if (s.amt >= share) {
        const cost = s.pending ? null : portion(s.rm, share, s.amt);
        s.amt -= share;
        if (cost != null) s.rm -= cost;
        if (s.amt === 0) { s.rm = 0; s.pending = false; }
        lastSplit = { from_stake: cost, owed: 0 };
        return cost;
      }
      const pos = Math.max(s.amt, 0);
      let costPos = 0;
      if (pos) { costPos = s.pending ? null : s.rm; s.amt = 0; s.rm = 0; s.pending = false; }
      const excess = share - pos, q = quoted(cur);
      const exRm = q == null ? null : floorRate(q, excess);
      s.amt -= excess;
      if (exRm == null) s.pending = true; else s.rm -= exRm;
      lastSplit = { from_stake: costPos, owed: exRm };
      return costPos == null || exRm == null ? null : costPos + exRm;
    }

    for (const [date, , , kind, x] of ev) {
      if (kind === 'kitty') {
        const kid = x.kitty_id, tid = x.traveller_id, a = x.amount, k = kit(kid), cur = kits.get(kid).currency;
        if (x.kind === 'topup') {
          k.notes += a;
          k.members.set(tid, (k.members.get(tid) || 0) + a);
          if (tid === me) { const c = wOut(cur, a, date); const fx = stakeIn(k.stake, a, c); kitRes.set(x.id, { rm: c, fx, over: false, to_iou: lastToIou }); }
          else kitRes.set(x.id, { rm: null, fx: 0, over: false, to_iou: 0 });
        } else {
          if ((k.members.get(tid) || 0) < a || k.notes < a) {
            over.push(['kitty', x.id]);
            kitRes.set(x.id, { rm: null, fx: 0, over: true });
            continue;
          }
          k.notes -= a;
          k.members.set(tid, k.members.get(tid) - a);
          let rmp = null;
          if (tid === me) {
            const s = k.stake;
            rmp = s.pending ? null : portion(s.rm, a, s.amt);
            s.amt -= a;
            if (rmp != null) s.rm -= rmp;
            if (s.amt === 0) { s.rm = 0; s.pending = false; }
            wIn(cur, a, rmp);
          }
          kitRes.set(x.id, { rm: rmp, fx: 0, over: false, to_iou: 0 });
        }
        continue;
      }
      if (kind === 'cash') {
        const cur = x.currency, amt = x.amount;
        let rm;
        if (x.kind === 'swap') {
          rm = wOut(x.from_currency, x.from_amount, date);
          wIn(cur, amt, rm);
          if (rm != null) { const q = getOr(Q, cur, () => [0, 0]); q[0] += amt; q[1] += rm; }
        } else {
          rm = ciRm(x);
          wIn(cur, amt, rm);
          if ((x.kind === 'counter' || x.kind === 'atm') && rm != null) {
            const q = getOr(Q, cur, () => [0, 0]); q[0] += amt; q[1] += rm;
            netPaid += rm;
          }
        }
        cashRes.set(x.id, { rm: rm == null ? null : rm, pending: rm == null });
      } else if (kind === 'expense') {
        const cur = x.currency, amt = x.amount;
        const sh = shares.get(x.id) || [[me, amt]];
        const mineE = sh.filter(s => s[0] === me);
        const mine = mineE.length ? mineE[mineE.length - 1][1] : 0;
        const payer = x.pay === 'other' ? x.payer_id : me;
        if (x.pay === 'kitty') {
          const k = kit(x.kitty_id);
          k.notes -= amt;
          for (const [t, s] of sh) k.members.set(t, (k.members.get(t) || 0) - s);
          kitNeg(x.kitty_id, date);
          lastSplit = { from_stake: 0, owed: 0 };
          const myRm = mine ? stakeSpend(k.stake, mine, cur) : 0;
          expRes.set(x.id, { bill_rm: null, my_rm: myRm, mine, pending: myRm == null, from_stake: lastSplit.from_stake, owed: lastSplit.owed });
          continue;
        }
        let bill;
        if (x.pay === 'cash') bill = cur === HOME ? amt : wOut(cur, amt, date);
        else if (x.pay === 'account') bill = cur === HOME ? amt : (conf.has(key('expense', x.id)) ? conf.get(key('expense', x.id)) : null);
        else bill = null;
        if (x.pay === 'account' || (x.pay === 'cash' && cur === HOME)) netPaid += bill || 0;
        let myRm;
        if (payer === me) {
          if (bill == null) {
            myRm = null;
            for (const [t, s] of sh) if (t !== me) debt(t, cur, s, null, x);
          } else {
            myRm = bill;
            for (const [t, s] of sh) if (t !== me) { const r = mulDiv(bill, s, amt); myRm -= r; debt(t, cur, s, r, x); }
          }
        } else {
          const r = quoted(cur);
          myRm = !mine ? 0 : (r == null ? null : floorRate(r, mine));
          if (mine) debt(payer, cur, -mine, myRm == null ? null : -myRm, x);
        }
        expRes.set(x.id, { bill_rm: bill, my_rm: myRm, mine, pending: myRm == null || (payer === me && bill == null) });
      } else {
        const tid = x.traveller_id, a = x.amount;
        const p = getOr(P, tid, () => ({ amt: 0, rm: 0, pending: false }));
        const inn = x.direction === 'in';
        const sg = inn ? -1 : 1; // receiving lowers what they owe me, paying lowers what I owe them
        // the part that clears an existing balance, and any rest that opens a balance the other way
        const part = p.amt * sg < 0 ? Math.min(a, Math.abs(p.amt)) : 0;
        const rest = a - part;
        const booked = !part ? 0 : (p.pending ? null : portion(p.rm, part, Math.abs(p.amt)));
        p.amt += sg * part;
        if (booked) p.rm -= booked;
        if (p.amt === 0) { p.rm = 0; p.pending = false; }
        let fx, flow, moved;
        if (x.method === 'cash') {
          if (inn) {
            const q = quoted(S);
            const restRm = !rest ? 0 : (q == null ? null : floorRate(q, rest));
            moved = booked == null || restRm == null ? null : booked + restRm;
            wIn(S, a, moved);
            fx = booked == null ? null : 0;
            flow = restRm;
          } else {
            const cost = wOut(S, a, date);
            moved = cost;
            const cpart = cost == null ? null : portion(cost, part, a);
            fx = cpart == null || booked == null ? null : cpart + booked;
            flow = cost == null ? null : cost - cpart;
          }
        } else {
          const rmv = x.rm_sen;
          moved = rmv;
          netPaid += inn ? -rmv : rmv;
          const rpart = portion(rmv, part, a);
          fx = booked == null ? null : (inn ? booked - rpart : rpart + booked);
          flow = rmv - rpart;
        }
        if (rest) { // paid more than was owed: the difference is now owed the other way, at the RM it actually moved
          p.amt += sg * rest;
          if (flow == null) p.pending = true; else p.rm += inn ? -flow : flow;
        }
        setRes.set(x.id, { booked, fx, over: false, moved });
        getOr(moves, tid, () => []).push({ kind: 'settlement', id: x.id, amt: sg * a });
      }
    }

    const sum = (arr, f) => arr.reduce((t, v) => t + f(v), 0);
    const myConf = sum([...expRes.values()].filter(v => v.my_rm != null), v => v.my_rm);
    const fxConf = sum([...setRes.values()].filter(v => v.fx != null), v => v.fx) + sum([...kitRes.values()].filter(v => v.fx != null), v => v.fx);
    const stakes = [...K.values()].map(k => k.stake).filter(s => !s.pending);
    const kitLeft = sum(stakes.filter(s => s.amt > 0), s => s.rm);
    const kitOwed = sum(stakes.filter(s => s.amt < 0), s => s.rm);
    const left = {};
    for (const [k, w] of W) if (w.amt !== 0 || w.pending) left[k] = { ...w };
    const leftRm = sum([...W.values()].filter(w => !w.pending && w.amt > 0), w => w.rm) + kitLeft;
    const pendExp = [...expRes].filter(([, v]) => v.pending).map(([i]) => i);
    const pendCash = [...cashRes].filter(([, v]) => v.pending).map(([i]) => i);
    const pendSet = [...setRes].filter(([, v]) => v.fx == null && !v.over).map(([i]) => i);
    const pendForeign = {};
    for (const x of exps) {
      const v = expRes.get(x.id);
      if (v && v.my_rm == null && v.mine) pendForeign[x.currency] = (pendForeign[x.currency] || 0) + v.mine;
    }
    const pendKit = [...kitRes].filter(([, v]) => v.fx == null).map(([i]) => i);
    const nPending = pendExp.length + pendCash.length + pendSet.length + pendItems.length + pendKit.length
      + [...W.values()].filter(w => w.pending && w.amt > 0).length
      + [...K.values()].filter(k => k.stake.pending && k.stake.amt).length;
    const obj = m => Object.fromEntries(m);
    return {
      settle: S, me, wallets: left,
      quoted: Object.fromEntries([...Q].map(([k, v]) => [k, { amt: v[0], rm: v[1] }])),
      expenses: obj(expRes), cash: obj(cashRes), settlements: obj(setRes), kitty_moves: obj(kitRes),
      kitties: Object.fromEntries([...K].map(([kid, k]) => [kid, { notes: k.notes, members: obj(k.members), stake: k.stake }])),
      pools: obj(P), pool_moves: obj(moves), pend_items: pendItems, neg: obj(neg), over, residue_parts: residueParts,
      totals: { spend: myConf, fx: fxConf, leftover: leftRm, rounding: residue, total: myConf + fxConf + leftRm + residue, net_paid: netPaid,
        outstanding: sum([...P.values()].filter(p => !p.pending), p => p.rm) + kitOwed },
      pending: { count: nPending, expenses: pendExp, cash: pendCash, settlements: pendSet, foreign: pendForeign },
    };
  }

  /* ---------------- Formatting and the guard ---------------- */
  function fmt(minor, cur, dec) {
    const neg = minor < 0, s = String(Math.abs(minor)).padStart(dec + 1, '0');
    const ip = s.slice(0, s.length - dec) || '0', fp = dec ? s.slice(s.length - dec) : '';
    return (neg ? '-' : '') + cur + ' ' + ip.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (dec ? '.' + fp : '');
  }

  /* Returns the reason a change must be refused, or null. before and after are ledgers without and with the change.
     A change is refused when it leaves a cash wallet or a kitty below zero on any day (or further below than before),
     or makes a kitty return more than that person's balance or the notes in the kitty. */
  function guard(before, after, decs) {
    for (const [k, n] of Object.entries(after.neg)) {
      if (!(k in before.neg) || n.b < before.neg[k].b) {
        const amt = fmt(n.b, n.cur, decs[n.cur] != null ? decs[n.cur] : 2);
        if (n.kitty) return `This would leave the ${k} below zero on ${n.date} (${amt}). Record a top-up first, dated on or before ${n.date}.`;
        return `This would leave your ${k} below zero on ${n.date} (${amt}). Record buying ${n.cur} first, dated on or before ${n.date}.`;
      }
    }
    const was = new Set(before.over.map(x => Array.isArray(x) ? x.join(':') : String(x)));
    if (after.over.some(x => !was.has(Array.isArray(x) ? x.join(':') : String(x))))
      return "That return would then be more than the person's kitty balance, or more than the notes in the kitty on that day.";
    return null;
  }

  /* ---------------- Reading amounts and splits ---------------- */
  class InputError extends Error {}
  const fail = m => { throw new InputError(m); };

  /* An amount typed in normal units, returned as whole minor units. 12.50 with 2 decimals gives 1250. */
  function parseMinor(x, dec, label = 'The amount', allowZero = false) {
    if (x == null || typeof x === 'boolean' || (typeof x === 'string' && !x.trim())) fail(`${label} is required.`);
    const s = String(x).trim().replace(/,/g, '');
    const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(s);
    if (!m || !(m[2] + (m[3] || '')).length) fail(`${label} must be a number.`);
    const ip = m[2].replace(/^0+/, ''), fpAll = m[3] || '', fp = fpAll.replace(/0+$/, '');
    const zero = !ip && !fp;
    if (m[1] === '-' && !zero) fail(`${label} cannot be negative.`);
    if (ip.length > 9 || (ip.length === 9 && (ip > '999999999' || (ip === '999999999' && fp)))) fail(`${label} is too large.`);
    if (fp.length > dec) fail(dec === 0 ? `${label} must be a whole number for this currency.` : `${label} can have at most ${dec} decimal places.`);
    const minor = Number(B(ip || '0') * 10n ** B(dec) + B((fp + '0'.repeat(dec)).slice(0, dec) || '0'));
    if (minor === 0 && !allowZero) fail(`${label} must be above zero.`);
    return minor;
  }

  function parseId(x, label) {
    const s = String(x).trim();
    if (!/^[+-]?\d+$/.test(s)) fail(`Pick ${label}.`);
    const v = Number(s);
    if (v <= 0) fail(`Pick ${label}.`);
    return v;
  }

  /* A split (equal, by amount or by percentage) as whole minor units per traveller.
     Units left over from rounding go to whoever paid, or to the first person listed if the payer is not in the bill. */
  function buildShares(split, amt, payer, me, dec, known) {
    if (!split) return [[me, amt]];
    if (typeof split !== 'object' || !Array.isArray(split.items) || !split.items.length) fail('Pick who shares this bill.');
    const mode = split.mode, ids = [], vals = new Map();
    for (const it of split.items) {
      if (!it || typeof it !== 'object' || Array.isArray(it)) fail('The split is not valid.');
      const tid = parseId(it.traveller_id, 'a traveller');
      if (!known.has(tid) || vals.has(tid)) fail('Each traveller can appear once, and must be in the travellers list.');
      ids.push(tid);
      vals.set(tid, it.value);
    }
    const gets = ids.includes(payer) ? payer : ids[0];
    const out = new Map();
    if (mode === 'equal') {
      const base = Math.floor(amt / ids.length);
      ids.forEach(i => out.set(i, base));
      out.set(gets, out.get(gets) + amt - base * ids.length);
    } else if (mode === 'percent') {
      const hund = new Map(); // percentages in hundredths, so 12.5% is 1250
      for (const i of ids) {
        const s = String(vals.get(i)).trim();
        const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(s);
        if (!m || !(m[2] + (m[3] || '')).length) fail('Each percentage must be a number.');
        const fp = (m[3] || '').replace(/0+$/, '');
        const zero = !m[2].replace(/^0+/, '') && !fp;
        if ((m[1] === '-' && !zero) || fp.length > 2) fail('Each percentage must be zero or more, with at most two decimals.');
        hund.set(i, Number(m[2] || '0') * 100 + Number((fp + '00').slice(0, 2)));
      }
      if ([...hund.values()].reduce((a, b) => a + b, 0) !== 10000) fail('The percentages must add up to 100.');
      ids.forEach(i => out.set(i, mulDiv(amt, hund.get(i), 10000)));
      out.set(gets, out.get(gets) + amt - [...out.values()].reduce((a, b) => a + b, 0));
    } else if (mode === 'amount') {
      ids.forEach(i => out.set(i, parseMinor(vals.get(i), dec, 'Each split amount', true)));
      if ([...out.values()].reduce((a, b) => a + b, 0) !== amt) fail('The split amounts must add up to the bill.');
    } else fail('Choose how to split the bill.');
    const res = [...out].filter(([, v]) => v > 0);
    if (!res.length) fail('At least one person must have a share above zero.');
    return res;
  }

  /* A kitty spend, shared equally by the members ticked. Units that do not divide go one each to the first members,
     in the kitty's member order. memberIds is that order. */
  function kittyShares(kitty, memberIds, members, amt) {
    if (!Array.isArray(members) || !members.length) fail('Tick at least one member who shares this spend.');
    const pick = [];
    for (const m0 of members) {
      const m = parseId(m0, 'a member');
      if (!memberIds.includes(m) || pick.includes(m)) fail(`Each person can be ticked once, and must be a member of the ${kitty.name} kitty.`);
      pick.push(m);
    }
    pick.sort((a, b) => memberIds.indexOf(a) - memberIds.indexOf(b));
    const base = Math.floor(amt / pick.length), extra = amt - base * pick.length;
    return pick.map((t, n) => [t, base + (n < extra ? 1 : 0)]).filter(([, v]) => v > 0);
  }

  const api = { HOME, ledger, guard, fmt, parseMinor, buildShares, kittyShares, portion, InputError };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TripEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
