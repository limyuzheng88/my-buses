// My Buses – front end. State lives in localStorage (no accounts in v1).

const REFRESH_MS = 20_000;
const APP_BUILD = /*__APP_BUILD__*/'dev';   // filled in by the build; the version of the app this page is running
const STORE_KEY = 'mybuses.v1';

// ---------- state ----------
function loadState() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY));
    if (s && Array.isArray(s.stops)) return s;
  } catch {}
  // First run: no stops. The page invites the user to search for one.
  return { stops: [], alertsOn: false };
}
const state = loadState();

// Alert times ("alarms") per stop: days of the week and/or specific dates, hours, and how often to notify.
const SG = 8 * 3600_000, DAY = 86_400_000;
const sgDate = (ts = Date.now()) => new Date(ts + SG).toISOString().slice(0, 10);
const newAlarm = () => ({ id: Math.random().toString(36).slice(2, 10), days: [], dates: [], from: '07:30', to: '09:00', every: 5 });
for (const stop of state.stops) {
  if (!Array.isArray(stop.alarms)) {   // older saved data had one days/from/to per stop
    stop.alarms = stop.days && stop.days.length ? [{ ...newAlarm(), days: stop.days, from: stop.from || '07:30', to: stop.to || '09:00' }] : [];
    delete stop.days; delete stop.from; delete stop.to;
  }
  const keepFrom = sgDate(Date.now() - DAY);   // drop dates that have passed
  for (const al of stop.alarms) al.dates = (al.dates || []).filter((d) => d >= keepFrom);
}
let serverMuted = {};  // "stop|alarm" -> time until which that alarm was stopped (from the server)
const save = () => { try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch {} schedulePushSync(); };

// Closed-app alerts (only when the server supports push, i.e. the hosted version)
let pushAvailable = false; // server has push set up
let pushSub = null;        // this browser's push subscription, once alerts are on
let pushSyncTimer;

const arrivals = {};   // stop code -> latest API response (or { error })
const editing = new Set(); // stop codes showing all services for follow selection
const openAlarms = new Set(); // "stop|alarm" keys whose editor is open; the rest show as one line
let lastRefresh = null;

// ---------- tiny DOM helper (never uses innerHTML, so stop names can't inject markup) ----------
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null) el.append(kid.nodeType ? kid : document.createTextNode(kid));
  return el;
}

const minsFrom = (iso) => Math.max(0, Math.floor((Date.parse(iso) - Date.now()) / 60_000));
const fmtMin = (m) => (m <= 0 ? 'Arr' : `${m}`);

// ---------- data ----------
async function fetchStop(code) {
  try {
    const r = await fetch(`/api/arrivals?stop=${code}`);
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    arrivals[code] = await r.json();
  } catch (e) {
    arrivals[code] = { error: e.message, prev: arrivals[code]?.services };
  }
}

async function refreshAll() {
  await Promise.all(state.stops.map((s) => fetchStop(s.code)));
  lastRefresh = new Date();
  renderQuietly();
  nudgeDeparture();
}

// Backup while the app is open: if the alert time has arrived and the server has not sent the departure notification,
// ask it to send now. (With the app closed, Cloudflare's every-minute schedule is what sends it.)
let nudging = false;
async function nudgeDeparture() {
  if (nudging || !pushSub || !departure || departure.sent || Date.now() < departure.alertAt + 60_000 || Date.now() >= departure.leaveAt) return;
  nudging = true;
  try { await pushSyncNow(); } catch {}   // first learn whether the server already sent it
  if (!departure || departure.sent || Date.now() >= departure.leaveAt) { nudging = false; return renderDeparture(); }
  try { const r = await setDeparture({ ...departure, arriveBy: departure.start }); departure = r.manual ? { ...r.manual, sentNow: r.sentNow } : null; renderDeparture(); } catch {}
  nudging = false;
}

// ---------- render ----------
// Redraw one part of the page without the screen jumping. Replacing the element that has focus (the button just tapped)
// makes the browser throw the page back to the top, so let go of focus first, then put the scroll position back.
const scrollerOf = (el) => (el && el.closest('.sheet-body')) || null;   // null: the window scrolls
function swap(node, ...kids) {
  const box = scrollerOf(node), y = window.scrollY, by = box ? box.scrollTop : 0, a = document.activeElement;
  if (a && a !== document.body && node.contains(a)) a.blur();
  node.replaceChildren(...kids);
  try { fitHeight(); } catch {}   // the page strip must match its new content before the position is restored
  if (Math.abs(window.scrollY - y) > 1) window.scrollTo({ top: y, behavior: 'instant' });
  if (box && Math.abs(box.scrollTop - by) > 1) box.scrollTop = by;
}
const smoothly = () => (window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');
// Scroll the least amount needed, smoothly, so an element is fully in view (or its top is, if it is taller than the view):
// inside the panel for your stops, or the page below the top bar on the Trips page.
function keepInView(el) {
  if (!el) return;
  requestAnimationFrame(() => {
    const box = scrollerOf(el), r = el.getBoundingClientRect();
    const view = box ? box.getBoundingClientRect() : { top: document.querySelector('.top').offsetHeight, bottom: window.innerHeight };
    const top = view.top + 8, bottom = view.bottom - 12;
    const dy = r.top < top ? r.top - top : r.bottom > bottom ? Math.min(r.bottom - bottom, r.top - top) : 0;
    if (Math.abs(dy) > 2) (box || window).scrollBy({ top: dy, behavior: smoothly() });
  });
}
const alarmEl = (key) => document.querySelector(`[data-alarm="${key}"]`);
// Redraw the stops for a background reason (fresh bus times, an answer from the server). Never while a field in a stop is being
// filled in, because that would close the time or date picker under the user's finger; it catches up when they leave the field.
let renderWaiting = false;
function renderQuietly() {
  const el = document.activeElement;
  if (el && /^(INPUT|SELECT)$/.test(el.tagName) && el.closest('#stops')) { renderWaiting = true; return; }
  renderWaiting = false; render();
}
document.addEventListener('focusout', () => { if (renderWaiting) setTimeout(() => { if (renderWaiting) renderQuietly(); }, 300); });

function render() {
  const root = document.getElementById('stops');
  swap(root, ...(state.stops.length ? state.stops.map(stopCard) : [h('div', { class: 'welcome' },
    h('p', {}, h('b', {}, 'No stops yet.'), ' Tap a stop on the map to see its buses right away, and add it if you want it here. Or search above by stop name, code or address.'))]));
  try { renderPeek(); refreshLabels(); } catch {}   // the panel's one-line summary and the times on the map follow the same data
  const st = document.getElementById('status');
  const mock = Object.values(arrivals).some((a) => a.mock);
  st.textContent = lastRefresh ? `${mock ? 'DEMO data · ' : ''}Updated ${lastRefresh.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}` : 'Loading…';
}

function stopCard(stop) {
  const data = arrivals[stop.code];
  const isEditing = editing.has(stop.code);
  const head = h('div', { class: 'stop-head' },
    h('div', {},
      h('div', { class: 'stop-name' }, stop.name),
      h('div', { class: 'stop-code' }, `Stop ${stop.code}`)),
    h('div', {},
      h('button', { class: 'icon-btn', title: 'Choose services', 'aria-label': 'Choose services to follow', onclick: () => { isEditing ? editing.delete(stop.code) : editing.add(stop.code); render(); } }, isEditing ? '✓' : '⚙'),
      h('button', { class: 'icon-btn', title: 'Remove stop', 'aria-label': 'Remove stop', onclick: () => removeStop(stop.code) }, '✕')));

  const card = h('article', { class: 'stop', 'data-code': stop.code }, head);

  if (!data) { card.append(h('div', { class: 'empty' }, 'Loading…')); return card; }
  if (data.error && !data.prev) { card.append(h('div', { class: 'empty' }, `Couldn't load arrivals (${data.error}). Retrying…`)); return card; }
  if (data.error) card.append(h('div', { class: 'empty' }, 'Showing last known times; refresh failed.'));

  const services = data.services || data.prev || [];
  const followedSet = new Set(stop.followed || []);
  const visible = isEditing || followedSet.size === 0 ? services : services.filter((s) => followedSet.has(s.service));

  if (!services.length) card.append(h('div', { class: 'empty' }, 'No service right now. Buses may not be running at this hour.'));
  else if (!visible.length) card.append(h('div', { class: 'empty' }, `None of your followed buses (${[...followedSet].join(', ')}) have an estimate yet. Tap ⚙ to change.`));

  for (const svc of visible) card.append(serviceRow(stop, svc, followedSet.has(svc.service), isEditing));

  if (!isEditing && followedSet.size) {
    // Followed services that are not in the feed at all right now
    const missing = [...followedSet].filter((n) => !services.some((s) => s.service === n));
    for (const n of missing) card.append(routeRow(stop.code, n, 'svc off', busNo(stop.code, n), h('div', { class: 'note' }, 'No estimate yet'), h('div')));
  }

  card.append(h('div', { class: 'thresh' }, 'Say "Leave now" when a followed bus is within',
    h('input', { type: 'number', min: 1, max: 60, value: stop.threshold, 'aria-label': 'Alert threshold in minutes', onchange: (e) => { stop.threshold = Math.min(60, Math.max(1, Number(e.target.value) || 10)); save(); } }),
    'min'));
  if (pushAvailable) card.append(alarmsSection(stop));
  return card;
}

// Same rule the server uses: is this alarm's timeframe running now, and when does it end?
const toMin = (s) => { const m = /^(\d{2}):(\d{2})$/.exec(s || ''); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
function sgParts(ts) {
  const d = new Date(ts + SG);
  return { dow: d.getUTCDay(), date: d.toISOString().slice(0, 10), hm: d.getUTCHours() * 60 + d.getUTCMinutes(), midnight: Math.floor((ts + SG) / DAY) * DAY - SG };
}
function alarmWindow(alarm, now = Date.now()) {
  const from = toMin(alarm.from), to = toMin(alarm.to);
  if (from == null || to == null || from === to) return { active: false };
  const t = sgParts(now), y = sgParts(now - DAY);
  const on = (p) => alarm.days.includes(p.dow) || alarm.dates.includes(p.date);
  if (from < to) return on(t) && t.hm >= from && t.hm < to ? { active: true, end: t.midnight + to * 60_000 } : { active: false };
  if (on(t) && t.hm >= from) return { active: true, end: t.midnight + DAY + to * 60_000 };
  if (on(y) && t.hm < to) return { active: true, end: t.midnight + to * 60_000 };
  return { active: false };
}
const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const niceDate = (d) => new Date(`${d}T00:00:00+08:00`).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });

const DAY_CHIPS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']];

// Closed-app alerts for one stop: any number of alert times.
function alarmsSection(stop) {
  const changed = () => { save(); render(); };
  const box = h('div', { class: 'window' }, h('div', { class: 'window-title' }, 'Notify me of bus times at these times only'));
  const ask = stop.alarms.length ? pushPrompt('these alert times will not reach you') : null;
  if (ask) box.append(ask);
  if (!(stop.followed || []).length) box.append(h('div', { class: 'note' }, 'Tap ⚙ and follow at least one bus first.'));
  stop.alarms.forEach((al, idx) => box.append(alarmEditor(stop, al, idx, changed)));
  box.append(h('button', { class: 'secondary small', type: 'button', onclick: () => { const al = newAlarm(); stop.alarms.push(al); openAlarms.add(`${stop.code}|${al.id}`); changed(); keepInView(alarmEl(`${stop.code}|${al.id}`)); ensurePush(); } }, '+ Add an alert time'));
  return box;
}

function alarmEditor(stop, al, idx, redraw) {
  const key = `${stop.code}|${al.id}`;
  const changed = () => { redraw(); keepInView(alarmEl(key)); };   // the editor can grow as it is filled in; keep all of it on screen
  const w = alarmWindow(al);
  const stoppedUntil = serverMuted[key] > Date.now() ? serverMuted[key] : null;

  const days = h('div', { class: 'chips' }, DAY_CHIPS.map(([d, label]) => h('button', {
    type: 'button', class: `chip${al.days.includes(d) ? ' on' : ''}`, 'aria-pressed': String(al.days.includes(d)),
    onclick: () => { al.days = al.days.includes(d) ? al.days.filter((x) => x !== d) : [...al.days, d].sort(); changed(); },
  }, label)));

  const dates = h('div', { class: 'chips' },
    al.dates.map((d) => h('button', { type: 'button', class: 'chip on', title: 'Remove this date', onclick: () => { al.dates = al.dates.filter((x) => x !== d); changed(); } }, `${niceDate(d)} ✕`)),
    h('label', { class: 'date-add' }, 'Add a date',
      h('input', { type: 'date', min: sgDate(), 'aria-label': 'Add a specific date', onchange: (e) => { const d = e.target.value; if (d && !al.dates.includes(d)) { al.dates = [...al.dates, d].sort(); changed(); } } })));

  const time = (field, label) => h('input', { type: 'time', value: al[field], 'aria-label': label, onchange: (e) => { if (e.target.value) { al[field] = e.target.value; changed(); } } });
  const every = h('input', { type: 'number', min: 2, max: 60, value: al.every, 'aria-label': 'Minutes between notifications', onchange: (e) => { al.every = Math.min(60, Math.max(2, Math.round(Number(e.target.value)) || 5)); changed(); } });

  const hasWhen = al.days.length || al.dates.length;
  const status = !hasWhen ? 'Off: pick at least one day or date.'
    : al.from === al.to ? 'Off: the start and end times are the same.'
    : stoppedUntil ? `Stopped until ${clock(stoppedUntil)}.`
    : w.active && pushSub ? `Running now until ${clock(w.end)}: a notification every ${al.every} min.`
    : `A notification every ${al.every} min during these hours${toMin(al.to) < toMin(al.from) ? ' (runs past midnight)' : ''}, app open or closed.`;

  const buttons = h('div', { class: 'alarm-actions' });
  if (pushSub && w.active && !stoppedUntil) buttons.append(h('button', { type: 'button', class: 'link', onclick: () => stopAlarm(stop, al) }, 'Stop for now'));
  buttons.append(h('button', { type: 'button', class: 'link danger', onclick: () => { stop.alarms.splice(idx, 1); changed(); } }, 'Remove'));

  // Closed: one line saying when it runs. Tap it to edit.
  if (!openAlarms.has(key)) {
    const short = !hasWhen || al.from === al.to ? status : stoppedUntil ? `Stopped until ${clock(stoppedUntil)}` : w.active && pushSub ? `Running now until ${clock(w.end)}` : '';
    return h('button', { type: 'button', class: `alarm alarm-line${w.active && pushSub && !stoppedUntil ? ' running' : ''}`, 'aria-expanded': 'false', 'data-alarm': key, onclick: () => { openAlarms.add(key); render(); keepInView(alarmEl(key)); } },
      h('span', { class: 'alarm-when' }, alarmSummary(al)), short ? h('span', { class: 'alarm-state' }, short) : null, h('span', { class: 'alarm-edit' }, 'Edit'));
  }
  buttons.append(h('button', { type: 'button', class: 'link', onclick: () => { openAlarms.delete(key); render(); keepInView(alarmEl(key)); } }, 'Done'));
  return h('div', { class: 'alarm', 'data-alarm': key },
    days, dates,
    h('div', { class: 'window-row' }, 'from', time('from', 'Start time'), 'to', time('to', 'End time'), 'every', every, 'min'),
    h('div', { class: 'note' }, status),
    buttons);
}

// "Weekdays · 07:30 to 09:00 · every 5 min"
function alarmSummary(al) {
  const has = (...ds) => ds.every((d) => al.days.includes(d));
  const days = al.days.length === 7 ? 'Every day' : al.days.length === 5 && has(1, 2, 3, 4, 5) ? 'Weekdays' : al.days.length === 2 && has(6, 0) ? 'Weekends'
    : DAY_CHIPS.filter(([d]) => al.days.includes(d)).map(([, label]) => label).join(', ');
  const dates = al.dates.length === 1 ? niceDate(al.dates[0]) : al.dates.length ? `${al.dates.length} dates` : '';
  return `${[days, dates].filter(Boolean).join(' + ') || 'No days chosen'} · ${al.from} to ${al.to} · every ${al.every} min`;
}

async function stopAlarm(stop, al) {
  try {
    const r = await (await fetch('/api/push/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: pushSub.endpoint, code: stop.code, alarm: al.id }) })).json();
    if (r.until) serverMuted[`${stop.code}|${al.id}`] = r.until;
  } catch (e) { console.warn('stop failed', e); }
  render();
}

// A bus's row: tap anywhere on it (except its "follow" box) to see that bus's route on the map.
function busNo(code, service) { return h('div', { class: 'svc-no' }, service); }
function routeRow(code, service, cls, ...kids) {
  // Tapping the highlighted row again takes its route off the map.
  const go = () => (route && route.service === service && route.stop === code ? hideRoute() : showRoute(service, code));
  const on = route && route.service === service && route.stop === code;   // the row whose route is on the map is highlighted
  return h('div', { class: `${cls} tappable${on ? ' route-on' : ''}`, role: 'button', tabindex: 0, 'aria-pressed': String(!!on), 'data-route': `${code}|${service}`, 'aria-label': `Bus ${service}: show its route on the map`,
    onclick: (e) => { if (!e.target.closest('.follow')) go(); },
    onkeydown: (e) => { if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('.follow')) { e.preventDefault(); go(); } } }, ...kids);
}
function serviceRow(stop, svc, followed, isEditing) {
  const etas = h('div', { class: 'etas' });
  if (!svc.buses.length) etas.append(h('span', { class: 'note' }, 'No estimate yet'));
  svc.buses.forEach((b, i) => {
    const m = minsFrom(b.eta);
    etas.append(h('div', { class: `eta${m <= (stop.threshold || 10) && i === 0 ? ' soon' : ''}` },
      h('b', {}, fmtMin(m)),
      h('small', {}, b.load ? h('span', { class: `load ${b.load}`, title: b.load }) : null, i === 0 ? 'min' : '')));
  });
  const follow = isEditing
    ? h('label', { class: 'follow' }, h('input', { type: 'checkbox', checked: followed, onchange: (e) => toggleFollow(stop, svc.service, e.target.checked) }), 'follow')
    : h('div');
  return routeRow(stop.code, svc.service, `svc${isEditing && !followed ? ' off' : ''}`, busNo(stop.code, svc.service), etas, follow);
}

function toggleFollow(stop, service, on) {
  const set = new Set(stop.followed || []);
  on ? set.add(service) : set.delete(service);
  stop.followed = [...set];
  save();
}

function removeStop(code) {
  const stop = state.stops.find((s) => s.code === code);
  const n = stop && stop.alarms ? stop.alarms.length : 0;   // a stop with alert times is worth a second look before it goes
  if (n && !confirm(`Remove ${stop.name} and its ${n} alert time${n > 1 ? 's' : ''}?`)) return;
  state.stops = state.stops.filter((s) => s.code !== code);
  delete arrivals[code]; editing.delete(code); save(); render();
}

// ---------- bookmark ----------
async function addStop(s) {
  if (!state.stops.some((x) => x.code === s.code)) {
    state.stops.push({ code: s.code, name: s.name, followed: [], threshold: 10, alarms: [], ...(s.lat ? { lat: s.lat, lng: s.lng } : {}) });
    editing.add(s.code); // open service picker so you can choose which buses to follow
    save();
    await fetchStop(s.code);
  }
  mapPicked = null; showPick();
  setSheet('full');
  render();
  reveal(document.querySelector(`.stop[data-code="${s.code}"]`));
}

// Scroll smoothly so an element that just appeared or changed sits right under the fixed top bar.
function reveal(el) {
  if (!el) return;
  fitHeight();   // the page strip must already be as tall as its new content
  requestAnimationFrame(() => {
    const box = scrollerOf(el);
    if (box) return box.scrollTo({ top: Math.max(0, el.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 6), behavior: smoothly() });
    const top = document.querySelector('.top').offsetHeight + 10;
    window.scrollTo({ top: Math.max(0, el.getBoundingClientRect().top + window.scrollY - top), behavior: smoothly() });
  });
}

// Replace the placeholder name of the seeded stop once the stop list is available
async function fixSeedNames() {
  for (const s of state.stops.filter((x) => x.name === `Stop ${x.code}` || x.name.endsWith('(mock)'))) {
    try {
      const { stops } = await (await fetch(`/api/stops?q=${s.code}`)).json();
      const hit = stops.find((x) => x.code === s.code);
      if (hit) { s.name = hit.name; save(); }
    } catch {}
  }
}

// ---------- permission to notify ----------
// There is no on/off switch. Notifications follow what is set up: bus alert times on a stop, a planned route, a connected calendar.
// The browser still needs the phone owner's permission once, so the app asks at the moment they first set one of those up.
let pushChecked = false;   // true once we know whether this server can send notifications
const canAskPush = () => 'Notification' in window && pushAvailable;
async function ensurePush() {   // call from a tap; resolves true when this phone can receive notifications
  if (pushSub) return true;
  if (!canAskPush()) return false;
  const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  state.alertsOn = perm === 'granted'; save();
  if (perm === 'granted') await initPush();
  else { render(); renderDeparture(); if (cal) renderCal(); }
  return Boolean(pushSub);
}
// What to show where notifications are needed but this phone cannot receive them yet. Null when all is well.
function pushPrompt(what) {
  if (pushSub || !pushChecked) return null;
  if (!canAskPush()) return h('div', { class: 'note' }, 'This browser cannot receive notifications.');
  if (Notification.permission === 'denied') return h('div', { class: 'note warn' }, `Notifications are blocked for this site, so ${what}. Allow them in your browser's site settings, then reopen the app.`);
  return h('div', { class: 'push-ask' }, h('span', {}, `Notifications are not allowed on this phone yet, so ${what}.`),
    h('button', { type: 'button', class: 'secondary small', onclick: () => ensurePush() }, 'Allow notifications'));
}

// ---------- alerts when the app is closed (push) ----------
const keyBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function initPush() {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
    const r = await fetch('/api/push/key');
    if (!r.ok) return; // this server has no push set up (for example, the local version)
    const { key } = await r.json();
    pushAvailable = true;
    if (state.alertsOn && Notification.permission === 'granted') {
      const reg = await navigator.serviceWorker.ready;
      pushSub = await reg.pushManager.getSubscription();
      if (!pushSub) {
        try { pushSub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) }); }
        catch (e) { console.warn('push subscribe failed', e); }
      }
      if (pushSub) schedulePushSync();
    }
  } catch (e) { console.warn('push setup failed', e); }
  pushChecked = true;
  renderQuietly(); if ($('trip-alert')) renderDeparture(); if (cal) renderCal();
}

const pushRules = () => state.stops.map(({ code, name, followed, threshold, alarms }) => ({ code, name, followed, threshold, alarms }));
const tripSettings = () => ({ enabled: Boolean(state.alertsOn), lead: (state.trip && state.trip.lead) || 10, origin: (state.trip && state.trip.origin) || null, fix: state.lastFix || null, places: state.places || [] });
async function pushSyncNow() {
  const r = await fetch('/api/push/sync', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subscription: pushSub.toJSON(), stops: pushRules(), trip: tripSettings() }) });
  const body = await r.json().catch(() => ({}));
  if (body.muted) { serverMuted = body.muted; renderQuietly(); }
  if ('plan' in body) { serverPlan = body.plan; calendarLinked = Boolean(body.calendarLinked); if (cal) renderCal(); }
  if ('manual' in body && !departureNote) { departure = body.manual; if ($('trip-alert')) renderDeparture(); }
  if (Array.isArray(body.log)) { serverLog = body.log; renderLog(); }
}
function schedulePushSync() {
  if (!pushSub) return;
  clearTimeout(pushSyncTimer);
  pushSyncTimer = setTimeout(() => pushSyncNow().catch((e) => console.warn('push sync failed', e)), 1500);
}

// ---------- trip planning (only when the server has OneMap set up) ----------
if (!Array.isArray(state.places)) state.places = [];   // saved places: { name, address, lat, lng }
if (!state.trip) state.trip = { enabled: false, lead: 10, origin: null };
let departure = null;     // the departure alert the server holds for this phone: { title, leaveAt, alertAt, lead, sent }
let departureNote = '';
let tripTo = null;        // chosen destination { name, address, lat, lng }
let tripPlan = null;      // last answer from /api/route
let tripMsg = '';
let tripFor = null;       // the calendar event this plan is for, if any
let cal = null;           // { signedIn, events } from the calendar, or null when calendar isn't set up
let serverPlan = null;    // the leave alert the server currently has planned for this phone
let calendarLinked = false;
const $ = (id) => document.getElementById(id);

function getFix() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('Location is not available in this browser.'));
    navigator.geolocation.getCurrentPosition(
      (p) => { state.lastFix = { lat: p.coords.latitude, lng: p.coords.longitude, t: Date.now() }; save(); resolve(state.lastFix); },
      (e) => reject(new Error(e.code === 1 ? 'Location permission was denied. Allow it, or pick a saved place under From.' : 'Could not get your location. Try again, or pick a saved place under From.')),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 60_000 });
  });
}

function renderTripInputs() {
  const from = $('trip-from'), keep = from.value;
  from.replaceChildren(h('option', { value: 'gps' }, 'My current location'), ...state.places.map((p, i) => h('option', { value: String(i) }, p.name)));
  if ([...from.options].some((o) => o.value === keep)) from.value = keep;

  swap($('trip-places'), ...state.places.map((p, i) => h('span', { class: 'place' },
    h('button', { type: 'button', class: `chip${tripTo && tripTo.lat === p.lat && tripTo.lng === p.lng ? ' on' : ''}`, onclick: () => { tripTo = p; renderTripInputs(); } }, p.name),
    h('button', { type: 'button', class: 'icon-btn small', title: `Forget ${p.name}`, 'aria-label': `Forget ${p.name}`, onclick: () => { state.places.splice(i, 1); save(); renderTripInputs(); if (cal) renderCal(); } }, '✕'))));

  const chosen = $('trip-chosen');
  if (!tripTo) return swap(chosen);
  const isSaved = state.places.some((p) => p.lat === tripTo.lat && p.lng === tripTo.lng);
  const nameBox = h('input', { type: 'text', maxlength: 24, placeholder: 'Name, e.g. Home', 'aria-label': 'Name for this place' });
  swap(chosen, ...[
    h('div', { class: 'note' }, `Going to: ${tripTo.name}${tripTo.address && tripTo.address !== tripTo.name ? `, ${tripTo.address}` : ''}`),
    isSaved ? null : h('div', { class: 'window-row' }, nameBox, h('button', { type: 'button', class: 'link', onclick: () => {
      const name = nameBox.value.trim();
      if (!name) return nameBox.focus();
      state.places.push({ name, address: tripTo.address, lat: tripTo.lat, lng: tripTo.lng });
      tripTo = state.places[state.places.length - 1]; save(); renderTripInputs(); if (cal) renderCal();
    } }, 'Save this place'))].filter(Boolean));
}

let placeTimer;
function onPlaceSearch() {
  clearTimeout(placeTimer);
  placeTimer = setTimeout(async () => {
    const term = $('trip-to').value.trim();
    if (term.length < 2) return $('trip-results').replaceChildren();
    try {
      const r = await fetch(`/api/places?q=${encodeURIComponent(term)}`);
      const body = await r.json();
      if (!r.ok) throw new Error(body.detail || body.error);
      $('trip-results').replaceChildren(...(body.places.length
        ? body.places.map((p) => h('li', {}, h('button', { type: 'button', onclick: () => { tripTo = p; $('trip-to').value = ''; $('trip-results').replaceChildren(); renderTripInputs(); } }, `${p.name} `, h('small', {}, p.address && p.address !== p.name ? `· ${p.address}` : ''))))
        : [h('li', { class: 'note' }, 'No matching places. Check the spelling, or try the postal code.')]));
    } catch (e) { $('trip-results').replaceChildren(h('li', { class: 'note' }, `Search failed: ${e.message}`)); }
  }, 350);
}

function renderTripOut() {
  const out = $('trip-out');
  if (tripMsg) return swap(out, h('p', { class: 'note' }, tripMsg));
  if (!tripPlan) return swap(out);
  if (!tripPlan.options.length) return swap(out, h('p', { class: 'note' }, 'No public transport route found for that trip.'));
  const kids = [];
  if (tripFor) kids.push(h('p', { class: 'note' }, `For: ${tripFor.title}, ${whenLabel(tripFor.start)}`));
  if (tripPlan.arriveBy && !tripPlan.onTime) kids.push(h('p', { class: 'note' }, `Nothing gets there by ${clock(tripPlan.arriveBy)}. These are the closest.`));
  tripPlan.options.forEach((o, idx) => {
    const late = o.leaveAt < Date.now() - 60_000;
    const steps = o.legs.map((l) => h('li', {},
      l.mode === 'walk' ? `Walk ${l.minutes} min to ${l.to.name || 'your destination'}`
        : l.mode === 'bus' ? `Bus ${l.route} from ${l.from.name}${l.from.code ? ` (${l.from.code})` : ''}, ${l.stops} stop${l.stops === 1 ? '' : 's'} to ${l.to.name}`
          : `Train ${l.route} from ${l.from.name} to ${l.to.name}`,
      l.mode === 'walk' ? null : h('small', {}, ` · ${clock(l.start)}`)));
    kids.push(h('article', { class: `option${idx === 0 ? ' first' : ''}` },
      h('div', { class: 'option-head' }, late ? 'Leave now' : `Leave at ${clock(o.leaveAt)}`),
      h('div', { class: 'note' }, `Arrive ${clock(o.arriveAt)} · ${o.minutes} min · walk ${o.walkMinutes} min${o.fare ? ` · $${o.fare}` : ''}`),
      o.live ? h('div', { class: 'live' }, `Live: Bus ${o.live.service} reaches stop ${o.live.stop} at ${clock(o.live.eta)} (in ${Math.max(0, Math.floor((o.live.eta - Date.now()) / 60_000))} min)`) : null,
      h('ol', { class: 'steps' }, steps)));
  });
  swap(out, ...kids);
}

// arriveTs is set when routing to a calendar event; otherwise the Leave now / Arrive by choice is used.
async function planTrip(arriveTs = null) {
  if (!arriveTs) tripFor = null;
  if (!tripTo) { tripMsg = 'Choose where you are going first.'; return renderTripOut(); }
  const btn = $('trip-go');
  btn.disabled = true; tripPlan = null; tripMsg = 'Finding your route…'; renderTripOut();
  try {
    const sel = $('trip-from').value;
    const from = sel === 'gps' ? await getFix() : state.places[Number(sel)];
    let when = '';
    if (arriveTs) when = `&arrive=${encodeURIComponent(new Date(arriveTs).toISOString())}`;
    else if (document.querySelector('input[name="trip-when"]:checked').value === 'arrive') {
      const hm = $('trip-time').value;
      if (!hm) throw new Error('Set the time you need to arrive by.');
      // The time is Singapore time today; if it has already passed, it means tomorrow.
      let ts = Date.parse(`${sgDate()}T${hm}:00+08:00`);
      if (ts < Date.now()) ts += DAY;
      when = `&arrive=${encodeURIComponent(new Date(ts).toISOString())}`;
    }
    const r = await fetch(`/api/route?from=${from.lat},${from.lng}&to=${tripTo.lat},${tripTo.lng}${when}`);
    const body = await r.json();
    if (!r.ok) throw new Error(body.detail || body.error || `HTTP ${r.status}`);
    tripPlan = body; tripMsg = '';
    await scheduleDeparture();
  } catch (e) { tripMsg = e.message; }
  btn.disabled = false; renderTripOut(); renderDeparture();
  reveal($('trip-alert').childElementCount ? $('trip-alert') : $('trip-out'));   // bring the departure notification and the route into view
}

// Ask the server to notify this phone before the planned trip's departure. Works with the app open or closed.
async function setDeparture(trip) {
  const send = () => fetch('/api/push/trip', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: pushSub.endpoint, subscription: pushSub.toJSON(), trip }) });
  let r = await send();
  if (r.status === 404) { await pushSyncNow(); r = await send(); }   // phone not registered yet
  const body = await r.json();
  if (!r.ok) throw new Error(body.detail || body.error || `HTTP ${r.status}`);
  return body;
}

async function scheduleDeparture() {
  const o = tripPlan && tripPlan.options[0];
  departureNote = '';
  if (!o) return;
  if (!pushSub) return;   // renderDeparture explains and offers to allow notifications
  if (o.leaveAt - Date.now() < 60_000) {   // leaving now: nothing to wait for, and any earlier trip's notification no longer applies
    if (departure) { try { await setDeparture(null); } catch {} departure = null; }
    return;
  }
  try {
    const r = await setDeparture({ eventId: tripFor ? tripFor.id : null, title: tripFor ? tripFor.title : tripTo.name, leaveAt: o.leaveAt, arriveAt: o.arriveAt, arriveBy: tripPlan.arriveBy, onTime: tripPlan.onTime, lead: state.trip.lead, legs: o.legs });
    departure = r.manual ? { ...r.manual, sentNow: r.sentNow } : null;
  } catch (e) { departureNote = `Could not set the departure notification: ${e.message}`; }
}

function renderDeparture() {
  const box = $('trip-alert');
  if (departureNote) return swap(box, h('div', { class: 'note' }, departureNote));
  const o = tripPlan && tripPlan.options[0];
  if (!pushSub && o && o.leaveAt - Date.now() >= 60_000) { const ask = pushPrompt('you will not be told when to leave'); return swap(box, ...(ask ? [ask] : [])); }
  if (!departure || departure.leaveAt < Date.now()) return swap(box);
  const lead = h('input', { type: 'number', min: 1, max: 60, value: departure.lead, 'aria-label': 'Minutes of warning before leaving', onchange: async (e) => {
    state.trip.lead = Math.min(60, Math.max(1, Math.round(Number(e.target.value)) || 10)); save();
    try { const r = await setDeparture({ ...departure, arriveBy: departure.start, lead: state.trip.lead }); departure = r.manual ? { ...r.manual, sentNow: r.sentNow } : null; } catch {}
    renderDeparture(); if (cal) renderCal();
  } });
  swap(box, h('div', { class: 'depart' },
    h('div', { class: 'depart-title' }, `Departure notification: ${departure.title}`),
    h('div', { class: 'window-row' },
      departure.sent ? `Sent. Leave at ${clock(departure.leaveAt)}.` : `Leave at ${clock(departure.leaveAt)}. You will be notified at ${clock(departure.alertAt)},`,
      departure.sent ? null : lead, departure.sent ? null : 'min before.',
      h('button', { type: 'button', class: 'link danger', onclick: async () => { try { await setDeparture(null); } catch {} departure = null; renderDeparture(); } }, 'Cancel'))));
}

async function initTrips() {
  try {
    const s = await (await fetch('/api/status')).json();
    if (!s.trips) return;
    tripsReady = true; showTab(tab);
    $('trip-to').addEventListener('input', onPlaceSearch);
    // The time box belongs to "Arrive by": it shows only while that is chosen.
    const syncWhen = () => { const arrive = document.querySelector('input[name="trip-when"]:checked').value === 'arrive'; $('trip-time').hidden = !arrive; };
    for (const r of document.querySelectorAll('input[name="trip-when"]')) r.addEventListener('change', () => { syncWhen(); if (!$('trip-time').hidden && !$('trip-time').value) $('trip-time').focus(); });
    syncWhen();
    $('trip-go').addEventListener('click', async () => { await ensurePush(); planTrip(); });
    renderTripInputs();
    if (s.calendar) { loadCalendar(); refreshFixQuietly(); }
  } catch {}
}

// ---------- Google Calendar: next appointments ----------
const whenLabel = (ts) => `${sgDate(ts) === sgDate() ? 'today' : new Date(ts).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} ${clock(ts)}`;

async function loadCalendar() {
  const params = new URLSearchParams(location.search);
  const flag = params.get('calendar'), why = params.get('why');
  if (flag) history.replaceState(null, '', location.pathname);   // tidy the address after returning from Google
  try { cal = await (await fetch('/api/calendar/next')).json(); } catch { cal = { signedIn: false, error: true }; }
  renderCal(flag, why);
}

function renderCal(flag, reason) {
  const box = $('cal');
  if (!cal) return swap(box);
  if (!cal.signedIn) {
    const why = flag === 'denied' ? 'Google sign-in was cancelled.' : flag === 'failed' ? `Google sign-in did not complete${reason ? `: ${reason}` : '. Try again.'}`
      : cal.reason === 'expired' ? 'Your Google sign-in has expired. Connect again.' : 'See your next appointment here and get a route to it.';
    return swap(box, h('div', { class: 'cal' }, h('div', { class: 'note' }, why), h('a', { class: 'btn-link', href: '/api/google/login' }, 'Connect Google Calendar')));
  }
  const rows = cal.events.length
    ? cal.events.map((ev) => h('div', { class: 'cal-ev' },
      h('div', {}, h('div', { class: 'cal-title' }, ev.title), h('div', { class: 'note' }, `${whenLabel(ev.start)}${ev.location ? ` · ${ev.location}` : ' · no location set'}`)),
      ev.location ? h('button', { type: 'button', class: 'link', onclick: () => routeToEvent(ev) }, 'Route') : null))
    : [h('div', { class: 'note' }, 'No appointments in the next 7 days.')];
  swap(box, h('div', { class: 'cal' },
    h('div', { class: 'cal-head' }, h('span', {}, 'Next appointments'), h('button', { type: 'button', class: 'link', onclick: disconnectCalendar }, 'Disconnect')),
    ...rows, leaveAlertSettings()));
}

// "Tell me before I need to leave": on/off, minutes of warning, and where you start from when the app is closed.
function leaveAlertSettings() {
  const tr = state.trip;
  const changed = () => { save(); renderCal(); };
  const originIdx = tr.origin ? state.places.findIndex((p) => p.lat === tr.origin.lat && p.lng === tr.origin.lng) : -1;
  const status = !pushSub ? (pushPrompt('you will not be told when to leave for these') || '')
    : !calendarLinked ? 'Linking this phone to your calendar… reopen the app if this stays.'
    : !tr.origin && !(state.lastFix && Date.now() - state.lastFix.t < 30 * 60_000) ? 'Choose a starting place, so a route can be planned when the app is closed.'
    : !serverPlan ? 'Watching your calendar. A trip is planned once an appointment with a location is within 3 hours (checked every 5 minutes).'
    : serverPlan.failed ? `Cannot plan for "${serverPlan.title}": ${serverPlan.failed}.`
    : `Planned: ${serverPlan.title}. Leave ${serverPlan.from ? `from ${serverPlan.from} ` : ''}at ${clock(serverPlan.leaveAt)}; you will be alerted ${tr.lead} min before.`;
  return h('div', { class: 'leave' },
    h('div', { class: 'window-row' }, 'Notify me',
      h('input', { type: 'number', min: 1, max: 60, value: tr.lead, 'aria-label': 'Minutes of warning', onchange: (e) => { tr.lead = Math.min(60, Math.max(1, Math.round(Number(e.target.value)) || 10)); changed(); } }), 'min before I need to leave. When the app is closed, start from',
      h('select', { 'aria-label': 'Starting place when the app is closed', onchange: (e) => { const p = state.places[Number(e.target.value)]; tr.origin = p ? { name: p.name, lat: p.lat, lng: p.lng } : null; changed(); } },
        h('option', { value: '-1', selected: originIdx < 0 }, state.places.length ? 'choose a saved place' : 'save a place first'),
        ...state.places.map((p, i) => h('option', { value: String(i), selected: i === originIdx }, p.name)))),
    typeof status === 'string' ? h('div', { class: 'note' }, status) : status);
}

// When leave alerts are on and location is already allowed, note where you are each time the app opens.
// The server uses a position newer than 30 minutes as your starting point; otherwise your chosen saved place.
async function refreshFixQuietly(mayAsk = false) {
  if (!state.alertsOn || !navigator.geolocation) return;
  try {
    const perm = navigator.permissions ? await navigator.permissions.query({ name: 'geolocation' }) : { state: 'prompt' };
    if (perm.state === 'granted' || (mayAsk && perm.state === 'prompt')) await getFix();
  } catch {}
}

// Find the appointment's location on the map (a saved place with a matching name wins), then plan to arrive by its start.
async function routeToEvent(ev) {
  tripPlan = null; tripMsg = `Finding "${ev.location}" on the map…`; renderTripOut();
  const loc = ev.location.toLowerCase();
  let place = state.places.find((p) => p.name.toLowerCase() === loc) || state.places.find((p) => p.name.length > 2 && loc.includes(p.name.toLowerCase()));
  try {
    if (!place) {
      const r = await fetch(`/api/geocode?q=${encodeURIComponent(ev.location)}`);
      const body = await r.json();
      if (!r.ok) throw new Error(body.detail || body.error);
      place = body.place;
    }
  } catch (e) { tripMsg = `Could not look up the location: ${e.message}`; return renderTripOut(); }
  if (!place) { tripMsg = `Could not find "${ev.location}" on the map. Search for it under To, then tap Find public transport route.`; return renderTripOut(); }
  tripTo = place; tripFor = ev; renderTripInputs();
  await planTrip(ev.start);
}

async function disconnectCalendar() {
  try { await fetch('/api/google/logout', { method: 'POST' }); } catch {}
  cal = { signedIn: false }; renderCal();
}

// ---------- notification log ----------
// "Received" is recorded on this phone by the service worker each time a notification arrives.
// "Sent" is the server's record of departure notifications it handed to the push service (201 means accepted).
let serverLog = [];
const stamp = (ts) => `${sgDate(ts) === sgDate() ? 'Today' : new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short' })} ${clock(ts)}`;
async function receivedLog() {
  try { const r = await (await caches.open('mb-log')).match('/__log'); const weekAgo = Date.now() - 7 * DAY; return r ? (await r.json()).filter((e) => e && e.t > weekAgo) : []; } catch { return []; }
}
async function renderLog() {
  const out = $('log-out');
  if (!out) return;
  const got = await receivedLog();
  const row = (e, text) => h('li', {}, h('small', {}, stamp(e.t)), ` ${text}`);
  let sched = null, serverBuild = null;
  try { const s = await (await fetch('/api/status')).json(); sched = s.scheduler; serverBuild = s.build || null; } catch {}
  const schedLine = !sched ? null
    : sched.lastRun == null ? 'Cloudflare schedule: no run recorded yet (recorded every 10 minutes). If this stays, the Cron Trigger is missing.'
      : `Cloudflare schedule: last recorded run ${sched.lastRun} (${sched.minutesAgo} min ago)${sched.healthy ? '' : '. It should run every minute, so it looks stopped: check the Cron Trigger in Cloudflare.'}${sched.lastError ? ` Last error: ${sched.lastError}.` : ''}`;
  swap(out, ...[
    h('div', { class: 'note' }, `App version: ${APP_BUILD}`, serverBuild && serverBuild !== APP_BUILD ? h('button', { type: 'button', class: 'link', onclick: () => location.reload() }, ' Update available: tap to reload') : null),
    schedLine ? h('div', { class: 'note' }, schedLine) : null,
    h('div', { class: 'log-head' }, h('span', {}, `Received on this phone, past week (${got.length})`), got.length ? h('button', { type: 'button', class: 'link', onclick: async () => { try { await caches.delete('mb-log'); } catch {} renderLog(); } }, 'Clear') : null),
    got.length ? h('ul', { class: 'log-list' }, got.map((e) => row(e, `${e.title}${e.body ? `: ${e.body.replace(/\n/g, ' · ')}` : ''}`))) : h('div', { class: 'note' }, 'Nothing received yet.'),
    h('div', { class: 'log-head' }, h('span', {}, `Departure notifications sent by the server, past week (${serverLog.length})`)),
    serverLog.length ? h('ul', { class: 'log-list' }, serverLog.filter((e) => e.t > Date.now() - 7 * DAY).map((e) => row(e, `${e.title} (${e.kind}; ${e.status >= 200 && e.status < 300 ? 'accepted for delivery' : `failed, code ${e.status}`})`))) : h('div', { class: 'note' }, 'None yet.')].filter(Boolean));
}

// ---------- the Buses page: a full-screen map ----------
// The map (OneMap, the government's free map) fills the page and opens on where you are. Zoom in and every bus stop in view
// shows as a dot; your own stops are green and carry their next bus beside them. Tap a dot to see its live times in the
// panel at the bottom, and add it if you like. The map library (Leaflet) is fetched the first time the page opens.
const SG_CENTRE = [1.3521, 103.8198];
const SHOW_STOPS_FROM_ZOOM = 16;   // below this, stops would be too dense to tap
let preview = null, previewTimer = null;   // live bus times for the stop tapped on the map: { code, at, data | error }
let leafletReady = null, stopMap = null, stopRenderer = null, stopLayer = null, labelLayer = null, youLayer = null, placeLayer = null;
let mapTimer = null, mapPicked = null, mapSearchTimer = null, areaStops = [];
function loadLeaflet() {
  if (window.L) return Promise.resolve();
  if (leafletReady) return leafletReady;
  leafletReady = new Promise((resolve, reject) => {
    const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
    const js = document.createElement('script'); js.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
    js.onload = () => resolve(); js.onerror = () => { leafletReady = null; reject(new Error('Could not load the map. Check your connection and reopen the app.')); };
    document.head.append(css, js);
  });
  return leafletReady;
}

// ---- the pull-up panel ----
// Three heights: "peek" (one line: your soonest bus), "half" and "full". Drag the grip, or tap it to open and close.
const sheet = $('sheet'), sheetBody = $('sheet-body');
const PEEK_PX = 72;
let sheetSize = 'peek';
function sheetHeights() {
  const page = $('page-bus').clientHeight || window.innerHeight;
  return { peek: PEEK_PX, half: Math.round(page * 0.5), full: Math.max(PEEK_PX, page - 70) };   // full stops below the search box
}
function applySheet(px) {
  $('page-bus').style.setProperty('--sheet-h', `${Math.round(px)}px`);
  sheet.style.setProperty('--sheet-h', `${Math.round(px)}px`);
}
// Opening the panel adds a step to the phone's history, so the phone's Back button (or back gesture) closes it again
// instead of leaving the app. Closing it any other way removes that step, so Back never has to be pressed twice.
let panelInHistory = false, skipNextPop = false;
// The map view as it was just before the panel opened, so closing the panel can put it back. If you move the map yourself
// while the panel is open, that view is dropped and the map stays where you left it.
let viewBeforePanel = null;
window.addEventListener('popstate', () => {
  if (skipNextPop) { skipNextPop = false; return; }
  if (panelInHistory) { panelInHistory = false; if (sheetSize !== 'peek') setSheet('peek'); }
});
function setSheet(size) {
  const was = sheetSize;
  if (was === 'peek' && size !== 'peek') {
    if (!panelInHistory) { history.pushState({ panel: true }, ''); panelInHistory = true; }
    if (stopMap) { const c = stopMap.getCenter(); viewBeforePanel = { lat: c.lat, lng: c.lng, z: stopMap.getZoom() }; }
  }
  if (was !== 'peek' && size === 'peek') {
    if (panelInHistory) { panelInHistory = false; skipNextPop = true; history.back(); }
    // Back to the full-screen map: let go of any stop you were looking at, and put the map back where it was before the panel opened.
    if (mapPicked) { mapPicked = null; showPick(); loadMapStops(); }
    if (stopMap && viewBeforePanel) stopMap.setView([viewBeforePanel.lat, viewBeforePanel.lng], viewBeforePanel.z, { animate: !window.matchMedia('(prefers-reduced-motion: reduce)').matches });
    viewBeforePanel = null;
  }
  sheetSize = size;
  sheet.dataset.size = size;
  $('page-bus').dataset.sheet = size;
  $('sheet-grip').setAttribute('aria-expanded', String(size !== 'peek'));
  applySheet(sheetHeights()[size]);
}
{
  const grip = $('sheet-grip');
  let start = null, moved = false;
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    start = { y: e.clientY, h: sheet.getBoundingClientRect().height, at: Date.now() }; moved = false;
  });
  grip.addEventListener('pointermove', (e) => {
    if (!start) return;
    const dy = e.clientY - start.y;
    if (!moved) { if (Math.abs(dy) < 6) return; moved = true; grip.setPointerCapture(e.pointerId); sheet.classList.add('dragging'); }
    const { peek, full } = sheetHeights();
    applySheet(Math.min(full, Math.max(peek, start.h - dy)));
  });
  const end = (e) => {
    if (!start) return;
    const s0 = start; start = null;
    sheet.classList.remove('dragging');
    if (!moved) return setSheet(sheetSize === 'peek' ? 'half' : 'peek');   // a tap opens or closes
    const hNow = sheet.getBoundingClientRect().height, v = (s0.y - e.clientY) / Math.max(1, Date.now() - s0.at);   // px per ms, upwards positive
    const hs = sheetHeights();
    let size = Object.entries(hs).sort((a, b) => Math.abs(a[1] - hNow) - Math.abs(b[1] - hNow))[0][0];
    if (v > 0.6) size = hNow > hs.half ? 'full' : 'half';            // a flick up goes one step further
    else if (v < -0.6) size = hNow < hs.half ? 'peek' : 'half';      // a flick down too
    setSheet(size);
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  grip.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSheet(sheetSize === 'peek' ? 'half' : 'peek'); } });
  window.addEventListener('resize', () => setSheet(sheetSize));
}

// The one line shown on the grip: the stop you tapped, or the soonest of your buses.
function soonest(stop) {   // { svc, m } for the stop's soonest followed bus (any bus if none is followed), or null
  const a = arrivals[stop.code];
  if (!a || !a.services) return null;
  const pool = (stop.followed || []).length ? a.services.filter((s) => stop.followed.includes(s.service)) : a.services;
  let best = null;
  for (const svc of pool) for (const b of svc.buses || []) { const m = minsFrom(b.eta); if (!best || m < best.m) best = { svc: svc.service, m }; }
  return best;
}
function renderPeek() {
  const box = $('sheet-peek');
  if (mapPicked) {
    return box.replaceChildren(
      h('button', { type: 'button', class: 'back', onclick: (e) => { e.stopPropagation(); mapPicked = null; showPick(); loadMapStops(); } }, '← Your stops'),
      h('span', { class: 'peek-main' }, mapPicked.name));
  }
  if (!state.stops.length) return box.replaceChildren(h('span', { class: 'peek-main' }, 'No stops yet: tap a stop on the map'));
  let best = null;
  for (const st of state.stops) { const b = soonest(st); if (b && (!best || b.m < best.m)) best = { ...b, stop: st }; }
  box.replaceChildren(
    h('span', { class: 'peek-main' }, best ? [`${best.stop.name} · `, h('b', {}, `${best.svc} ${best.m <= 0 ? 'arriving' : `in ${best.m} min`}`)] : 'Your stops'),
    h('span', { class: 'peek-side' }, `${state.stops.length} stop${state.stops.length > 1 ? 's' : ''}`));
}
// Which part of the panel shows: the tapped stop's live times, or your stops.
function showPick() {
  $('map-pick').hidden = !mapPicked;
  $('mystops').hidden = Boolean(mapPicked);
  renderPeek();
  if (mapPicked) mapPickPanel(); else stopPreview();
}

function mapPickPanel() {
  const box = $('map-pick');
  if (!mapPicked) return;
  const have = state.stops.some((x) => x.code === mapPicked.code);
  if (!preview || preview.code !== mapPicked.code) loadPreview(mapPicked.code);
  box.replaceChildren(
    h('div', {}, h('div', { class: 'map-pick-name' }, mapPicked.name), h('div', { class: 'map-pick-sub' }, `${mapPicked.road ? `${mapPicked.road} · ` : ''}Stop ${mapPicked.code}`)),
    previewRows(),
    h('button', { type: 'button', class: 'add-it', disabled: have, onclick: () => addStop(mapPicked) }, have ? 'Already in your stops' : 'Add this stop'));
}
// Live arrivals for the tapped stop, drawn like a card in your stops, without bookmarking it. Refreshes every 20 s while shown.
async function loadPreview(code) {
  clearTimeout(previewTimer);
  if (!preview || preview.code !== code) preview = { code };
  try {
    const r = await fetch(`/api/arrivals?stop=${code}`);
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
    if (preview && preview.code === code) preview = { code, at: Date.now(), data: body };
  } catch (e) { if (preview && preview.code === code) preview = { code, at: preview.at, data: preview.data, error: e.message }; }
  if (!mapPicked || mapPicked.code !== code) return;
  const old = $('map-pick').querySelector('.map-preview');
  if (old) old.replaceWith(previewRows());
  previewTimer = setTimeout(() => { if (mapPicked && mapPicked.code === code && !document.hidden) loadPreview(code); }, REFRESH_MS);
}
function stopPreview() { clearTimeout(previewTimer); preview = null; }
function previewRows() {
  const box = h('div', { class: 'map-preview', 'aria-live': 'polite' });
  if (!preview || (!preview.data && !preview.error)) { box.append(h('div', { class: 'empty' }, 'Loading bus times…')); return box; }
  if (!preview.data) { box.append(h('div', { class: 'empty' }, `Couldn't load bus times (${preview.error}). Retrying…`)); return box; }
  const services = preview.data.services || [];
  if (!services.length) box.append(h('div', { class: 'empty' }, 'No service right now. Buses may not be running at this hour.'));
  const asStop = { threshold: 10, code: preview.code };   // not a saved stop: highlight buses within 10 min, as a new stop would
  for (const svc of services) box.append(serviceRow(asStop, svc, false, false));
  box.append(h('div', { class: 'map-preview-at' }, preview.error ? 'Showing last known times; refresh failed.' : `Updated ${new Date(preview.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })} · refreshes every 20 s`));
  return box;
}
// Choosing a stop opens the panel halfway and centres the stop in the map that is still showing above it.
function pickStop(st) {
  mapPicked = st;
  if (sheetSize === 'peek') setSheet('half');
  showPick();
  loadMapStops();
  centreOnPicked();
}
function centreOnPicked() {
  if (!stopMap || !mapPicked) return;
  requestAnimationFrame(() => {
    if (!mapPicked) return;
    stopMap.invalidateSize({ pan: false });
    // Aim at the middle of the part of the map the panel leaves uncovered, not the middle of the whole page. Uses the height the
    // panel is heading to, since it may still be sliding open.
    const shift = (sheetHeights()[sheetSize] - 60) / 2;
    const p = stopMap.project([mapPicked.lat, mapPicked.lng], stopMap.getZoom()).add([0, shift]);
    stopMap.panTo(stopMap.unproject(p, stopMap.getZoom()), { animate: !window.matchMedia('(prefers-reduced-motion: reduce)').matches, duration: 0.3 });
  });
}

// ---- the dots, and the live times beside your stops ----
async function loadMapStops() {
  if (!stopMap) return;
  if (stopMap.getZoom() < SHOW_STOPS_FROM_ZOOM) {
    stopLayer.clearLayers(); areaStops = [];
    // Zoomed out, only the stops of the route on show can be tapped: invisible targets under its dots (which ignore taps).
    for (const st of routeStops) {
      L.circleMarker([st.lat, st.lng], { renderer: stopRenderer, bubblingMouseEvents: false, radius: 7, opacity: 0, fillOpacity: 0 })
        .on('click', () => pickStop(st)).addTo(stopLayer);
    }
    refreshLabels(); return;
  }
  const b = stopMap.getBounds();
  try {
    const r = await (await fetch(`/api/stops/area?box=${[b.getSouth(), b.getWest(), b.getNorth(), b.getEast()].map((v) => v.toFixed(5)).join(',')}`)).json();
    areaStops = r.stops || [];
  } catch { return; }
  stopLayer.clearLayers();
  let learned = false;
  for (const st of areaStops) {
    const mine = state.stops.find((x) => x.code === st.code), picked = mapPicked && mapPicked.code === st.code;
    if (mine && !mine.lat) { mine.lat = st.lat; mine.lng = st.lng; learned = true; }   // remember where your stops are, for their labels
    // bubblingMouseEvents: false stops the tap from also reaching the map, whose own tap handler would clear the choice at once.
    // The renderer's tolerance makes each dot accept taps a little outside its edge, so a fingertip finds it easily.
    L.circleMarker([st.lat, st.lng], { renderer: stopRenderer, bubblingMouseEvents: false, radius: picked ? 11 : 8, weight: 2, color: '#0f172a', fillOpacity: 1, fillColor: picked ? '#fbbf24' : mine ? '#4ade80' : '#38bdf8' })
      .on('click', () => pickStop(st))
      .addTo(stopLayer);
  }
  if (learned) save();
  refreshLabels();
}
// "74 · 3 min" beside each of your stops in view, refreshed with the bus times. Shown only when zoomed in, so they never crowd.
function refreshLabels() {
  if (!stopMap || !labelLayer) return;
  labelLayer.clearLayers();
  if (stopMap.getZoom() < SHOW_STOPS_FROM_ZOOM - 1) return;
  for (const st of state.stops) {
    if (!st.lat) continue;
    const best = soonest(st);
    const text = best ? `${best.svc} · ${best.m <= 0 ? 'Arr' : `${best.m} min`}` : 'no bus';
    const el = h('span', { class: best && best.m <= st.threshold ? '' : 'quiet' }, text);
    L.marker([st.lat, st.lng], { icon: L.divIcon({ className: 'stop-label', html: el, iconSize: null }), interactive: true, bubblingMouseEvents: false, keyboard: false })
      .on('click', () => pickStop({ code: st.code, name: st.name, lat: st.lat, lng: st.lng }))
      .addTo(labelLayer);
  }
}
function showYou(fix) {
  youLayer.clearLayers();
  L.circleMarker([fix.lat, fix.lng], { radius: 7, weight: 3, color: '#fff', fillColor: '#2563eb', fillOpacity: 1, interactive: false }).addTo(youLayer);
}

// ---- opening the map: where you are, every time the app opens ----
async function initMap() {
  try { await loadLeaflet(); } catch (e) { $('sheet-peek').replaceChildren(h('span', { class: 'peek-main' }, e.message)); return; }
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('mybuses.mapView')); } catch {}
  // zoomSnap 0.25: zoom can rest between whole levels, so the one-finger zoom below moves smoothly.
  stopMap = L.map('map', { zoomControl: false, zoomSnap: 0.25, maxBounds: [[1.13, 103.55], [1.50, 104.15]], minZoom: 11, maxZoom: 19 });
  oneFingerZoom();
  L.tileLayer('https://www.onemap.gov.sg/maps/tiles/Default/{z}/{x}/{y}.png', { maxZoom: 19, detectRetina: true,
    attribution: '<a href="https://www.onemap.gov.sg/" target="_blank" rel="noopener">OneMap</a> © contributors | <a href="https://www.sla.gov.sg/" target="_blank" rel="noopener">Singapore Land Authority</a>' }).addTo(stopMap);
  stopRenderer = L.canvas({ padding: 0.5, tolerance: 12 });
  // The route is drawn in its own layer above the stop dots, so it stays visible. That layer lets taps through, so the stop
  // dots under it (shown once zoomed in) can still be tapped for their bus times.
  const routePane = stopMap.createPane('route'); routePane.style.zIndex = 450; routePane.style.pointerEvents = 'none';
  routeRenderer = L.canvas({ pane: 'route', padding: 0.5, tolerance: 12 });
  routeLayer = L.layerGroup().addTo(stopMap); arrowLayer = L.layerGroup().addTo(stopMap);
  stopMap.on('zoomend', () => { if (routePts.length) drawArrows(); });
  placeLayer = L.layerGroup().addTo(stopMap); stopLayer = L.layerGroup().addTo(stopMap); labelLayer = L.layerGroup().addTo(stopMap); youLayer = L.layerGroup().addTo(stopMap);
  stopMap.on('dragstart', () => { viewBeforePanel = null; });   // you moved the map yourself: closing the panel leaves it there
  stopMap.on('moveend', () => {
    clearTimeout(mapTimer); mapTimer = setTimeout(loadMapStops, 200);
    const c = stopMap.getCenter(); try { localStorage.setItem('mybuses.mapView', JSON.stringify({ lat: c.lat, lng: c.lng, z: stopMap.getZoom() })); } catch {}
  });
  // Tapping empty map puts the panel away: it clears the stop you were looking at and closes the panel to its one line.
  // (Leaflet does not count a drag as a tap, so panning the map leaves the panel as it is.)
  stopMap.on('click', () => {
    showMapResults([]);
    if (sheetSize !== 'peek') setSheet('peek');   // closing also clears the chosen stop and returns the map to you
    else if (mapPicked) { mapPicked = null; showPick(); loadMapStops(); }
  });
  if ('ResizeObserver' in window) { let lastH = 0; new ResizeObserver(() => { const hgt = $('map').offsetHeight; if (Math.abs(hgt - lastH) < 2) return; lastH = hgt; stopMap.invalidateSize(); }).observe($('map')); }
  // Show something at once (where you last looked, or all of Singapore), then move to where you are as soon as the phone says.
  if (saved && saved.lat) stopMap.setView([saved.lat, saved.lng], saved.z || 16); else stopMap.setView(SG_CENTRE, 12);
  goToMe(false);
}
async function goToMe(fromButton, keepZoom = false) {   // keepZoom: stay at your zoom (at least street level) rather than jumping to 17
  if (!stopMap) return;
  try {
    const fix = await getFix();
    stopMap.setView([fix.lat, fix.lng], keepZoom ? Math.max(SHOW_STOPS_FROM_ZOOM, stopMap.getZoom()) : 17, { animate: !window.matchMedia('(prefers-reduced-motion: reduce)').matches });
    showYou(fix);
  }
  catch (e) { if (fromButton) $('sheet-peek').replaceChildren(h('span', { class: 'peek-main' }, e.message)); }
}
$('map-locate').addEventListener('click', () => goToMe(true));

// ---- a bus's route: its stops in order, joined by a line, with a chip saying where it goes ----
// LTA gives the stops of each route but not the roads between them, so the line goes straight from stop to stop.
let routeLayer = null, routeRenderer = null, route = null;   // route: { service, stop, direction, directions }
const routeChip = $('route-chip');
async function showRoute(service, code, dir) {
  if (!stopMap) return;
  // The panel stays open (only a full-height panel drops to half, so the map can show the route above it).
  if (sheetSize === 'full') setSheet('half');
  viewBeforePanel = null;   // closing the panel afterwards leaves the route in view, rather than jumping back
  route = { service, stop: code };
  markRouteRows();
  routeLayer.clearLayers(); routePts = []; routeStops = []; arrowLayer.clearLayers();
  routeChip.hidden = false;
  routeChip.replaceChildren(h('span', { class: 'route-what' }, h('b', {}, service), ' Loading route…'), closeRouteBtn());
  let st, r;
  try {
    const res = await fetch(`/api/bus-route?service=${encodeURIComponent(service)}&stop=${encodeURIComponent(code || '')}${dir ? `&dir=${dir}` : ''}`);
    st = res.status; r = await res.json();
  } catch { st = 0; r = {}; }
  if (!route || route.service !== service || route.stop !== code) return;   // another route was asked for meanwhile
  if (st !== 200) {
    route = null; markRouteRows();   // nothing is drawn, so nothing is highlighted, and tapping the row again tries again
    routeChip.replaceChildren(h('span', { class: 'route-what' }, h('b', {}, service), ' ', r.preparing ? 'Bus routes are still being downloaded. Try again in a few minutes.' : r.error || 'Could not load the route.'), closeRouteBtn());
    return;
  }
  route = { service, stop: code, direction: r.direction, directions: r.directions };
  const pts = r.stops.filter((s) => s.lat).map((s) => [s.lat, s.lng]);
  L.polyline(pts, { renderer: routeRenderer, color: '#f472b6', weight: 5, opacity: 0.45, interactive: false }).addTo(routeLayer);
  r.stops.forEach((s, i) => {
    if (!s.lat) return;
    const here = i === r.at;
    L.circleMarker([s.lat, s.lng], { renderer: routeRenderer, interactive: false, radius: here ? 9 : 5, weight: here ? 3 : 2, color: here ? '#0f172a' : '#f472b6', opacity: here ? 1 : 0.7, fillColor: here ? '#fbbf24' : '#fff', fillOpacity: here ? 1 : 0.7 })
      .addTo(routeLayer);
  });
  routeChip.replaceChildren(...[
    h('span', { class: 'route-what' }, h('b', {}, service), ' to ', h('span', { class: 'route-to' }, r.to), h('small', {}, `${r.stops.length} stops`)),
    r.directions > 1 ? h('button', { type: 'button', class: 'route-flip', 'aria-label': 'Show the other direction', onclick: () => showRoute(service, code, r.direction === 1 ? 2 : 1) }, '⇄') : null,
    closeRouteBtn()].filter(Boolean));
  routePts = pts; drawArrows();
  routeStops = r.stops.filter((x) => x.lat); loadMapStops();
  // Zoom out a fixed amount from your view, to show more of the route, with the stop you came from centred. Your zoom
  // before the first route is kept (switching buses or directions doesn't zoom out further), for when the route is put away.
  const from = r.stops[r.at];
  if (from && from.lat) {
    if (!routeView) routeView = { z: stopMap.getZoom() };
    routeView.lat = from.lat; routeView.lng = from.lng;
    centreStopAt(from, Math.max(stopMap.getMinZoom(), routeView.z - ROUTE_ZOOM_OUT));
  }
}
// Arrows along the route show which way the bus goes: one in the middle of each gap between stops that is long enough on
// screen to hold one, so they never crowd when zoomed out. Redrawn when the zoom changes.
let routePts = [], arrowLayer = null, routeStops = [];   // routeStops: the route's stops, tappable when zoomed out
function drawArrows() {
  if (!arrowLayer) return;
  arrowLayer.clearLayers();
  const z = stopMap.getZoom();
  for (let i = 1; i < routePts.length; i += 1) {
    const a = stopMap.project(routePts[i - 1], z), b = stopMap.project(routePts[i], z);
    const dx = b.x - a.x, dy = b.y - a.y;
    if (Math.hypot(dx, dy) < 44) continue;
    const deg = Math.round((Math.atan2(dy, dx) * 180) / Math.PI);
    const mid = [(routePts[i - 1][0] + routePts[i][0]) / 2, (routePts[i - 1][1] + routePts[i][1]) / 2];
    L.marker(mid, { pane: 'route', interactive: false, keyboard: false, icon: L.divIcon({ className: 'route-arrow', iconSize: [16, 16], iconAnchor: [8, 8],
      html: `<svg viewBox="0 0 16 16" width="16" height="16" style="transform:rotate(${deg}deg)"><path d="M4 2.5 11 8 4 13.5" fill="none" stroke="#f472b6" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>` }) })
      .addTo(arrowLayer);
  }
}
function closeRouteBtn() { return h('button', { type: 'button', class: 'route-close', 'aria-label': 'Hide the route', onclick: hideRoute }, '✕'); }
// Highlight the row(s) for the route on the map, in the route's colour, and no others.
function markRouteRows() {
  const key = route ? `${route.stop}|${route.service}` : null;
  for (const el of document.querySelectorAll('[data-route]')) { const on = el.dataset.route === key; el.classList.toggle('route-on', on); el.setAttribute('aria-pressed', String(on)); }
}
// Put the stop in the middle of the part of the map the panel leaves uncovered, at zoom z.
function centreStopAt(st, z) {
  stopMap.invalidateSize({ pan: false });
  const p = stopMap.project([st.lat, st.lng], z).add([0, (sheetHeights()[sheetSize] - 60) / 2]);
  stopMap.setView(stopMap.unproject(p, z), z, { animate: !window.matchMedia('(prefers-reduced-motion: reduce)').matches });
}
const ROUTE_ZOOM_OUT = 2;   // zoom levels: each one shows twice as far in every direction
let routeView = null;       // { z, lat, lng }: your zoom before the route, and the stop the route was shown from
function hideRoute() {
  // Back to your zoom from before the route, with that stop centred.
  if (routeView && stopMap && routeView.lat) centreStopAt(routeView, routeView.z);
  routeView = null;
  route = null; markRouteRows(); routeStops = []; loadMapStops(); routePts = []; if (routeLayer) routeLayer.clearLayers(); if (arrowLayer) arrowLayer.clearLayers(); routeChip.hidden = true; routeChip.replaceChildren(); }

// ---- one-finger zoom, as in Google Maps: double-tap and hold, then slide down to zoom in or up to zoom out ----
// A plain double-tap zooms in one level. Leaflet has neither on touch screens in this form, so the map's touches are
// watched here first (capture phase) and kept from Leaflet while this gesture is going on, so the map does not also pan.
const ZOOM_PX_PER_LEVEL = 120;   // slide this far for one zoom level
const ZOOM_DOWN_ZOOMS_IN = true; // Google Maps' way round
function oneFingerZoom() {
  const el = stopMap.getContainer();
  let lastTap = null, g = null, swallowClick = 0;   // g: the gesture in progress
  const fingers = new Set();
  const pt = (e) => stopMap.mouseEventToContainerPoint(e);
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return;
    if (g && g.done) g = null;
    fingers.add(e.pointerId);
    if (fingers.size > 1) { g = null; lastTap = null; return; }   // two fingers: Leaflet's pinch
    const now = Date.now(), p = { x: e.clientX, y: e.clientY };
    if (lastTap && now - lastTap.t < 300 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 40) {
      g = { id: e.pointerId, y: e.clientY, z: stopMap.getZoom(), at: pt(e), moved: false };
      lastTap = null;
      e.stopPropagation(); e.preventDefault();
    }
  }, true);
  el.addEventListener('pointermove', (e) => {
    if (!g || g.done || e.pointerId !== g.id) return;
    e.stopPropagation(); e.preventDefault();
    const dy = e.clientY - g.y;
    if (!g.moved && Math.abs(dy) < 8) return;
    g.moved = true;
    const z = g.z + ((ZOOM_DOWN_ZOOMS_IN ? 1 : -1) * dy) / ZOOM_PX_PER_LEVEL;
    stopMap.setZoomAround(g.at, Math.min(stopMap.getMaxZoom(), Math.max(stopMap.getMinZoom(), z)), { animate: false });
  }, true);
  const end = (e) => {
    fingers.delete(e.pointerId);
    if (g && !g.done && e.pointerId === g.id) {
      e.stopPropagation(); e.preventDefault();
      if (!g.moved && e.type === 'pointerup') stopMap.setZoomAround(g.at, Math.min(stopMap.getMaxZoom(), Math.round(g.z) + 1));   // plain double-tap
      viewBeforePanel = null;   // you moved the map yourself
      g.done = true; swallowClick = Date.now();   // its touchend, which follows, is kept from Leaflet too
      return;
    }
    if (e.type === 'pointerup' && fingers.size === 0) lastTap = { t: Date.now(), x: e.clientX, y: e.clientY };
  };
  el.addEventListener('pointerup', end, true);
  el.addEventListener('pointercancel', end, true);
  // On phones Leaflet listens to touch events (sent just after the pointer events above): keep this gesture's from it too.
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
    el.addEventListener(type, (e) => {
      if (!g) return;
      e.stopPropagation(); if (type === 'touchmove' && e.cancelable) e.preventDefault();
      if ((type === 'touchend' || type === 'touchcancel') && g.done) g = null;
    }, { capture: true, passive: false });
  }
  // The second tap must not also count as a tap on the map (which would close the panel), nor as Leaflet's own
  // double-tap zoom (which would zoom a second time). A mouse double-click still zooms as before.
  for (const type of ['click', 'dblclick']) el.addEventListener(type, (e) => { if (Date.now() - swallowClick < 400) { e.stopPropagation(); e.preventDefault(); } }, true);
}

// ---- search: bus stops (by name or code) and places (addresses, buildings, postal codes) together ----
const mapResults = $('map-results');
function showMapResults(items) { mapResults.hidden = !items.length; mapResults.replaceChildren(...items); }
function goToStop(s) {
  showMapResults([]); $('map-q').value = ''; $('map-q').blur();   // blur closes the phone keyboard so the map has the room
  if (!stopMap) return;
  placeLayer.clearLayers();
  stopMap.setView([s.lat, s.lng], 18);
  pickStop(s);
}
function goToPlace(p) {
  showMapResults([]); $('map-q').value = ''; $('map-q').blur();
  if (!stopMap) return;
  placeLayer.clearLayers();
  L.circleMarker([p.lat, p.lng], { radius: 10, weight: 3, color: '#fff', fillColor: '#f87171', fillOpacity: 1, interactive: false }).addTo(placeLayer);
  mapPicked = null; showPick();
  stopMap.setView([p.lat, p.lng], 17);
}
$('map-q').addEventListener('input', () => {
  clearTimeout(mapSearchTimer);
  mapSearchTimer = setTimeout(async () => {
    const term = $('map-q').value.trim();
    if (term.length < 2) return showMapResults([]);
    const [stopsR, placesR] = await Promise.allSettled([
      fetch(`/api/stops?q=${encodeURIComponent(term)}`).then((r) => r.json()),
      fetch(`/api/places?q=${encodeURIComponent(term)}`).then(async (r) => { const b = await r.json(); if (!r.ok) throw new Error(b.detail || b.error || `HTTP ${r.status}`); return b; }),
    ]);
    if ($('map-q').value.trim() !== term) return;   // a newer search has started
    const stops = stopsR.status === 'fulfilled' ? (stopsR.value.stops || []).filter((s) => s.lat).slice(0, 5) : [];
    const places = placesR.status === 'fulfilled' ? (placesR.value.places || []).slice(0, 5) : [];
    const items = [];
    if (stops.length) items.push(h('li', { class: 'group' }, 'Bus stops'), ...stops.map((s) => h('li', {}, h('button', { type: 'button', onclick: () => goToStop(s) }, `${s.name} `, h('small', {}, `· ${s.road ? `${s.road} · ` : ''}${s.code}`)))));
    if (places.length) items.push(h('li', { class: 'group' }, 'Places'), ...places.map((p) => h('li', {}, h('button', { type: 'button', onclick: () => goToPlace(p) }, `${p.name} `, h('small', {}, p.address && p.address !== p.name ? `· ${p.address}` : '')))));
    if (!items.length) items.push(h('li', { class: 'note' }, stopsR.status === 'rejected' && placesR.status === 'rejected' ? 'Search failed. Check your connection.' : 'Nothing found. Check the spelling, or try the stop code or postal code.'));
    showMapResults(items);
  }, 300);
});
$('map-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') { const first = mapResults.querySelector('button'); if (first) first.click(); } });
$('map-q').addEventListener('search', () => { if (!$('map-q').value) showMapResults([]); });   // the box's own clear (✕) button

// ---------- pages: Buses and Trips ----------
// The two pages sit side by side in a sideways-scrolling strip that snaps to one page. Swiping drags the strip with the finger,
// and the highlight behind the tabs moves in step with it. Tapping a tab scrolls the strip smoothly.
const pager = $('pager'), pill = $('tab-pill');
const pages = { bus: $('page-bus'), trip: $('page-trip') };
const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
let tripsReady = false;   // the Trips page exists only when the server has trip planning set up
let tab = 'bus';          // the page the user chose; remembered between visits
let sliding = false;
let settleTimer = null;
try { if (localStorage.getItem('mybuses.tab') === 'trip') tab = 'trip'; } catch {}
const maxScroll = () => pager.scrollWidth - pager.clientWidth;
const progress = () => (tripsReady && maxScroll() > 0 ? Math.min(1, Math.max(0, pager.scrollLeft / maxScroll())) : 0);   // 0 = Buses, 1 = Trips
function paintTabs() {
  const p = progress();
  pill.style.transform = `translateX(calc(${p.toFixed(4)} * (100% + 4px)))`;
  for (const b of document.querySelectorAll('#tabs button')) { const on = (b.dataset.tab === 'trip') === (p > 0.5); b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); }
}
// At rest the strip is exactly as tall as the page in view, so a short page has no empty space under it. While sliding, both pages show in full.
function fitHeight() { pager.style.height = sliding ? '' : `${pages[tripsReady ? tab : 'bus'].offsetHeight}px`; }
function settle() {
  sliding = false;
  if (tripsReady) { const now = progress() > 0.5 ? 'trip' : 'bus'; if (now !== tab) { tab = now; try { localStorage.setItem('mybuses.tab', tab); } catch {} } }
  paintTabs(); fitHeight();
}
pager.addEventListener('scroll', () => {
  if (!sliding) { sliding = true; fitHeight(); }
  paintTabs();
  clearTimeout(settleTimer); settleTimer = setTimeout(settle, 140);
}, { passive: true });
function showTab(next, smooth = false) {
  tab = next === 'trip' ? 'trip' : 'bus';
  try { localStorage.setItem('mybuses.tab', tab); } catch {}
  $('tabs').hidden = !tripsReady;
  pages.trip.hidden = !tripsReady;
  const left = tripsReady && tab === 'trip' ? maxScroll() : 0;
  if (smooth && !calm.matches && Math.abs(pager.scrollLeft - left) > 1) pager.scrollTo({ left, behavior: 'smooth' });
  else { pager.scrollTo({ left, behavior: 'instant' }); clearTimeout(settleTimer); settle(); }
}
for (const b of document.querySelectorAll('#tabs button')) b.addEventListener('click', () => showTab(b.dataset.tab, true));
// Swiping that starts outside the page panels (the empty space below a short page, the margins, the top bar) moves the pages too.
// Inside the panels the browser's own sideways scrolling does this; out here the finger is followed by hand, then the strip
// glides to the nearer page (or the next one, after a quick flick).
{
  let start = null, mode = null;   // mode: null until the direction is clear, then 'x' (ours) or 'y' (a normal page scroll)
  const outside = (t) => !t.closest('#pager, dialog, input, select, textarea');
  document.addEventListener('touchstart', (e) => {
    start = null; mode = null;
    if (!tripsReady || e.touches.length !== 1 || !outside(e.target)) return;
    const t = e.touches[0];
    if (t.clientX < 20 || t.clientX > window.innerWidth - 20) return;   // the phone's own back gesture lives at the edges
    start = { x: t.clientX, y: t.clientY, left: pager.scrollLeft, at: Date.now() };
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (!start) return;
    const t = e.touches[0], dx = t.clientX - start.x, dy = t.clientY - start.y;
    if (!mode) { if (Math.hypot(dx, dy) < 10) return; mode = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y'; if (mode === 'x') pager.style.scrollSnapType = 'none'; }
    if (mode !== 'x') return;
    pager.scrollLeft = Math.min(maxScroll(), Math.max(0, start.left - dx));   // follows the finger; the scroll handler moves the tab highlight
  }, { passive: true });
  const end = (e) => {
    if (!start || mode !== 'x') { start = null; return; }
    const t = e.changedTouches[0], dx = t.clientX - start.x, fast = Math.abs(dx) / Math.max(1, Date.now() - start.at) > 0.5;
    const from = start.left > maxScroll() / 2 ? 'trip' : 'bus';
    const next = Math.abs(dx) > pager.clientWidth / 2 || (fast && Math.abs(dx) > 30) ? (dx < 0 ? 'trip' : 'bus') : from;
    start = null; mode = null;
    showTab(next, true);
    setTimeout(() => { pager.style.scrollSnapType = ''; }, 450);   // snapping back on once the glide has finished
  };
  document.addEventListener('touchend', end, { passive: true });
  document.addEventListener('touchcancel', end, { passive: true });
}
if ('ResizeObserver' in window) { const ro = new ResizeObserver(() => { if (!sliding) fitHeight(); }); ro.observe(pages.bus); ro.observe(pages.trip); }
// Re-align after the width changes (rotation). Height-only changes, such as the browser's address bar sliding away or the keyboard opening, must not move the strip.
let lastWidth = window.innerWidth;
window.addEventListener('resize', () => { if (window.innerWidth !== lastWidth) { lastWidth = window.innerWidth; showTab(tab); } });
showTab(tab);

// ---------- logs: a button at the top right opens them ----------
$('logs-btn').addEventListener('click', () => { renderLog(); $('log-dialog').showModal(); });
$('log-close').addEventListener('click', () => $('log-dialog').close());
$('log-dialog').addEventListener('click', (e) => { if (e.target === $('log-dialog')) $('log-dialog').close(); });   // tap outside to close

// ---------- staying up to date ----------
// A phone keeps an installed app in memory for days, so it can go on running an old version after a deploy.
// Each time the app comes back into view, compare versions with the server and reload once if it has moved on.
async function updateIfStale() {
  try {
    const { build } = await (await fetch('/api/status')).json();
    if (!build || build === APP_BUILD || APP_BUILD === 'dev') return;
    if (sessionStorage.getItem('mybuses.reloadedFor') === build) return;   // already tried for this version: never loop
    sessionStorage.setItem('mybuses.reloadedFor', build);
    if (document.activeElement && /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName)) return;   // not while typing
    location.reload();
  } catch {}
}

// ---------- boot ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
// The Buses page is exactly the screen below the top bar; it needs the bar's height, which changes once the tabs appear.
{ const top = document.querySelector('.top'); const setTop = () => document.documentElement.style.setProperty('--top-h', `${top.offsetHeight}px`); setTop(); if ('ResizeObserver' in window) new ResizeObserver(() => { setTop(); setSheet(sheetSize); }).observe(top); }
setSheet('peek');
render();
initMap();
fixSeedNames();
initPush();
initTrips();
renderLog();
refreshAll();
setInterval(refreshAll, REFRESH_MS);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { updateIfStale(); refreshAll(); refreshFixQuietly(); schedulePushSync(); renderLog(); } });
