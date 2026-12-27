// Screen tests: drive the real app in a phone-sized Chromium, the way a thumb would, and check what the screen does.
//   npm run test:ui          (needs Playwright: CI installs it; locally: npm install --no-save playwright && npx playwright install chromium)
// The app runs against the same stand-in servers as the other tests (LTA, OneMap, push), and a stand-in for the map
// library (fake-leaflet.js), so no network or keys are needed. The real map drawing is not tested here.
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createRequire } from 'node:module';
let chromium;
try { ({ chromium } = await import('playwright')); }
catch { try { ({ chromium } = createRequire(import.meta.url)('playwright')); } catch {} }   // also finds a copy installed elsewhere (NODE_PATH)
if (!chromium) { console.error('Playwright is not installed. Run: npm install --no-save playwright && npx playwright install chromium'); process.exit(1); }

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const out = path.join(root, '.tmp', 'worker.ui.js');
mkdirSync(path.dirname(out), { recursive: true });
const build = spawnSync(process.execPath, [path.join(root, 'build-worker.mjs')], { env: { ...process.env, STOPS_FILE: path.join(root, 'test', 'fixtures', 'stops.json'), OUT_FILE: out, GIT_SHA: 'uitest00' }, encoding: 'utf8' });
if (build.status !== 0) { console.error(build.stdout + build.stderr); process.exit(1); }

let passed = 0, failed = 0;
const ok = (name, cond, extra = '') => { if (cond) passed += 1; else failed += 1; console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : extra); };

// --- the app and its stand-in servers
const lta = spawn(process.execPath, [path.join(root, 'test', 'stubs', 'lta-stub.mjs')], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 800));
const { server: onemap } = await import(pathToFileURL(path.join(root, 'test', 'stubs', 'onemap-stub.mjs')).href); onemap.listen(3288);
const push = await import(pathToFileURL(path.join(root, 'test', 'stubs', 'push-stub.mjs')).href); push.server.listen(3299);
const worker = (await import(pathToFileURL(out).href)).default;
const store = new Map();
const env = { LTA_ACCOUNT_KEY: 'testkey', LTA_BASE: 'http://127.0.0.1:3222/ltaodataservice', ONEMAP_BASE: 'http://127.0.0.1:3288', ONEMAP_EMAIL: 'me@example.com', ONEMAP_PASSWORD: 'pw',
  VAPID_PUBLIC_KEY: push.VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY: push.VAPID_PRIVATE_KEY, PUSH_TEST_HOST: '127.0.0.1:3299', DEDUPE_OFF: '1',
  KV: { get: async (k, t) => (store.has(k) ? (t === 'json' ? JSON.parse(store.get(k)) : store.get(k)) : null), put: async (k, v) => store.set(k, v), delete: async (k) => store.delete(k) } };
const PORT = 3703, APP = `http://localhost:${PORT}`;
const app = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const r = await worker.fetch(new Request(APP + req.url, { method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined }), env);
  res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
}).listen(PORT);
const fakeLeaflet = readFileSync(path.join(here, 'fake-leaflet.js'), 'utf8');

const browser = await chromium.launch();
const al = (id, days, from, to) => ({ id, days, dates: [], from, to, every: 5 });
const TWO_STOPS = { stops: [
  { code: '01012', name: 'Hotel Grand Pacific', lat: 1.29685, lng: 103.85254, followed: ['74'], threshold: 10, alarms: [al('a', [1, 2, 3, 4, 5], '07:30', '09:00'), al('b', [6, 0], '10:00', '11:00'), al('c', [1], '12:00', '13:00')] },
  { code: '83139', name: 'Bugis Stn', lat: 1.30012, lng: 103.85561, followed: ['74'], threshold: 10, alarms: [al('e', [2, 4], '17:30', '18:30')] }], alertsOn: true,
  places: [{ name: 'Office', address: '200 VICTORIA STREET', lat: 1.29911, lng: 103.8556 }] };

const HERE = { latitude: 1.2975, longitude: 103.853 };   // where the test phone says it is: near both test stops
// A phone: 400 x 700, touch, Singapore time. `permission` is what the notification prompt answers; `seed` is the saved app data.
async function phone({ seed = TWO_STOPS, permission = 'granted', granted = true } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 400, height: 700 }, hasTouch: true, isMobile: true, timezoneId: 'Asia/Singapore',
    geolocation: HERE, permissions: ['geolocation'] });
  const page = await ctx.newPage();
  page.setDefaultTimeout(5000);
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  await page.route('https://unpkg.com/**', (r) => (r.request().url().endsWith('.js') ? r.fulfill({ body: fakeLeaflet, contentType: 'text/javascript' }) : r.fulfill({ body: '', contentType: 'text/css' })));
  await page.addInitScript(([keys, seed, permission, granted]) => {
    const sub = { endpoint: 'http://127.0.0.1:3299/push/ui', toJSON() { return { endpoint: this.endpoint, keys }; }, unsubscribe: async () => true };
    let subscribed = granted;
    Object.defineProperty(ServiceWorkerRegistration.prototype, 'pushManager', { get: () => ({ getSubscription: async () => (subscribed ? sub : null), subscribe: async () => { subscribed = true; return sub; } }) });
    let perm = sessionStorage.getItem('perm') || (granted ? 'granted' : 'default');
    window.__asked = 0;
    Object.defineProperty(Notification, 'permission', { get: () => perm });
    Notification.requestPermission = async () => { window.__asked += 1; perm = permission; sessionStorage.setItem('perm', perm); return perm; };
    if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.clear(); localStorage.setItem('mybuses.v1', JSON.stringify(seed)); }
  }, [push.keys, seed, permission, granted]);
  await page.goto(APP); await page.waitForTimeout(2500);
  const cdp = await ctx.newCDPSession(page);
  const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  const drag = async (x1, y1, x2, y2, steps = 12) => { await touch('touchStart', x1, y1); for (let i = 1; i <= steps; i += 1) { await touch('touchMove', x1 + ((x2 - x1) * i) / steps, y1 + ((y2 - y1) * i) / steps); await page.waitForTimeout(16); } await touch('touchEnd'); await page.waitForTimeout(700); };
  const scrollY = () => page.evaluate(() => Math.round(window.scrollY));
  const box = (sel) => page.locator(sel).first().boundingBox();
  const settle = async () => { let last = -1; for (let i = 0; i < 30; i += 1) { const y = await scrollY(); if (y === last) return; last = y; await page.waitForTimeout(150); } };
  // Tap where the element is on screen now, without the test tool scrolling it into view first. If something else is on top of
  // that spot (the floating button, say), fail loudly instead of tapping the wrong thing.
  const tapHere = async (sel) => {
    const b = await box(sel), x = b.x + b.width / 2, y = b.y + b.height / 2;
    const hit = await page.locator(sel).first().evaluate((t, [x, y]) => { const e = document.elementFromPoint(x, y); return !!(e && (t === e || t.contains(e))); }, [x, y]);
    if (!hit) throw new Error(`${sel} is covered at the spot a finger would tap`);
    await page.touchscreen.tap(x, y);
  };
  // The pull-up panel: open it to "half" with a tap, or to "full" by dragging its grip to the top.
  const grip = async () => { const b = await box('#sheet-grip'); return [b.x + b.width / 2, b.y + 14]; };
  const sheetTo = async (size) => {
    for (let i = 0; i < 3 && (await page.locator('#sheet').getAttribute('data-size')) !== size; i += 1) {
      const [x, y] = await grip();
      if (size === 'full') await drag(x, y, x, 40, 10);
      else if (size === 'peek') await drag(x, y, x, 690, 10);
      else await page.touchscreen.tap(x, y);
      await page.waitForTimeout(400);
    }
  };
  const panelScroll = () => page.evaluate(() => Math.round(document.getElementById('sheet-body').scrollTop));
  const inPanel = async (sel) => page.locator(sel).first().evaluate((e) => {   // fully visible inside the panel's scrolling area (or its top, if taller)
    const r = e.getBoundingClientRect(), v = document.getElementById('sheet-body').getBoundingClientRect();
    return r.top >= v.top - 1 && Math.min(r.bottom, r.top + v.height) <= v.bottom + 1;
  });
  return { ctx, page, errors, drag, scrollY, box, tapHere, settle, sheetTo, panelScroll, inPanel, grip };
}
const onScreen = (b) => b && b.y >= 110 && b.y + Math.min(b.height, 480) <= 700;

// --- 1. Pages and tabs: tap a tab, swipe between pages; the highlight follows
{
  const { ctx, page, errors, drag, grip } = await phone();
  const shown = () => page.evaluate(() => ({ bus: document.getElementById('page-bus').getBoundingClientRect().left, trip: document.getElementById('page-trip').getBoundingClientRect().left, on: document.querySelector('#tabs button.on').dataset.tab }));
  ok('opens on the Buses page', (await shown()).on === 'bus' && (await shown()).bus === 0, JSON.stringify(await shown()));
  await page.locator('#tabs button[data-tab=trip]').tap(); await page.waitForTimeout(900);
  ok('tapping the Trips tab slides to Trips', (await shown()).on === 'trip' && (await shown()).trip === 0, JSON.stringify(await shown()));
  await drag(70, 300, 330, 300);
  ok('swiping right on the Trips page goes back to Buses', (await shown()).on === 'bus' && (await shown()).bus === 0, JSON.stringify(await shown()));
  const [gx, gy] = await grip();
  await drag(330, gy, 70, gy);
  ok('swiping left on the panel at the bottom of the map goes to Trips', (await shown()).on === 'trip', JSON.stringify(await shown()));
  ok('the Trips page is short enough to leave empty space below it', await page.evaluate(() => document.getElementById('trip').getBoundingClientRect().bottom < 600));
  await drag(80, 650, 320, 650);
  ok('swiping on the empty space below the Trips panel goes to Buses', (await shown()).on === 'bus' && (await shown()).bus === 0, JSON.stringify(await shown()));
  await drag(320, 35, 80, 35);
  ok('swiping on the top bar goes to Trips', (await shown()).on === 'trip' && (await shown()).trip === 0, JSON.stringify(await shown()));
  await drag(200, 650, 160, 652, 20);
  ok('a short, slow nudge outside the panels springs back', (await shown()).on === 'trip' && (await shown()).trip === 0, JSON.stringify(await shown()));
  ok('page snapping is back on after the swipe', await page.evaluate(() => document.getElementById('pager').style.scrollSnapType === ''));
  await page.reload(); await page.waitForTimeout(2500);
  ok('reopening the app returns to the last page', (await shown()).on === 'trip', JSON.stringify(await shown()));
  ok('no script errors (pages)', !errors.length, errors.join(' | '));
  await ctx.close();
}

// --- 2. The map page: opens where you are, fills the screen, shows your buses on the map
{
  const { ctx, page, errors } = await phone();
  const m = await page.evaluate(() => ({ centre: window.__map.c, zoom: window.__map.z, you: !!(window.__markers || []).length, docH: document.documentElement.scrollHeight, winH: innerHeight,
    map: document.getElementById('map').getBoundingClientRect().height, labels: (window.__labels || []).map((l) => l.o.icon.o.html.textContent).sort() }));
  ok('opens centred on where the phone is, at street level', JSON.stringify(m.centre) === JSON.stringify([HERE.latitude, HERE.longitude]) && m.zoom === 17, JSON.stringify(m));
  ok('the page fits the screen exactly: no page scrolling on the map', m.docH === m.winH, JSON.stringify(m));
  ok('the map takes most of the screen (at least 85%)', m.map / m.winH >= 0.85, JSON.stringify(m));
  ok('your stops show their next bus on the map', JSON.stringify(m.labels) === JSON.stringify(['74 · 4 min', '74 · 4 min']), JSON.stringify(m.labels));
  ok('the panel line shows your soonest bus', /Hotel Grand Pacific · 74 in 4 min/.test(await page.locator('#sheet-peek').innerText()) && /2 stops/.test(await page.locator('#sheet-peek').innerText()), await page.locator('#sheet-peek').innerText());
  ok('the panel starts closed, as one line', (await page.locator('#sheet').getAttribute('data-size')) === 'peek' && Math.round((await page.locator('#sheet').boundingBox()).height) === 72);
  ok('closed, nothing below the one line shows through', !(await page.locator('#mystops h2').isVisible()));
  ok('no script errors (map page)', !errors.length, errors.join(' | '));
  await ctx.close();
}

// --- 3. The pull-up panel: tap, drag, flick; the map controls stay above it
{
  const { ctx, page, errors, drag, grip, sheetTo } = await phone();
  const size = () => page.locator('#sheet').getAttribute('data-size');
  const [x, y] = await grip();
  await page.touchscreen.tap(x, y); await page.waitForTimeout(500);
  ok('tapping the panel opens it halfway', (await size()) === 'half' && (await page.locator('#sheet-grip').getAttribute('aria-expanded')) === 'true');
  const locate = await page.locator('#map-locate').boundingBox(), sh = await page.locator('#sheet').boundingBox();
  ok('"go to my location" moves up with the panel', locate.y + locate.height <= sh.y, `${JSON.stringify(locate)} ${JSON.stringify(sh)}`);
  await sheetTo('full');
  const full = await page.locator('#sheet').boundingBox(), search = await page.locator('#map-q').boundingBox();
  ok('dragging it to the top opens it fully, stopping below the search box', (await size()) === 'full' && full.y >= search.y + search.height, `${JSON.stringify(full)} ${JSON.stringify(search)}`);
  ok('fully open, the locate button steps out of the way', await page.locator('#map-locate').evaluate((e) => getComputedStyle(e).opacity === '0'));
  ok('open fully, it shows the Bus arrival notifier with your stops', await page.locator('#mystops h2').isVisible() && (await page.locator('#stops .stop').count()) === 2);
  const [x2, y2] = await grip();
  await drag(x2, y2, x2, y2 + 140, 3);
  ok('a quick flick down closes it a step', (await size()) === 'half', await size());
  await page.evaluate(() => window.__map.fire('click')); await page.waitForTimeout(400);
  ok('with your stops showing, tapping the map also closes the panel', (await size()) === 'peek', await size());
  await sheetTo('half');
  await sheetTo('peek');
  ok('and back down to one line', (await size()) === 'peek');
  ok('no script errors (panel)', !errors.length, errors.join(' | '));
  await ctx.close();
}

// --- 3b. Back to the full-screen map: the phone's Back button closes the panel, and the map returns to where it was
{
  const { ctx, page, errors, sheetTo } = await phone({ seed: { ...TWO_STOPS, stops: [TWO_STOPS.stops[1]] } });
  const st = () => page.evaluate(() => ({ size: document.getElementById('sheet').dataset.size, picked: !document.getElementById('map-pick').hidden, centre: window.__map.c, zoom: window.__map.z, panel: history.state && history.state.panel === true }));
  const VIEW = [1.2990, 103.8560];   // where you had the map before tapping a stop (away from where you are)
  const atView = (c) => Math.abs(c[0] - VIEW[0]) < 1e-6 && Math.abs(c[1] - VIEW[1]) < 1e-6;
  await page.evaluate((v) => window.__map.setView(v, 17), VIEW); await page.waitForTimeout(800);
  await page.evaluate(() => window.__markers.find((m) => m.o.fillColor === '#38bdf8').fire('click')); await page.waitForTimeout(1000);
  let s = await st();
  ok('looking at a stop: panel open, map moved to show the stop', s.size === 'half' && s.picked && !atView(s.centre), JSON.stringify(s));
  await page.goBack(); await page.waitForTimeout(1000);
  s = await st();
  ok('the phone\'s Back button closes the panel and clears the stop', s.size === 'peek' && !s.picked, JSON.stringify(s));
  ok('...and the map goes back to where it was before the panel opened (not to your location)', atView(s.centre) && s.zoom === 17, JSON.stringify(s));
  ok('...and you are still in the app', page.url().startsWith('http://localhost:3703'), page.url());
  await sheetTo('half');
  ok('opening your stops adds a Back step too', (await st()).panel);
  await page.goBack(); await page.waitForTimeout(800);
  ok('Back closes your stops as well, leaving the map where it was', (await st()).size === 'peek' && atView((await st()).centre), JSON.stringify(await st()));
  await page.evaluate(() => window.__markers.find((m) => m.o.fillColor === '#38bdf8').fire('click')); await page.waitForTimeout(1000);
  await page.evaluate(() => window.__map.fire('click')); await page.waitForTimeout(1000);
  s = await st();
  ok('closing by tapping the map also returns the map to where it was', s.size === 'peek' && atView(s.centre), JSON.stringify(s));
  ok('...and leaves no extra Back step behind', !s.panel, JSON.stringify(s));
  await page.evaluate(() => window.__markers.find((m) => m.o.fillColor === '#38bdf8').fire('click')); await page.waitForTimeout(1000);
  await page.evaluate(() => { window.__map.fire('dragstart'); window.__map.setView([1.3005, 103.8545], 17); }); await page.waitForTimeout(800);   // you pan the map yourself
  await page.evaluate(() => window.__map.fire('click')); await page.waitForTimeout(1000);
  s = await st();
  ok('if you moved the map yourself while the panel was open, it stays where you left it', s.size === 'peek' && Math.abs(s.centre[0] - 1.3005) < 1e-6, JSON.stringify(s));
  ok('no script errors (back)', !errors.length, errors.join(' | '));
  await ctx.close();
}

// --- 3c. A bus's route: tap its row, and the map shows its stops in order, the way it goes, around where you are looking
{
  const { ctx, page, errors, sheetTo } = await phone();
  const rt = () => page.evaluate(() => ({ size: document.getElementById('sheet').dataset.size, chip: document.getElementById('route-chip').hidden ? null : document.getElementById('route-chip').innerText.replace(/\s+/g, ' ').trim(),
    lines: window.__lines.map((l) => l.pts.length), dots: window.__routeDots.length, here: window.__routeDots.filter((d) => d.o.fillColor === '#fbbf24').map((d) => d.ll.join()), fits: window.__fits.length, centre: window.__map.c, zoom: window.__map.z, lineOpacity: window.__lines.map((l) => l.o.opacity)[0], arrows: window.__arrows.map((a) => /rotate\((-?\d+)deg\)/.exec(a.o.icon.o.html)[1]), on: [...document.querySelectorAll('.svc.route-on')].map((e) => e.dataset.route + '@' + (e.closest('#map-pick') ? 'pick' : 'stops')), aboveStops: window.__map.panes && window.__map.panes.route && window.__map.panes.route.style.zIndex }));
  await sheetTo('half');
  await page.locator('#stops .svc .etas').first().tap(); await page.waitForTimeout(800);
  let s = await rt();
  ok('tapping anywhere on a bus\'s row keeps your stops open', s.size === 'half', JSON.stringify(s));
  ok('before LTA\'s routes are downloaded, it says so instead of drawing nothing', /still being downloaded/.test(s.chip || '') && !s.lines.length, JSON.stringify(s));
  { let p; await worker.scheduled({ scheduledTime: Date.now() }, { ...env, VAPID_PUBLIC_KEY: undefined }, { waitUntil: (x) => { p = x; } }); await p; }   // the every-minute job fetches the routes
  await page.evaluate(() => window.__map.setView([1.2990, 103.8560], 17)); await page.waitForTimeout(500);   // looking somewhere else, at street level
  await sheetTo('half');
  await page.locator('#stops .svc').first().tap(); await page.waitForTimeout(800);
  s = await rt();
  ok('the route is drawn: a line through its stops, in order', s.size === 'half' && s.lines.length === 1 && s.lines[0] === 2 && s.dots === 2, JSON.stringify(s));
  ok('the stop you tapped from stands out on the route', s.here.length === 1 && s.here[0] === '1.29685,103.85254', JSON.stringify(s));
  ok('the chip says which bus and where it is going', /^74 to Bugis Stn ?2 stops ⇄ ✕$/.test(s.chip), JSON.stringify(s));
  ok('the map zooms out two levels (not to the whole route) and centres the stop in the map above the panel', s.fits === 0 && s.zoom === 15 && s.centre[0] < 1.29685 - 3e-3 && s.centre[0] > 1.29685 - 1e-2 && Math.abs(s.centre[1] - 103.85254) < 1e-6, JSON.stringify(s));
  ok('the tapped row is highlighted in the route\'s colour, and only that row', s.on.length === 1 && s.on[0] === '01012|74@stops' && (await page.locator('.svc.route-on').first().evaluate((e) => getComputedStyle(e).backgroundColor)) === 'rgba(244, 114, 182, 0.16)', JSON.stringify(s));
  ok('the line is see-through and drawn above the stop dots', s.lineOpacity < 0.6 && Number(s.aboveStops) > 400, JSON.stringify(s));
  ok('an arrow shows which way the bus goes (from Hotel Grand Pacific up and right to Bugis Stn)', s.arrows.length === 1 && Number(s.arrows[0]) < -20 && Number(s.arrows[0]) > -70, JSON.stringify(s));
  await page.evaluate(() => { window.__map.setView(window.__map.c, 13); window.__map.fire('zoomend'); }); await page.waitForTimeout(200);
  ok('zoomed out, arrows that would crowd are left out', (await rt()).arrows.length === 0, JSON.stringify(await rt()));
  await page.evaluate(() => { window.__map.setView(window.__map.c, 15); window.__map.fire('zoomend'); }); await page.waitForTimeout(200);
  await page.locator('#stops .svc.route-on').tap(); await page.waitForTimeout(300);
  s = await rt();
  ok('tapping the highlighted row again takes the route away', s.chip === null && !s.on.length && !s.lines.length, JSON.stringify(s));
  ok('...and zooms back to how you had it, with that stop centred', s.zoom === 17 && Math.abs(s.centre[1] - 103.85254) < 1e-6 && s.centre[0] < 1.29685 && s.centre[0] > 1.29685 - 25e-4, JSON.stringify(s));
  await page.locator('#stops .svc').first().tap(); await page.waitForTimeout(800);
  await page.locator('.route-flip').tap(); await page.waitForTimeout(800);
  s = await rt();
  ok('⇄ shows the other direction, arrow turned round, without zooming out further', s.zoom === 15 && /^74 to Hotel Grand Pacific/.test(s.chip) && s.lines.length === 1 && s.dots === 2 && s.arrows.length === 1 && Number(s.arrows[0]) > 110, JSON.stringify(s));
  ok('the route lets taps through to the stop dots under it', s.dots && (await page.evaluate(() => window.__map.panes.route.style.pointerEvents === 'none' && window.__routeDots.every((d) => d.o.interactive === false))));
  await page.evaluate(() => window.__markers.find((m) => m.ll[0] === 1.29685).fire('click')); await page.waitForTimeout(1000);
  s = await rt();
  ok('tapping a stop on the route shows its bus times, and keeps the route', s.size === 'half' && !!s.chip && s.lines.length === 1 && /Hotel Grand Pacific/.test(await page.locator('#map-pick').innerText()), JSON.stringify(s));
  await page.locator('#map-pick .svc .etas').first().tap(); await page.waitForTimeout(800);
  s = await rt();
  ok('rows in a tapped stop\'s times show routes too (bus 9 runs one way only, so no ⇄), and the stop stays open', s.size === 'half' && !(await page.locator('#map-pick').isHidden()) && s.on.length === 1 && s.on[0] === '01012|9@pick' && /^9 to Bugis Stn ?2 stops ✕$/.test(s.chip || ''), JSON.stringify(s));
  await page.locator('.route-close').tap(); await page.waitForTimeout(300);
  s = await rt();
  ok('✕ takes the route off the map, and the highlight off the row', s.chip === null && !s.lines.length && !s.dots && !s.arrows.length && !s.on.length, JSON.stringify(s));
  await page.evaluate(() => window.__map.fire('click')); await page.waitForTimeout(600);   // put the tapped stop away
  await sheetTo('full'); await page.locator('#stops [aria-label="Choose services to follow"]').first().tap(); await page.waitForTimeout(400);
  const f = page.locator('#stops .follow').first();
  if (await f.count()) { await f.tap(); await page.waitForTimeout(400); ok('ticking "follow" while editing does not open a route', (await rt()).chip === null && (await page.locator('#sheet').getAttribute('data-size')) === 'full'); }
  else ok('editing shows the follow boxes', false, 'no .follow found');
  ok('no script errors (route)', !errors.length, errors.join(' | '));
  await ctx.close();
}

// --- 3d. One-finger zoom: double-tap and hold, slide down to zoom in, up to zoom out; plain double-tap zooms in
{
  const { ctx, page, errors } = await phone();
  const cdp = await ctx.newCDPSession(page);
  const t = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  const z = () => page.evaluate(() => window.__map.z);
  const gesture = async (dy) => {
    await t('touchStart', 200, 300); await t('touchEnd', 200, 300); await page.waitForTimeout(80);
    await t('touchStart', 200, 300);
    for (let i = 1; i <= 8; i += 1) { await t('touchMove', 200, 300 + (dy * i) / 8); await page.waitForTimeout(16); }
    await t('touchEnd', 200, 300 + dy); await page.waitForTimeout(400);
  };
  await page.evaluate(() => window.__map.setView([1.2975, 103.853], 15)); await page.waitForTimeout(300);
  await gesture(120);
  ok('double-tap, hold and slide down zooms in', (await z()) === 16, String(await z()));
  await gesture(-240);
  ok('...slide up zooms out', (await z()) === 14, String(await z()));
  await gesture(0);
  ok('a plain double-tap zooms in one level', (await z()) === 15, String(await z()));
  const before = await z();
  await t('touchStart', 200, 300); await t('touchEnd', 200, 300); await page.waitForTimeout(500);
  await t('touchStart', 200, 300); for (let i = 1; i <= 5; i += 1) await t('touchMove', 200, 300 + i * 20); await t('touchEnd', 200, 400); await page.waitForTimeout(300);
  ok('two taps far apart in time do nothing special (the second is an ordinary drag)', (await z()) === before, String(await z()));
  ok('no script errors (zoom)', !errors.length, errors.join(' | '));
  await ctx.close();
}

// --- 4. Editing your stops in the panel never throws the view around
{
  const { ctx, page, errors, scrollY, tapHere, sheetTo, panelScroll, inPanel } = await phone();
  await sheetTo('full');
  const s2 = '.stop[data-code="83139"]';
  await page.locator(`${s2} button.secondary.small`).evaluate((e) => e.scrollIntoView({ block: 'center' })); await page.waitForTimeout(300);
  const y0 = await panelScroll();
  await tapHere(`${s2} button.secondary.small`); await page.waitForTimeout(900);
  ok('"Add an alert time" on a lower stop keeps the panel where it was', (await panelScroll()) >= y0 - 5, `${y0} -> ${await panelScroll()}`);
  ok('...and the new alert editor is fully in view', await inPanel(`${s2} .alarm:not(.alarm-line)`));
  const y1 = await panelScroll();
  await tapHere(`${s2} .alarm:not(.alarm-line) .chip`); await page.waitForTimeout(600);
  ok('tapping a day does not jump to the top', (await panelScroll()) > 50 && Math.abs((await panelScroll()) - y1) < 80, `${y1} -> ${await panelScroll()}`);
  await tapHere(`${s2} .alarm-actions button:has-text("Done")`); await page.waitForTimeout(800);
  ok('"Done" folds it and keeps it in view', await inPanel(`${s2} .alarm-line >> nth=-1`));
  await page.locator(`${s2} .icon-btn`).first().evaluate((e) => e.scrollIntoView({ block: 'center' })); await page.waitForTimeout(300);
  const yb = await panelScroll();
  await tapHere(`${s2} .icon-btn`); await page.waitForTimeout(600);
  ok('the gear (choose buses) does not jump', Math.abs((await panelScroll()) - yb) < 5, `${yb} -> ${await panelScroll()}`);
  page.once('dialog', (d) => d.accept());
  await page.locator('.stop[data-code="01012"] .icon-btn[title="Remove stop"]').evaluate((b) => b.click()); await page.waitForTimeout(600);
  ok('removing a stop with alert times asks first', (await page.locator('.stop[data-code="01012"]').count()) === 0);
  ok('the page itself never scrolled', (await scrollY()) === 0, String(await scrollY()));
  ok('no script errors (editing)', !errors.length, errors.join(' | '));
  await ctx.close();
}

// --- 5. Finding a stop on the map: tap, live times, centred, add; search for stops and places
{
  const { ctx, page, errors } = await phone({ seed: { ...TWO_STOPS, stops: [TWO_STOPS.stops[1]] } });
  const st = () => page.evaluate(() => ({ centre: window.__map && window.__map.c, colours: (window.__markers || []).map((m) => m.o.fillColor), peek: document.getElementById('sheet-peek').innerText, pick: document.getElementById('map-pick').innerText, size: document.getElementById('sheet').dataset.size, pickShown: !document.getElementById('map-pick').hidden }));
  ok('around you, new stops are blue and yours are green', JSON.stringify((await st()).colours.filter((c) => c !== '#2563eb').sort()) === JSON.stringify(['#38bdf8', '#4ade80']), JSON.stringify(await st()));
  await page.evaluate(() => { window.__pans = []; window.__markers.find((m) => m.o.fillColor === '#38bdf8').fire('click'); }); await page.waitForTimeout(1500);
  let p = await st();
  ok('tapping a stop opens the panel halfway with that stop', p.size === 'half' && p.pickShown && /Hotel Grand Pacific/.test(p.pick) && /Your stops/.test(p.peek), JSON.stringify(p));
  ok('its live bus times show without adding it', (await page.locator('#map-pick .svc .svc-no').allInnerTexts()).join(',') === '9,74' && /Updated/.test(p.pick), p.pick);
  ok('the tapped stop is highlighted (the tap does not also clear it)', p.colours.includes('#fbbf24'));
  const pans = await page.evaluate(() => window.__pans || []);
  const last = pans[pans.length - 1] || [];
  const half = Math.round((await page.locator('#page-bus').boundingBox()).height * 0.5), k = Math.pow(2, 17) * 256 / 360;
  const shiftPx = last.length === 2 ? Math.round((1.29685 - last[0]) * k) : null;
  ok('the map moves the stop into the middle of the part the panel leaves uncovered', last[1] === 103.85254 && Math.abs(shiftPx - (half - 60) / 2) <= 2, `shift ${shiftPx}px, expected ${(half - 60) / 2} ${JSON.stringify(pans)}`);
  ok('nothing is saved just by looking', !JSON.parse(await page.evaluate(() => localStorage.getItem('mybuses.v1'))).stops.some((s) => s.code === '01012'));
  await page.locator('#sheet-peek .back').tap(); await page.waitForTimeout(500);
  ok('"← Your stops" goes back to your stops', !(await st()).pickShown && await page.locator('#mystops').isVisible());
  await page.locator('#map-q').fill('bugis'); await page.waitForTimeout(1300);
  const found = await page.locator('#map-results').innerText();
  ok('the search finds bus stops first, then places', /BUS STOPS[\s\S]*Bugis Stn[\s\S]*PLACES[\s\S]*BUGIS JUNCTION/i.test(found), found);
  await page.locator('#map-results button').first().tap(); await page.waitForTimeout(1300);
  p = await st();
  ok('choosing a stop from the search selects it', /Bugis Stn/.test(p.pick), JSON.stringify(p));
  ok('a saved stop says so', await page.locator('#map-pick button.add-it').isDisabled());
  await page.evaluate(() => window.__map.setView([1.2975, 103.853], 17)); await page.waitForTimeout(800);
  await page.evaluate(() => window.__markers.find((m) => m.ll[0] === 1.29685).fire('click')); await page.waitForTimeout(1200);
  await page.locator('#map-pick button.add-it').tap(); await page.waitForTimeout(1500);
  ok('"Add this stop" adds it and opens your stops on it', (await page.locator('.stop[data-code="01012"]').count()) === 1 && !(await st()).pickShown && (await st()).size === 'full');
  ok('...and it now carries its next bus on the map', (await page.evaluate(() => (window.__labels || []).length)) === 2);
  await page.evaluate(() => window.__labels[0].fire('click')); await page.waitForTimeout(800);
  ok('tapping a label on the map opens that stop', (await st()).pickShown);
  ok('...with the panel open', (await st()).size !== 'peek', JSON.stringify(await st()));
  await page.evaluate(() => window.__map.fire('click')); await page.waitForTimeout(400);
  ok('tapping empty map clears the choice', !(await st()).pickShown);
  ok('...and closes the panel to its one line', (await st()).size === 'peek', JSON.stringify(await st()));
  ok('no script errors (map)', !errors.length, errors.join(' | '));
  await ctx.close();
}

// --- 6. Notifications: asked for at the moment they are first needed
{
  const { ctx, page, errors, sheetTo } = await phone({ seed: { stops: [], alertsOn: false, places: [] }, permission: 'granted', granted: false });
  ok('a new phone is not asked on opening', (await page.evaluate(() => window.__asked)) === 0);
  ok('the panel line invites you to tap a stop', /No stops yet/.test(await page.locator('#sheet-peek').innerText()));
  await page.evaluate(() => window.__markers.find((m) => m.ll[0] === 1.30012).fire('click')); await page.waitForTimeout(1200);
  await page.locator('#map-pick button.add-it').tap(); await page.waitForTimeout(1500);
  await page.getByText('+ Add an alert time').tap(); await page.waitForTimeout(2500);
  ok('the first alert time asks for permission, and the phone registers', (await page.evaluate(() => window.__asked)) === 1 && JSON.parse(store.get('phones') || '{"ids":[]}').ids.length === 1);
  ok('no script errors (permission)', !errors.length, errors.join(' | '));
  await ctx.close();
}
{
  const { ctx, page, sheetTo } = await phone({ seed: { stops: [TWO_STOPS.stops[1]], alertsOn: false, places: [] }, permission: 'denied', granted: false });
  await sheetTo('full');
  ok('alert times without permission offer an Allow button', /not allowed on this phone yet/.test(await page.locator('.push-ask').first().innerText()));
  await page.locator('.push-ask button').first().tap(); await page.waitForTimeout(1200);
  ok('if refused, it explains how to unblock', /blocked for this site/.test(await page.locator('.stop .note.warn').first().innerText()));
  await ctx.close();
}

await browser.close(); app.close(); onemap.close(); push.server.close(); lta.kill();
console.log(`\n${passed} screen checks passed, ${failed} failed.`);
process.exit(failed ? 1 : 0);
