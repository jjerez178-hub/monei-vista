// Monei Vista — sync tests with two simulated phones and a simulated Supabase.
// Nothing leaves the machine: every request is answered inside the test browser (no server, no port, no real backend).
//
//   cd tests && npm i puppeteer-core && node sync.test.js            (tests ../index.html)
//   node sync.test.js --file path/to/other/index.html                 (e.g. the file from `git show main:index.html`)
//   CHROME=/path/to/chrome node sync.test.js                          (if Chrome is not in the default Windows location)
//
// Exit code 0 = every case passed. On `main` (before the sync fix) the run fails: it reproduces the original loss.
'use strict';
const fs = require('fs'), path = require('path');
const puppeteer = require('puppeteer-core');
const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const FILE = path.resolve(arg('--file') || path.join(__dirname, '..', 'index.html'));
const ONLY = arg('--only');
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const ORIGIN = 'http://monei.test';
const UID = '00000000-0000-4000-8000-000000000001';
const SETTLE = 1900; // > 1.2 s debounce of the app
const sleep = ms => new Promise(r => setTimeout(r, ms));
const today = (d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'))(new Date());

function seed(n = 30) {
  const tx = [];
  for (let i = 0; i < n; i++) tx.push({ id: 'r' + i, type: 'expense', name: 'Base ' + i, native: 10000 + i * 100, dop: 10000 + i * 100, currency: 'DOP', rate: 1, date: today, category: 'Otros', person: 'shared', account: '' });
  return { v: 1, savedAt: 1700000000000, transactions: tx, budgets: [{ id: 'b0', category: 'Otros', limit: 5000000 }], recurring: [], accounts: [], categories: ['Supermercado', 'Otros'], customCategories: [], archivedExpenseTypes: [], incomeTypes: ['Salario'], archivedIncomeTypes: [], people: [{ id: 'me', name: 'Jorge' }, { id: 'partner', name: 'Heiry' }], personalLimits: {}, typeBudgetMap: {}, extra: {} };
}

// --- simulated PostgREST: only what the app uses -----------------------------------------------
class FakeCloud {
  constructor(data) { this.row = data ? { data: JSON.parse(JSON.stringify(data)) } : null; this.writes = []; this.reads = 0; this.failWrites = false; this.beforePatch = null; }
  get names() { return this.row ? this.row.data.transactions.map(t => t.name) : []; }
  tx(id) { return this.row && this.row.data.transactions.find(t => t.id === id); }
  handle(method, url, body, prefer, who) {
    const u = new URL(url), q = u.searchParams, json = (status, v) => ({ status, body: JSON.stringify(v) });
    if (u.pathname.startsWith('/auth/')) return json(200, {});
    if (u.pathname.endsWith('/user_state')) return json(200, []);
    if (!u.pathname.endsWith('/vista_state')) return json(404, {});
    if (method === 'GET') {
      this.reads++;
      if (!this.row) return json(200, []);
      if ((q.get('select') || '').includes('rev:')) return json(200, [{ rev: this.row.data.rev == null ? null : String(this.row.data.rev), saved: this.row.data.savedAt == null ? null : String(this.row.data.savedAt) }]);
      return json(200, [{ data: this.row.data, updated_at: new Date().toISOString() }]);
    }
    if (this.failWrites) return json(500, { message: 'simulated failure' });
    const payload = JSON.parse(body || '{}');
    if (method === 'POST') {
      if (/ignore-duplicates/.test(prefer || '')) { if (this.row) return json(200, []); this.row = { data: payload.data }; this.writes.push({ who, how: 'insert' }); return json(201, [{ user_id: UID }]); }
      this.row = { data: payload.data }; this.writes.push({ who, how: 'upsert-blind' }); return { status: 201, body: '' };   // the pre-fix code path
    }
    if (method === 'PATCH') {
      if (this.beforePatch) { const f = this.beforePatch; this.beforePatch = null; f(this); }
      if (!this.row) return json(200, []);
      for (const [k, v] of q) {
        if (!k.startsWith('data->>')) continue;
        const cur = this.row.data[k.slice(7)], op = v.slice(0, v.indexOf('.')), val = v.slice(v.indexOf('.') + 1);
        if (op === 'is' && val === 'null') { if (cur != null) return json(200, []); }
        else if (op === 'eq') { if (cur == null || String(cur) !== val) return json(200, []); }
        else return json(400, { message: 'unsupported filter ' + k + '=' + v });
      }
      this.row = { data: payload.data }; this.writes.push({ who, how: 'update-if-unchanged' }); return json(200, [{ user_id: UID }]);
    }
    return json(405, {});
  }
}

// --- a phone = one browser context (its own localStorage) ----------------------------------------
const jwt = () => { const b = o => Buffer.from(JSON.stringify(o)).toString('base64url'); return b({ alg: 'none' }) + '.' + b({ exp: Math.floor(Date.now() / 1000) + 86400, sub: UID }) + '.x'; };
const HTML = fs.readFileSync(FILE);
async function makePhone(browser, cloud, name, opts = {}) {
  const ctx = await browser.createBrowserContext();
  const ph = { name, online: true, dropWrites: false, errors: [], page: null, ctx };
  ph.open = async () => {
    const page = ph.page = await ctx.newPage();
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    page.on('pageerror', e => ph.errors.push(String(e.message)));
    await page.setRequestInterception(true);
    page.on('request', req => {
      const url = req.url(), cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
      if (url === ORIGIN + '/') return req.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: HTML });
      if (url.startsWith(ORIGIN)) return req.respond({ status: 204, body: '' });
      if (url.startsWith('data:') || url.startsWith('blob:')) return req.continue();
      if (!url.includes('supabase.co')) return req.abort();
      if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: cors });
      if (!ph.online) return req.abort('internetdisconnected');
      if (ph.dropWrites && req.method() !== 'GET') return req.abort('internetdisconnected');
      const r = cloud.handle(req.method(), url, req.postData(), req.headers().prefer, name);
      req.respond({ status: r.status, headers: { ...cors, 'content-type': 'application/json' }, body: r.body });
    });
    await page.evaluateOnNewDocument((sess, local, signedOut) => { try {
      if (!signedOut) localStorage.setItem('sb-s', JSON.stringify(sess));
      localStorage.setItem('monei-skip-login', '1');
      if (local && !localStorage.getItem('__seeded')) { localStorage.setItem('monei-state-v2', JSON.stringify(local)); localStorage.setItem('__seeded', '1'); }
    } catch (e) {} }, { access_token: jwt(), refresh_token: 'fake', user: { id: UID, email: name + '@example.test' } }, opts.local || null, !!opts.signedOut);
    await page.goto(ORIGIN + '/', { waitUntil: 'load' });
    await sleep(900);
    await page.evaluate(() => { const s = document.querySelector('#sheet'); if (s && s.open && document.querySelector('#login-skip')) document.querySelector('#login-skip').click(); });
    return ph;
  };
  ph.close = async () => { if (ph.page) { await ph.page.close(); ph.page = null; } };
  ph.reopen = async () => { await ph.close(); return ph.open(); };
  ph.names = () => ph.page.evaluate(() => transactions.map(t => t.name));
  ph.add = (label, amount = 100) => ph.page.evaluate((label, amount, today) => { transactions.push({ id: crypto.randomUUID(), type: 'expense', name: label, native: amount * 100, dop: amount * 100, currency: 'DOP', rate: 1, date: today, category: 'Otros', person: 'shared', account: '' }); render(); }, label, amount, today);
  ph.rename = (id, label) => ph.page.evaluate((id, label) => { transactions.find(t => t.id === id).name = label; render(); }, id, label);
  ph.remove = id => ph.page.evaluate(id => { transactions = transactions.filter(t => t.id !== id); render(); }, id);
  ph.addViaForm = async (label, amount) => {           // the real flow: "+" -> Gasto -> form -> save
    const p = ph.page;
    await p.evaluate(() => document.querySelector('#add').click()); await sleep(350);
    await p.evaluate(() => document.querySelector('#quick-menu [data-action=expense]').click()); await sleep(500);
    await p.type('#f-amount', String(amount)); await p.type('#f-name', label);
    await p.evaluate(() => document.querySelector('#form').requestSubmit()); await sleep(400);
  };
  ph.goOffline = async () => { ph.online = false; await ph.page.setOfflineMode(true); await ph.page.evaluate(() => window.dispatchEvent(new Event('offline'))); };
  ph.goOnline = async () => { ph.online = true; await ph.page.setOfflineMode(false); await ph.page.evaluate(() => window.dispatchEvent(new Event('online'))); };
  ph.toast = () => ph.page.evaluate(() => { const t = document.querySelector('.toast'); return t && !t.hidden ? t.querySelector('span').textContent : ''; });
  ph.switchTab = r => ph.page.evaluate(r => document.querySelector('nav button[data-route="' + r + '"]').click(), r);
  return ph.open();
}

// --- cases -------------------------------------------------------------------------------------
const cases = [];
const test = (name, fn) => cases.push({ name, fn });
const has = (list, x) => list.includes(x);

test('pérdida original: gasto registrado sin señal sobrevive a reabrir la app', async (t, browser) => {
  const cloud = new FakeCloud(seed()); const A = await makePhone(browser, cloud, 'A');
  await A.goOffline();
  await A.addViaForm('Colmado sin señal', 777); await sleep(SETTLE);
  t.ok(has(await A.names(), 'Colmado sin señal'), 'visible justo después de registrarlo');
  t.ok(!has(cloud.names, 'Colmado sin señal'), 'la nube todavía no lo tiene (no había señal)');
  A.online = true; await A.reopen(); await sleep(SETTLE);
  t.ok(has(await A.names(), 'Colmado sin señal'), 'sigue en el teléfono tras reabrir con señal');
  t.ok(has(cloud.names, 'Colmado sin señal'), 'y llegó a la nube');
});

test('(a) local con cambios + nube sin cambios → sube lo local, una sola escritura', async (t, browser) => {
  const cloud = new FakeCloud(seed()); const A = await makePhone(browser, cloud, 'A'); await sleep(SETTLE);
  const w0 = cloud.writes.length;
  await A.goOffline(); await A.add('Offline A'); await A.rename('r1', 'Base 1 editado'); await sleep(SETTLE);
  await A.goOnline(); await sleep(SETTLE);
  t.ok(has(cloud.names, 'Offline A') && has(cloud.names, 'Base 1 editado'), 'la nube recibió el alta y la edición');
  t.eq(cloud.writes.length - w0, 1, 'escrituras al volver la señal');
});

test('(b) local limpio + nube más nueva → se aplica la nube, sin escribir', async (t, browser) => {
  const cloud = new FakeCloud(seed()); const A = await makePhone(browser, cloud, 'A'); const B = await makePhone(browser, cloud, 'B'); await sleep(SETTLE);
  await A.add('Desde A'); await A.remove('r2'); await sleep(SETTLE);
  const w0 = cloud.writes.filter(w => w.who === 'B').length;
  await B.reopen(); await sleep(SETTLE);
  const nb = await B.names();
  t.ok(has(nb, 'Desde A'), 'B ve el alta de A'); t.ok(!has(nb, 'Base 2'), 'B ya no tiene lo que A borró');
  await B.switchTab('transactions'); await sleep(SETTLE); await B.switchTab('home'); await sleep(SETTLE);
  t.eq(cloud.writes.filter(w => w.who === 'B').length - w0, 0, 'escrituras de B (no cambió nada)');
  t.ok(has(cloud.names, 'Desde A'), 'la nube conserva lo de A');
});

test('(c) cambios en los dos teléfonos → mezcla por registro, nada se pierde ni resucita', async (t, browser) => {
  const cloud = new FakeCloud(seed()); const A = await makePhone(browser, cloud, 'A'); const B = await makePhone(browser, cloud, 'B'); await sleep(SETTLE);
  await B.goOffline();
  await B.add('Alta de B'); await B.rename('r1', 'r1 editado por B'); await B.remove('r2'); await sleep(300);
  await A.add('Alta de A'); await A.rename('r4', 'r4 editado por A'); await A.remove('r3'); await sleep(SETTLE);
  t.ok(has(cloud.names, 'Alta de A') && !has(cloud.names, 'Alta de B'), 'antes de reconectar B, la nube solo tiene lo de A');
  await B.goOnline(); await sleep(SETTLE + 600);
  const nb = await B.names(), nc = cloud.names;
  for (const [where, list] of [['B', nb], ['nube', nc]]) {
    t.ok(has(list, 'Alta de A') && has(list, 'Alta de B'), where + ': las dos altas');
    t.ok(has(list, 'r1 editado por B') && has(list, 'r4 editado por A'), where + ': las dos ediciones');
    t.ok(!has(list, 'Base 2') && !has(list, 'Base 3'), where + ': los dos borrados siguen borrados');
    t.eq(list.length, 30 + 2 - 2, where + ': total de movimientos');
  }
  t.ok(/dos dispositivos/.test(await B.toast()), 'B avisa «Se juntaron cambios de dos dispositivos»');
  await A.reopen(); await sleep(SETTLE);
  const na = await A.names();
  t.ok(has(na, 'Alta de B') && has(na, 'r1 editado por B') && !has(na, 'Base 2') && !has(na, 'Base 3') && na.length === 30, 'A, al reabrir, queda igual que B y la nube');
});

test('(c) el mismo movimiento editado en los dos → gana la edición más reciente', async (t, browser) => {
  const cloud = new FakeCloud(seed()); const A = await makePhone(browser, cloud, 'A'); const B = await makePhone(browser, cloud, 'B'); await sleep(SETTLE);
  await B.goOffline();
  await A.rename('r5', 'r5 por A (primero)'); await sleep(SETTLE);       // A edits first and uploads
  await B.rename('r5', 'r5 por B (después)'); await sleep(200);          // B edits later, offline
  await B.rename('r6', 'r6 por B (primero)'); await sleep(200);          // B edits first, offline
  await A.rename('r6', 'r6 por A (después)'); await sleep(SETTLE);       // A edits later and uploads
  await B.goOnline(); await sleep(SETTLE + 600);
  t.eq((cloud.tx('r5') || {}).name, 'r5 por B (después)', 'r5 en la nube');
  t.eq((cloud.tx('r6') || {}).name, 'r6 por A (después)', 'r6 en la nube');
  const nb = await B.names(); t.ok(has(nb, 'r5 por B (después)') && has(nb, 'r6 por A (después)'), 'B muestra lo mismo');
});

test('(c) borrado en un teléfono y editado en el otro → se conserva el editado', async (t, browser) => {
  const cloud = new FakeCloud(seed()); const A = await makePhone(browser, cloud, 'A'); const B = await makePhone(browser, cloud, 'B'); await sleep(SETTLE);
  await B.goOffline(); await B.rename('r7', 'r7 editado por B'); await B.remove('r8'); await sleep(200);
  await A.remove('r7'); await A.rename('r8', 'r8 editado por A'); await sleep(SETTLE);
  await B.goOnline(); await sleep(SETTLE + 600);
  t.ok(has(cloud.names, 'r7 editado por B') && has(cloud.names, 'r8 editado por A'), 'la nube conserva las dos ediciones');
  t.eq(cloud.names.length, 30, 'no se perdió ningún movimiento');
});

test('(d) si la subida falla, el cambio queda pendiente y se reintenta en el siguiente render', async (t, browser) => {
  const cloud = new FakeCloud(seed()); const A = await makePhone(browser, cloud, 'A'); await sleep(SETTLE);
  cloud.failWrites = true; await A.add('Subida que falla'); await sleep(SETTLE);
  t.ok(!has(cloud.names, 'Subida que falla'), 'la nube no lo tiene (falló)');
  t.ok(has(await A.names(), 'Subida que falla'), 'el teléfono lo conserva');
  cloud.failWrites = false; await A.switchTab('transactions'); await sleep(SETTLE);
  t.ok(has(cloud.names, 'Subida que falla'), 'se subió en el siguiente render');
  cloud.failWrites = true; await A.add('Otra que falla'); await sleep(SETTLE);
  cloud.failWrites = false; await A.page.evaluate(() => window.dispatchEvent(new Event('online'))); await sleep(SETTLE);
  t.ok(has(cloud.names, 'Otra que falla'), 'y también al volver la conexión (evento online)');
});

test('(e) estado > 60 KB: la subida al salir (pagehide) se pierde y se recupera al reabrir', async (t, browser) => {
  const big = seed(600); const cloud = new FakeCloud(big); const A = await makePhone(browser, cloud, 'A'); await sleep(SETTLE);
  t.ok(JSON.stringify(big).length > 60000, 'el estado pesa ' + Math.round(JSON.stringify(big).length / 1024) + ' KB (> 60 KB, sin keepalive)');
  A.dropWrites = true;
  await A.add('Justo antes de salir'); await sleep(150);
  await A.page.evaluate(() => { window.dispatchEvent(new Event('pagehide')); document.dispatchEvent(new Event('visibilitychange')); }); await sleep(300);
  await A.close();
  t.ok(!has(cloud.names, 'Justo antes de salir'), 'la subida de salida no llegó');
  A.dropWrites = false; await A.open(); await sleep(SETTLE);
  t.ok(has(await A.names(), 'Justo antes de salir'), 'al reabrir sigue en el teléfono');
  t.ok(has(cloud.names, 'Justo antes de salir'), 'y se subió');
});

test('(f) carrera: la nube cambia entre leer y escribir → no se pisa, se vuelve a mezclar', async (t, browser) => {
  const cloud = new FakeCloud(seed()); const A = await makePhone(browser, cloud, 'A'); await sleep(SETTLE);
  cloud.beforePatch = c => { const d = JSON.parse(JSON.stringify(c.row.data)); d.transactions.push({ id: 'intruso', type: 'expense', name: 'Escrito por otro teléfono en medio', native: 100, dop: 100, currency: 'DOP', rate: 1, date: today, category: 'Otros', person: 'shared', account: '' }); d.rev = 'rev-intruso'; d.savedAt = Date.now(); c.row = { data: d }; c.writes.push({ who: 'otro', how: 'update-if-unchanged' }); };
  await A.add('Alta de A en la carrera'); await sleep(SETTLE + 800);
  t.ok(has(cloud.names, 'Escrito por otro teléfono en medio'), 'lo del otro teléfono sigue en la nube');
  t.ok(has(cloud.names, 'Alta de A en la carrera'), 'lo de A también');
  t.ok(has(await A.names(), 'Escrito por otro teléfono en medio'), 'A ya muestra lo del otro');
});

test('(g) sin cambios no se escribe: abrir, cambiar de pestaña y reabrir = 0 escrituras', async (t, browser) => {
  const s = seed(); s.rev = 'rev-inicial'; const cloud = new FakeCloud(s); const A = await makePhone(browser, cloud, 'A'); await sleep(SETTLE);
  for (const r of ['transactions', 'plan', 'more', 'home']) { await A.switchTab(r); await sleep(500); }
  await sleep(SETTLE); await A.reopen(); await sleep(SETTLE);
  t.eq(cloud.writes.length, 0, 'escrituras');
});

test('teléfono con datos locales que nunca sincronizó → unión con la cuenta, sin perder ninguno', async (t, browser) => {
  const local = seed(0); local.transactions = [{ id: 'solo-local-1', type: 'expense', name: 'Anotado sin cuenta', native: 5000, dop: 5000, currency: 'DOP', rate: 1, date: today, category: 'Otros', person: 'shared', account: '' }];
  const cloud = new FakeCloud(seed()); const A = await makePhone(browser, cloud, 'A', { local }); await sleep(SETTLE + 400);
  const na = await A.names();
  t.ok(has(na, 'Anotado sin cuenta') && has(na, 'Base 0'), 'el teléfono tiene lo suyo y lo de la cuenta');
  t.ok(has(cloud.names, 'Anotado sin cuenta') && cloud.names.length === 31, 'la nube tiene los 30 de la cuenta + 1 local');
});

// --- runner ------------------------------------------------------------------------------------
(async () => {
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-first-run'] });
  let failed = 0, passed = 0; const summary = [];
  console.log('Archivo: ' + FILE + '\n');
  for (const c of cases) {
    if (ONLY && !c.name.includes(ONLY)) continue;
    const fails = [], t = { ok: (cond, msg) => { if (!cond) fails.push(msg); }, eq: (a, b, msg) => { if (a !== b) fails.push(msg + ': esperaba ' + JSON.stringify(b) + ', hubo ' + JSON.stringify(a)); } };
    const before = (await browser.browserContexts()).length;
    try { await c.fn(t, browser); } catch (e) { fails.push('excepción: ' + e.message); }
    for (const ctx of (await browser.browserContexts()).slice(before)) { try { await ctx.close(); } catch (e) {} }
    if (fails.length) { failed++; console.log('FALLA  ' + c.name); fails.forEach(f => console.log('         · ' + f)); } else { passed++; console.log('pasa   ' + c.name); }
    summary.push({ name: c.name, ok: !fails.length });
  }
  await browser.close();
  console.log('\n' + passed + ' pasan, ' + failed + ' fallan de ' + (passed + failed));
  process.exit(failed ? 1 : 0);
})();
