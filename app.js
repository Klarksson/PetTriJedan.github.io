'use strict';
/* Workout tracker. The Google Sheet is the source of truth for the plan;
   this app reads it, lets you tick sets off, and writes them to the Log tab. */

/* ---------- helpers ---------- */
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = v => (v === '' || v == null || isNaN(+v)) ? null : +v;
const fmt = n => (n == null || isNaN(n)) ? '–' : String(+(+n).toFixed(2));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const pad = n => String(n).padStart(2, '0');
const isoToday = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const fmtDate = iso => new Date(iso + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const fmtShort = iso => new Date(iso + 'T12:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const est = (w, r) => Math.round((r <= 1 ? w : w * (1 + r / 30)) / 2.5) * 2.5;   // Epley, nearest 2.5 kg
const CHECK = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#0E0F11" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const MINUS = '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M5 12h14"/></svg>';
const PLUS = '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';

const K = { cfg: 'wt.cfg', data: 'wt.data', queue: 'wt.queue', synced: 'wt.synced', mode: 'wt.mode', demoLog: 'wt.demoLog' };
const load = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } };

/* ---------- state ---------- */
const S = {
  cfg: load(K.cfg, null),
  demo: load(K.mode, null) === 'demo',
  data: load(K.data, null),               // { settings, plan[], log[] } normalised
  queue: load(K.queue, { add: [], remove: [] }),
  synced: load(K.synced, null),
  tab: 'today', day: null, lift: null, sheet: null,
  syncing: false, error: null, setupError: null, rest: null
};

/* ---------- normalising what the script sends ---------- */
const normPlan = r => ({
  week: +r['Week'], day: +r['Day'], dayName: String(r['Day name'] || ''), order: +r['Order'],
  tier: String(r['Tier'] || ''), type: String(r['Type'] || ''), exercise: String(r['Exercise'] || ''),
  implement: String(r['Implement'] || ''), sets: Math.max(1, +r['Sets'] || 1), reps: num(r['Reps']),
  load: num(r['Load']), unit: String(r['Unit'] || 'kg'),
  amrap: r['AMRAP'] === true || String(r['AMRAP']).toUpperCase() === 'TRUE'
});
const normLog = r => ({
  id: String(r['ID']), date: String(r['Date'] || '').slice(0, 10), cycle: +r['Cycle'], week: +r['Week'], day: +r['Day'],
  exercise: String(r['Exercise']), tier: String(r['Tier']), set: +r['Set'],
  weight: num(r['Weight (kg)']), reps: num(r['Reps']), feel: String(r['Feel'] || ''),
  planned: num(r['Planned (kg)']), target: num(r['Target reps'])
});

/* ---------- plan + log lookups ---------- */
const settings = () => S.data.settings;
const cycleNo = () => +settings().cycle || 1;
const weekNo = () => +settings().week || 1;
const planOf = (week, day) => S.data.plan.filter(r => r.week === week && r.day === day).sort((a, b) => a.order - b.order);
const rowId = r => `${r.week}-${r.day}-${r.order}`;
const planById = id => S.data.plan.find(r => rowId(r) === id);
const setKey = (c, w, d, tier, ex, set) => `${c}|${w}|${d}|${tier}|${ex}|${set}`;
const curLog = () => {
  const rm = new Set(S.queue.remove);
  return S.data.log.filter(l => !rm.has(l.id)).concat(S.queue.add);
};
let _idx = null;
const logIdx = () => _idx || (_idx = new Map(curLog().map(l => [setKey(l.cycle, l.week, l.day, l.tier, l.exercise, l.set), l])));
const logged = (r, set, cycle = cycleNo()) => logIdx().get(setKey(cycle, r.week, r.day, r.tier, r.exercise, set));
// every set in a day's plan: { row, set }
function setsOfDay(week, day) {
  const out = []; let m = 0;
  for (const r of planOf(week, day)) {
    if (r.tier === 'Main') out.push({ row: r, set: ++m });
    else for (let j = 1; j <= r.sets; j++) out.push({ row: r, set: j });
  }
  return out;
}
const dayDone = (week, day, cycle = cycleNo()) => { const s = setsOfDay(week, day); return s.length > 0 && s.every(x => logged(x.row, x.set, cycle)); };
const isAmrap = l => {
  if (l.tier !== 'Main') return false;
  const mains = planOf(l.week, l.day).filter(r => r.tier === 'Main' && r.exercise === l.exercise);
  return !!(mains[l.set - 1] && mains[l.set - 1].amrap);
};

/* ---------- talking to the sheet ---------- */
const withToken = () => S.cfg.url + (S.cfg.url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(S.cfg.token);
async function fetchAll() {
  const r = await fetch(withToken(), { redirect: 'follow' });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || 'Sheet refused the request');
  return j;
}
async function post(body) {
  const r = await fetch(S.cfg.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ token: S.cfg.token, ...body }), redirect: 'follow' });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || 'Sheet refused the request');
  return j;
}
const persistQueue = () => save(K.queue, S.queue);
const pending = () => S.queue.add.length + S.queue.remove.length;

// Send queued sets to the Log tab (no re-download).
async function flush() {
  if (!pending()) return;
  const add = S.queue.add.slice(), remove = S.queue.remove.slice();
  if (S.demo) {
    S.data.log = curLog(); S.queue = { add: [], remove: [] }; _idx = null;
    save(K.demoLog, S.data.log); persistQueue(); return;
  }
  await post({ add, remove });
  const sentAdd = new Set(add.map(a => a.id)), sentRem = new Set(remove);
  S.data.log = S.data.log.filter(l => !sentRem.has(l.id)).concat(add);
  S.queue.add = S.queue.add.filter(a => !sentAdd.has(a.id));
  S.queue.remove = S.queue.remove.filter(id => !sentRem.has(id));
  _idx = null; persistQueue(); save(K.data, S.data);
}
// Full sync: upload anything pending, then pull the latest plan, settings and log.
async function sync(quiet) {
  if (S.syncing) return;
  S.syncing = true; S.error = null; if (!quiet) render();
  try {
    await flush();
    if (!S.demo) {
      const j = await fetchAll();
      S.data = { settings: j.settings, plan: j.plan.map(normPlan), log: j.log.map(normLog), at: Date.now() };
      _idx = null; save(K.data, S.data);
    }
    S.synced = Date.now(); save(K.synced, S.synced);
  } catch (e) {
    S.error = (navigator.onLine === false ? 'No signal. ' : '') + (e && e.message ? e.message : 'Could not reach the sheet') + (pending() ? ` ${pending()} set(s) are saved on this phone and will upload later.` : '');
  }
  S.syncing = false; render();
}
let flushTimer = null;
const scheduleFlush = () => { clearTimeout(flushTimer); flushTimer = setTimeout(() => { flush().then(() => { S.synced = Date.now(); save(K.synced, S.synced); render(); }).catch(() => { render(); }); }, 1500); };

/* ---------- logging a set ---------- */
function addLog(row, setNo, over = {}) {
  const e = {
    id: uid(), date: isoToday(), cycle: cycleNo(), week: row.week, day: row.day, exercise: row.exercise, tier: row.tier, set: setNo,
    weight: over.weight ?? row.load, reps: over.reps ?? row.reps, feel: over.feel || '', planned: row.load, target: row.reps
  };
  S.queue.add.push(e); _idx = null; persistQueue(); startRest(row); scheduleFlush();
}
function removeLog(entry) {
  const i = S.queue.add.findIndex(x => x.id === entry.id);
  if (i >= 0) S.queue.add.splice(i, 1); else S.queue.remove.push(entry.id);
  _idx = null; persistQueue(); scheduleFlush();
}

/* ---------- rest timer ---------- */
let restTick = null;
function startRest(row) {
  const secs = row.tier === 'Main' ? 180 : 90;
  S.rest = { end: Date.now() + secs * 1000 };
  clearInterval(restTick); restTick = setInterval(paintRest, 250); paintRest();
}
function paintRest() {
  const el = $('#rest');
  if (!S.rest) { el.hidden = true; clearInterval(restTick); return; }
  const left = Math.max(0, Math.ceil((S.rest.end - Date.now()) / 1000));
  el.hidden = false;
  el.innerHTML = `<span class="lbl">${left ? 'Rest' : 'Rest over'}</span><span class="time">${Math.floor(left / 60)}:${pad(left % 60)}</span><button data-act="skiprest">${left ? 'Skip' : 'Done'}</button>`;
}

/* ---------- views ---------- */
const WD = { pon: 1, uto: 2, sre: 3, cet: 4, 'čet': 4, pet: 5, sub: 6, ned: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 0 };
function defaultDay(days) {
  const today = new Date().getDay();
  let best = days[0], bestD = 99;
  for (const d of days) {
    const wd = WD[(planOf(weekNo(), d)[0]?.dayName || '').slice(0, 3).toLowerCase()];
    if (wd == null) continue;
    const delta = (wd - today + 7) % 7;
    if (delta < bestD) { bestD = delta; best = d; }
  }
  return best;
}

function viewSetup() {
  return `<div class="setup"><h1 class="t">Connect your sheet</h1>
  <p class="mu" style="margin:0;line-height:22px">Paste the web app address and the token from your Apps Script. They stay on this phone only.</p>
  <label>Web app URL<input id="cfg-url" type="url" inputmode="url" autocomplete="off" placeholder="https://script.google.com/macros/s/…/exec" value="${esc(S.cfg?.url || '')}"></label>
  <label>Token<input id="cfg-token" type="password" autocomplete="off" placeholder="the TOKEN from Code.gs"></label>
  ${S.setupError ? `<div class="err">${esc(S.setupError)}</div>` : ''}
  <button class="btn full" data-act="connect" style="height:52px"${S.syncing ? ' disabled' : ''}>${S.syncing ? 'Connecting…' : 'Connect'}</button>
  <button class="link" data-act="demo">Try it with demo data first</button></div>`;
}

function viewToday() {
  const { plan } = S.data, week = weekNo(), cycle = cycleNo();
  const weeks = Math.max(...plan.map(r => r.week));
  const days = [...new Set(plan.filter(r => r.week === week).map(r => r.day))].sort((a, b) => a - b);
  if (!days.length) return `<div class="empty">There are no plan rows for week ${week}.<br>Check the Week cell on the Settings tab.</div>`;
  if (S.day == null || !days.includes(S.day)) S.day = defaultDay(days);
  const rows = planOf(week, S.day);
  const mains = rows.filter(r => r.tier === 'Main'), acc = rows.filter(r => r.tier !== 'Main');
  const title = mains[0]?.exercise || rows[0]?.exercise || '';
  const lift = settings().lifts.find(l => l.name.toLowerCase() === title.toLowerCase());

  const pills = days.map(d => {
    const r0 = planOf(week, d), main = r0.find(r => r.tier === 'Main') || r0[0];
    return `<button class="day${d === S.day ? ' on' : ''}${dayDone(week, d) ? ' done' : ''}" data-act="day" data-day="${d}" aria-pressed="${d === S.day}"><span>${esc((r0[0]?.dayName || '').slice(0, 3).toUpperCase())}${dayDone(week, d) ? ' ✓' : ''}</span><b>${esc(main?.exercise || '')}</b></button>`;
  }).join('');

  const mainRows = mains.map((r, i) => {
    const k = i + 1, e = logged(r, k);
    const w = e ? e.weight : r.load, reps = e ? e.reps : r.reps;
    return `<div class="set${r.amrap ? ' amrap' : ''}">
      <button class="tick" data-act="tick" data-row="${rowId(r)}" data-set="${k}" aria-pressed="${!!e}" aria-label="Set ${k}${r.amrap ? ' (AMRAP)' : ''}${e ? ', done' : ''}"><span class="dot${e ? ' on' : ''}">${e ? CHECK : ''}</span></button>
      <div class="grow"><div class="sm ${r.amrap && !e ? 'lab-ac' : 'mu'}">Set ${k}${r.amrap ? ' · AMRAP' : ''}</div><div class="big">${fmt(w)} <span class="unit">kg</span></div></div>
      <div class="reps">× ${fmt(reps)}${r.amrap && !e ? '+' : ''}</div>
      ${r.amrap ? `<button class="btn wide" data-act="open" data-row="${rowId(r)}" data-set="${k}">${e ? 'Edit reps' : 'Log reps'}</button>` : ''}
    </div>`;
  }).join('');
  const summary = mains.map(r => fmt(r.reps) + (r.amrap ? '+' : '')).join(' / ');

  const maxSets = Math.max(2, ...acc.map(r => r.sets));
  const accRows = acc.map(r => {
    let dots = '', next = null;
    for (let j = 1; j <= r.sets; j++) {
      const e = logged(r, j);
      if (!e && next == null) next = j;
      dots += `<button class="tick s" data-act="tick" data-row="${rowId(r)}" data-set="${j}" aria-pressed="${!!e}" aria-label="${esc(r.exercise)} set ${j}${e ? ', done' : ''}"><span class="dot s${e ? ' on' : ''}">${e ? CHECK.replace('width="16" height="16"', 'width="12" height="12"') : ''}</span></button>`;
    }
    const load = r.load == null ? '–' : `${fmt(r.load)} ${esc(r.unit)}`;
    return `<div class="arow"><div class="dots" style="width:${maxSets * 30}px">${dots}</div>
      <button class="aname" data-act="open" data-row="${rowId(r)}" data-set="${next ?? r.sets}"><span class="an">${esc(r.exercise)}</span><span class="mu sm">${r.sets} × ${fmt(r.reps)}${r.implement ? ' · ' + esc(r.implement) : ''}</span></button>
      <div class="aload">${load}</div></div>`;
  }).join('');

  return `<header class="hdr"><div><div class="eyebrow">${esc(rows[0]?.dayName || '')} · Week ${week} of ${weeks}</div><h1>${esc(title)}</h1></div>
    ${lift && lift.trainingMax != null ? `<div class="tm">Training max<b>${fmt(lift.trainingMax)} kg</b></div>` : ''}</header>
    ${pending() ? `<span class="pill">${pending()} waiting to upload</span>` : ''}
    <div class="days" style="--n:${days.length}">${pills}</div>
    ${mains.length ? `<section class="card"><div class="ch"><h2>Main sets</h2><span class="mu sm">${esc(summary)}</span></div>${mainRows}</section>` : ''}
    ${acc.length ? `<section class="card"><div class="ch"><h2>Accessories</h2><span class="mu sm">Sets × reps</span></div>${accRows}</section>` : ''}`;
}

function amrapPoints(lift) {
  return curLog().filter(l => l.tier === 'Main' && l.exercise.toLowerCase() === lift.toLowerCase() && l.weight > 0 && l.reps > 0 && isAmrap(l))
    .sort((a, b) => a.date.localeCompare(b.date) || a.cycle - b.cycle || a.week - b.week)
    .map(l => ({ ...l, est: est(l.weight, l.reps) }));
}
function chartSvg(pts, tm) {
  const W = 326, H = 176, L = 34, R = 316, T = 22, B = 146;
  const vals = pts.map(p => p.est).concat(tm != null ? [tm] : []);
  const lo = Math.floor((Math.min(...vals) - 5) / 10) * 10, hi = Math.ceil((Math.max(...vals) + 5) / 10) * 10;
  const y = v => T + (hi - v) / (hi - lo) * (B - T);
  const x = i => pts.length === 1 ? (L + R) / 2 : L + 18 + i * ((R - L - 36) / (pts.length - 1));
  const grid = [lo, (lo + hi) / 2, hi].map(v => `<line x1="${L}" y1="${y(v)}" x2="${R}" y2="${y(v)}" stroke="#2B2F34"/><text x="0" y="${y(v) + 4}" font-size="11" fill="#A3A9B0">${fmt(v)}</text>`).join('');
  const tmLine = tm != null ? `<line x1="${L}" y1="${y(tm)}" x2="${R}" y2="${y(tm)}" stroke="#FF8A3D" stroke-width="1.5" stroke-dasharray="5 5"/><text x="${R}" y="${y(tm) - 6}" font-size="11" fill="#FFB88A" text-anchor="end">Training max ${fmt(tm)}</text>` : '';
  const line = pts.length > 1 ? `<polyline points="${pts.map((p, i) => `${x(i)},${y(p.est)}`).join(' ')}" fill="none" stroke="#F2F0EA" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>` : '';
  const dots = pts.map((p, i) => `<circle cx="${x(i)}" cy="${y(p.est)}" r="${i === pts.length - 1 ? 6 : 5}" fill="${i === pts.length - 1 ? '#FF8A3D' : '#F2F0EA'}" stroke="#17191C" stroke-width="2"/>`).join('');
  const step = Math.ceil(pts.length / 5);
  const xl = pts.map((p, i) => (i % step === 0 || i === pts.length - 1) ? `<text x="${x(i)}" y="${H - 8}" font-size="11" fill="#A3A9B0" text-anchor="middle">${esc(fmtShort(p.date))}</text>` : '').join('');
  const label = `Estimated max by date: ${pts.map(p => `${fmtShort(p.date)} ${fmt(p.est)} kg`).join(', ')}`;
  return `<svg width="100%" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}">${grid}${tmLine}${line}${dots}${xl}</svg>`;
}
function viewProgress() {
  const lifts = settings().lifts.map(l => l.name);
  if (!lifts.includes(S.lift)) S.lift = lifts[0];
  const lift = settings().lifts.find(l => l.name === S.lift);
  const pts = amrapPoints(S.lift);
  const last = pts[pts.length - 1], prev = pts[pts.length - 2];
  const best = pts.reduce((b, p) => (!b || p.est > b.est || (p.est === b.est && p.reps > b.reps)) ? p : b, null);
  const cyc = cycleNo(), weeks = [...new Set(S.data.plan.map(r => r.week))], days = [...new Set(S.data.plan.map(r => r.day))];
  let total = 0, done = 0;
  for (const w of weeks) for (const d of days) if (planOf(w, d).length) { total++; if (dayDone(w, d, cyc)) done++; }
  const recent = pts.slice(-3).reverse();
  const seg = lifts.map(n => `<button class="${n === S.lift ? 'on' : ''}" data-act="lift" data-lift="${esc(n)}" aria-pressed="${n === S.lift}">${esc(n)}</button>`).join('');
  return `<header class="hdr"><h1 class="t">Progress</h1>${S.demo ? '<span class="pill" style="margin:0">Sample data</span>' : ''}</header>
  <div class="seg">${seg}</div>
  <div class="chart">${last ? `<div class="row"><div><div class="mu sm">Estimated max from AMRAP sets</div><div class="big" style="font-size:36px;line-height:40px">${fmt(last.est)} <span class="unit" style="font-size:16px">kg</span></div></div>
      ${prev ? `<span class="chip">${last.est === prev.est ? 'Same as last' : (last.est > prev.est ? '+' : '') + fmt(last.est - prev.est) + ' kg vs last'}</span>` : ''}</div>${chartSvg(pts, lift?.trainingMax)}`
      : `<div class="empty" style="margin-top:8px">No AMRAP sets logged for ${esc(S.lift)} yet.<br>Your top sets will show up here.</div>`}</div>
  <div class="tiles"><div class="tile"><span class="mu sm">Best AMRAP</span><b>${best ? fmt(best.reps) + ' reps' : '–'}</b><span class="mu sm">${best ? 'at ' + fmt(best.weight) + ' kg' : 'nothing yet'}</span></div>
  <div class="tile"><span class="mu sm">Cycle ${cyc}</span><b>${done} / ${total}</b><span class="mu sm">days done</span></div></div>
  ${recent.length ? `<section class="card" style="margin-top:12px"><div class="ch"><h2>Recent AMRAPs</h2></div>${recent.map(p => `<div class="lrow"><span class="d">${esc(fmtDate(p.date))}</span><span class="w">${fmt(p.weight)} × ${fmt(p.reps)}</span><span class="e">est. ${fmt(p.est)}</span></div>`).join('')}</section>` : ''}`;
}

function viewPlan() {
  const lifts = settings().lifts;
  const when = S.synced ? new Date(S.synced).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : null;
  return `<header class="hdr"><h1 class="t">Plan</h1>${S.demo ? '<span class="pill" style="margin:0">Demo data</span>' : ''}</header>
  <section class="card"><div class="ch"><h2>Lifts</h2><span class="mu sm" style="display:flex;gap:24px"><span>Max</span><span style="width:80px;text-align:right">Training max</span></span></div>
  ${lifts.map(l => `<div class="lift"><span class="n">${esc(l.name)}</span><span class="m">${l.max != null ? fmt(l.max) + ' kg' : '–'}</span><span class="t">${l.trainingMax != null ? fmt(l.trainingMax) + ' kg' : '–'}</span></div>`).join('')}</section>
  <p class="note">Maxes live in your Google Sheet. Change them there; the app only reads them. Cycle ${cycleNo()}, week ${weekNo()} (set on the Settings tab).</p>
  <div class="sync"><div class="top"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#5CD6C0" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12a8 8 0 0 1 14-5.3M20 12a8 8 0 0 1-14 5.3M18 3v4h-4M6 21v-4h4"/></svg>
    <div class="grow"><div style="font-size:15px;font-weight:600">${S.demo ? 'Demo mode' : 'Google Sheet'}</div><div class="mu sm">${S.syncing ? 'Syncing…' : when ? 'Last synced ' + esc(when) : 'Not synced yet'}${pending() ? ` · ${pending()} waiting to upload` : ''}</div></div></div>
    ${S.error ? `<div class="err">${esc(S.error)}</div>` : ''}
    <button class="btn full" data-act="sync" style="height:48px;font-size:16px"${S.syncing ? ' disabled' : ''}>${S.syncing ? 'Syncing…' : 'Sync now'}</button></div>
  <button class="link" data-act="disconnect">${S.demo ? 'Leave demo and connect my sheet' : 'Change sheet connection'}</button>`;
}

/* ---------- log sheet (bottom sheet) ---------- */
function openSheet(id, setNo) {
  const r = planById(id); if (!r) return;
  const e = logged(r, setNo);
  S.sheet = { id, set: setNo, existing: e || null, weight: e ? e.weight : r.load, reps: e ? e.reps : r.reps, feel: e ? e.feel : '' };
  renderSheet();
}
function renderSheet() {
  const root = $('#sheet-root'), s = S.sheet;
  if (!s) { root.innerHTML = ''; return; }
  const r = planById(s.id), step = r.unit === 'kg' ? 2.5 : 1;
  const total = r.tier === 'Main' ? planOf(r.week, r.day).filter(x => x.tier === 'Main').length : r.sets;
  const diff = (s.reps ?? 0) - (r.reps ?? 0);
  const kg = r.unit === 'kg' && s.weight != null && s.reps != null;
  root.innerHTML = `<div class="scrim" data-act="close"></div>
  <div class="sheet" role="dialog" aria-modal="true" aria-label="Log set">
    <div class="grab"></div>
    <div><h1 class="t" style="font-size:24px;line-height:30px">${r.amrap ? 'Top set · AMRAP' : esc(r.exercise)}</h1>
    <div class="mu" style="font-size:14px">${r.amrap ? esc(r.exercise) + ' · ' : ''}Set ${s.set} of ${total} · target ${fmt(r.reps)}${r.amrap ? '+' : ''}</div></div>
    <div class="counter"><button class="round" data-act="rep" data-d="-1" aria-label="One rep less">${MINUS}</button>
      <div><div class="numbig">${fmt(s.reps)}</div><div class="mu sm" style="text-align:center;font-weight:600;letter-spacing:.08em">REPS</div></div>
      <button class="round p" data-act="rep" data-d="1" aria-label="One rep more">${PLUS}</button></div>
    <div class="wrow"><div><div class="mu sm">${r.unit === 'kg' ? 'Weight' : esc(r.unit)}</div><div class="big">${fmt(s.weight)} <span class="unit">${esc(r.unit)}</span></div></div>
      <div style="display:flex;gap:8px"><button class="sq" data-act="wt" data-d="${-step}" aria-label="Lighter">−</button><button class="sq" data-act="wt" data-d="${step}" aria-label="Heavier">+</button></div></div>
    ${r.amrap && kg ? `<div class="est"><div><div class="mu sm">Estimated max</div><div class="big">${fmt(est(s.weight, s.reps))} kg</div></div>
      <span class="chip" style="${diff < 0 ? 'background:var(--s1);border:1px solid var(--ring);color:var(--tx)' : ''}">${diff > 0 ? '+' + diff + ' over target' : diff === 0 ? 'on target' : -diff + ' under target'}</span></div>` : ''}
    ${r.amrap ? `<div><div class="mu sm" style="font-weight:600;letter-spacing:.08em;margin-bottom:8px">HOW DID IT FEEL</div><div class="feel">${['Easy', 'Solid', 'Grind'].map(f => `<button class="${s.feel === f ? 'on' : ''}" data-act="feel" data-f="${f}" aria-pressed="${s.feel === f}">${f}</button>`).join('')}</div></div>` : ''}
    <button class="btn full" data-act="save" style="height:56px;font-size:17px;border-radius:16px">${s.existing ? 'Update set' : 'Save set'}</button>
    ${s.existing ? '<button class="btn ghost full" data-act="unlog">Remove this set</button>' : ''}
  </div>`;
}

/* ---------- render + events ---------- */
function render() {
  const main = $('#main'), top = main.scrollTop;
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === S.tab));
  _idx = null;
  if (!S.demo && !S.cfg) { $('#tabs').hidden = true; main.innerHTML = viewSetup(); return; }
  $('#tabs').hidden = false;
  if (!S.data) {
    main.innerHTML = `<div class="empty">${S.syncing ? 'Loading your plan…' : esc(S.error || 'No data yet.')}${S.syncing ? '' : '<button class="btn" data-act="sync">Try again</button><button class="link" data-act="disconnect">Change sheet connection</button>'}</div>`;
    return;
  }
  main.innerHTML = S.tab === 'today' ? viewToday() : S.tab === 'progress' ? viewProgress() : viewPlan();
  main.scrollTop = top;
}

function startDemo() {
  S.demo = true; save(K.mode, 'demo');
  S.data = { settings: DEMO.settings, plan: DEMO.plan.map(normPlan), log: load(K.demoLog, null) || DEMO.log.map(normLog) };
  S.queue = { add: [], remove: [] }; persistQueue(); S.synced = Date.now(); S.tab = 'today'; S.day = null; render();
}

document.addEventListener('click', async ev => {
  const t = ev.target.closest('[data-tab],[data-act]'); if (!t) return;
  if (t.dataset.tab) { S.tab = t.dataset.tab; render(); return; }
  const a = t.dataset.act, s = S.sheet;
  switch (a) {
    case 'day': S.day = +t.dataset.day; render(); break;
    case 'lift': S.lift = t.dataset.lift; render(); break;
    case 'tick': {
      const r = planById(t.dataset.row), n = +t.dataset.set, e = logged(r, n);
      if (e) removeLog(e);
      else if (r.amrap) { openSheet(t.dataset.row, n); return; }
      else addLog(r, n);
      render(); break;
    }
    case 'open': openSheet(t.dataset.row, +t.dataset.set); break;
    case 'close': S.sheet = null; renderSheet(); break;
    case 'rep': s.reps = Math.max(0, (s.reps ?? 0) + +t.dataset.d); renderSheet(); break;
    case 'wt': s.weight = Math.max(0, +(((s.weight ?? 0) + +t.dataset.d)).toFixed(2)); renderSheet(); break;
    case 'feel': s.feel = s.feel === t.dataset.f ? '' : t.dataset.f; renderSheet(); break;
    case 'save': {
      const r = planById(s.id);
      if (s.existing) removeLog(s.existing);
      addLog(r, s.set, { weight: s.weight, reps: s.reps, feel: s.feel });
      S.sheet = null; renderSheet(); render(); break;
    }
    case 'unlog': removeLog(s.existing); S.sheet = null; renderSheet(); render(); break;
    case 'skiprest': S.rest = null; paintRest(); break;
    case 'sync': sync(); break;
    case 'demo': startDemo(); break;
    case 'disconnect':
      S.cfg = null; S.demo = false; S.data = null; S.error = null; S.setupError = null;
      ['cfg', 'data', 'synced', 'mode'].forEach(k => { try { localStorage.removeItem(K[k]); } catch { /* ignore */ } });
      render(); break;
    case 'connect': {
      const url = $('#cfg-url').value.trim(), token = $('#cfg-token').value.trim();
      if (!/^https:\/\//.test(url) || !token) { S.setupError = 'Enter the full https address and the token.'; render(); return; }
      S.cfg = { url, token }; S.setupError = null; S.demo = false; S.syncing = true; render();
      S.syncing = false;
      try {
        const j = await fetchAll();
        S.data = { settings: j.settings, plan: j.plan.map(normPlan), log: j.log.map(normLog), at: Date.now() };
        save(K.cfg, S.cfg); save(K.data, S.data); S.synced = Date.now(); save(K.synced, S.synced); S.tab = 'today'; S.day = null;
      } catch (e) { S.cfg = null; S.setupError = 'Could not connect: ' + (e.message || e); }
      render(); break;
    }
  }
});

window.addEventListener('online', () => { if (S.cfg || S.demo) sync(true); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && (S.cfg || S.demo) && !S.sheet) sync(true); });
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) navigator.serviceWorker.register('sw.js').catch(() => { });

if (S.demo) { S.data = { settings: DEMO.settings, plan: DEMO.plan.map(normPlan), log: load(K.demoLog, null) || DEMO.log.map(normLog) }; }
render();
if (S.cfg && !S.demo) sync(true);
