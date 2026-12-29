const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { runServer, wait } = require('./run_server');
const { market } = require('./fake_market');
const { createMainEngine } = require('../main_engine');

const PASSWORD = 'deneme1', env = { ADMIN_PASSWORD: PASSWORD };
const trade = (id, x = {}) => ({ id, time: '10:00:00', dateFullStr: '20.12.2026 10:00:00', symbol: 'AAAUSDT', side: 'LONG', entryPrice: 1, exitPrice: 1.1, durationMin: 60, mfe: 1, mae: 1, pnl: 10, roi: 5, exitReason: 'Sıralamadan çıktı', radarTag: '[x]', ...x });
const backup = (x = {}) => ({ version: 'V12.0', balance: 110, initialBalance: 100, activePositions: [], dailyArchive: {}, history: [trade(1)], ...x });
/** 18 açık pozisyonlu gerçek motor kaydı */
async function engineState() {
  const m = market({ btcUp: false }); let kasa = 110;
  const E = createMainEngine({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'kayit-')), fetchBinance: m.fetch(() => Date.now()), pause: async () => {}, host: { getBalance: () => kasa, setBalance: (v) => { kasa = v; }, closeLegacyPositions: async () => true, addTrade() {}, onDecision() {}, save() {} } });
  await E.tick(); const s = JSON.parse(JSON.stringify(E.exportState())); assert.equal(s.positions.length, 18); return s;
}

test('buluttaki motor kaydı bozuksa motor sıfırdan başlamaz, yedeğin üstüne yazılmaz; düzelince devam eder', async (t) => {
  const good = await engineState(), bad = JSON.parse(JSON.stringify(good)); bad.positions[0].fundingUsd = null;
  const s = await runServer(t, { gist: backup({ mainEngine: bad }), env }); await wait(2500); // 50 kat hızda 2 dakika
  const x = await s.status();
  assert.equal(x.engine.positions.length, 0); assert.equal(x.cloudVault.restorePending, true); assert.match(x.cloudVault.lastError, /motor kaydı bozuk/);
  assert.equal(x.cloudVault.pushCount, 0); assert.equal(s.gist().mainEngine.startedAt, bad.startedAt); assert.equal(s.gist().mainEngine.positions.length, 18);
  fs.writeFileSync(path.join(s.dir, 'gist.json'), JSON.stringify(backup({ mainEngine: good })));
  const y = await s.until((z) => !z.cloudVault.restorePending, 'yedeğin okunması'); assert.equal(y.engine.positions.length, 18);
});

test('motor kaydı bozuk dosya elle yüklenince reddedilir, açık pozisyonlar durur', async (t) => {
  const good = await engineState(), s = await runServer(t, { gist: backup({ mainEngine: good }), env }), bad = JSON.parse(JSON.stringify(good)); bad.positions[0].qty = 'x';
  const r = await s.post('/api/import-backup', backup({ mainEngine: bad }), PASSWORD);
  assert.equal(r.status, 400); assert.match((await r.json()).error, /motor kaydı bozuk/); assert.equal((await s.status()).engine.positions.length, 18);
});

test('yedek yoldayken gelen değişiklik kaydedilemezse 10 dakikalık turda yeniden denenir', async (t) => {
  const s = await runServer(t, { gist: backup({ mainEngine: await engineState() }), env: { ...env, HIZ: '300' } });
  s.flag('gist_yavas', true);
  await s.post('/api/whatsapp-config', { onOpen: true }, PASSWORD); await s.until((x) => x.cloudVault.inFlight, 'yavaş yedek yolda');
  await s.post('/api/whatsapp-config', { enabled: false }, PASSWORD);
  s.flag('gist_hata', true); s.flag('gist_yavas', false);
  await s.until((x) => x.cloudVault.lastError, 'ikinci yedeğin hatası'); assert.equal(s.gist().notify.enabled, true);
  s.flag('gist_hata', false);
  await s.until(() => s.gist().notify.enabled === false, '10 dakikalık tur', 6000);
});

test('geçmiş dosyası yarım kalsa da motorun kaydı yüklenir; bozuk dosya saklanır', async (t) => {
  const s = await runServer(t, { files: { 'main_engine_state.json': await engineState(), 'trades_history.json': '[{"id":1,"sym' } });
  const x = await s.status(); assert.equal(x.engine.positions.length, 18); assert.equal(Number(x.stats.balance).toFixed(0), '110');
  assert.equal(fs.readFileSync(path.join(s.dir, 'trades_history.json.bozuk'), 'utf8'), '[{"id":1,"sym');
  assert.ok(x.logs.some((l) => l.type === 'WARN' && l.msg.includes('trades_history.json')));
});

test('motorun kendi dosyası yarım kalırsa uyarı yazılır ve bozuk dosya saklanır', async (t) => {
  const s = await runServer(t, { files: { 'main_engine_state.json': '{"version":"LC_V1","posi', 'trades_history.json': [trade(1)] } }), x = await s.status();
  assert.ok(x.logs.some((l) => l.type === 'WARN' && l.msg.includes('main_engine_state.json')), JSON.stringify(x.logs));
  assert.equal(fs.readFileSync(path.join(s.dir, 'main_engine_state.json.bozuk'), 'utf8'), '{"version":"LC_V1","posi');
});

test('yedek yüklerken harf iki parçaya bölünse de bozulmaz', async (t) => {
  const s = await runServer(t, { gist: backup(), env }), body = Buffer.from(JSON.stringify(backup({ history: [trade(1, { symbol: '币安人生USDT' })] }))), cut = body.indexOf(Buffer.from('币')) + 1;
  const code = await new Promise((done, fail) => {
    const r = http.request(s.url + '/api/import-backup', { method: 'POST', headers: { 'X-Admin-Password': PASSWORD } }, (res) => { res.resume(); res.on('end', () => done(res.statusCode)); });
    r.on('error', fail); r.setNoDelay(true); r.write(body.subarray(0, cut)); setTimeout(() => r.end(body.subarray(cut)), 200);
  });
  assert.equal(code, 200); assert.equal((await s.status()).history[0].symbol, '币安人生USDT');
});

test('dışarıdan Binance sorgusu başlatan radar adresi yok', async (t) => {
  const s = await runServer(t); assert.equal((await fetch(s.url + '/api/radar?tf=1d')).status, 404);
});

test('bildirim kanalının adı kodda ve ayar dosyasında yazmaz; yalnızca Render ayarından gelir', async (t) => {
  for (const f of ['server.js', 'render.yaml', 'README.md']) assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), /marscoin-[a-z0-9]{8}\b/, f);
  const a = (await (await runServer(t)).status()).whatsapp; assert.equal(a.ntfyConfigured, false); assert.equal(a.configured, false);
  const b = (await (await runServer(t, { env: { NTFY_TOPIC: 'gizli-kanal-1' } })).status()).whatsapp; assert.equal(b.ntfyConfigured, true); assert.equal(b.ntfyFromEnv, true);
});

/** Sayfanın betiğini sahte bir tarayıcıda çalıştırır */
function browser(html, reply) {
  const els = new Map(), el = () => ({ innerText: '', innerHTML: '', className: '', value: '', style: {}, dataset: {}, scrollTop: 0, classList: { add() {}, remove() {}, toggle: () => false } });
  const get = (id) => { if (!els.has(id)) els.set(id, el()); return els.get(id); };
  const doc = { body: el(), activeElement: null, getElementById: get }, store = { getItem: () => null, setItem() {}, removeItem() {} }, timers = [];
  const script = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
  new Function('window', 'document', 'localStorage', 'fetch', 'setInterval', script)({}, doc, store, async () => reply(), (f) => timers.push(f));
  return { text: (id) => get(id).innerText, shown: (id) => get(id).style.display !== 'none', step: async () => { timers.forEach((f) => f()); await wait(20); } };
}

test('sunucuya ulaşılamayınca ekran bunu söyler, bağlantı gelince normale döner', async (t) => {
  const s = await runServer(t, { gist: backup({ mainEngine: await engineState() }), env }), data = await s.until((x) => x.engine.positions.length === 18, 'motor');
  const html = await (await fetch(s.url + '/')).text(); let mode = 'ok';
  const page = browser(html, () => { if (mode === 'yok') throw new Error('ağ yok'); return { ok: mode === 'ok', json: async () => data }; });
  await wait(20); assert.equal(page.text('liveStatus'), 'Çalışıyor');
  for (mode of ['yok', '502']) {
    await page.step(); assert.equal(page.text('liveStatus'), 'Çalışıyor', 'tek aksama uyarı değildir');
    await page.step(); await page.step();
    assert.equal(page.text('liveStatus'), 'Bağlantı yok', mode); assert.match(page.text('enError'), /ulaşılamıyor.*\d\d:\d\d/); assert.ok(page.shown('enError'));
    mode = 'ok'; await page.step(); assert.equal(page.text('liveStatus'), 'Çalışıyor'); assert.ok(!page.shown('enError'));
  }
});

test('küçük kaldığı için açılmayan BTC/ETH ekranda nedeniyle yazar', async (t) => {
  const s = await runServer(t, { gist: backup({ mainEngine: await engineState() }), env }), data = await s.until((x) => x.engine.positions.length === 18, 'motor');
  data.engine.positions = data.engine.positions.filter((p) => p.symbol !== 'BTCUSDT'); data.engine.tooSmall = [{ sleeve: 'YON', symbol: 'BTCUSDT', usd: 7.5, min: 50 }];
  const page = browser(await (await fetch(s.url + '/')).text(), () => ({ ok: true, json: async () => data })); await wait(20);
  assert.match(page.text('enDir'), /^ETH long$/); assert.match(page.text('enDirWhy'), /BTC.*\$7\.50.*\$50/);
});

// ---- 29.12.2026: kasa bir kez $100'den yeniden başlar ----
const oldRun = async () => ({ ...(await engineState()), startedAt: Date.parse('2026-12-24T20:38:00Z') });

test('eski dönemin yedeğiyle açılınca kasa bir kez $100 olur, kayıtlar ve açık işlemler temizlenir, motor yeniden karar verir', async (t) => {
  const s = await runServer(t, { gist: backup({ mainEngine: await oldRun() }) }), x = await s.until((y) => y.engine.positions.length === 18 && y.cloudVault.pushCount > 0, 'temiz başlangıç');
  assert.ok(Math.abs(x.stats.balance - 100) < 1e-6, String(x.stats.balance)); assert.equal(x.history.length, 0); assert.ok(x.resetEpoch > 0);
  await s.until(() => s.gist().mainEngine.positions.length === 18, 'yeni yedek'); const g = s.gist();
  assert.equal(g.history.length, 0); assert.equal(g.mainEngine.startBalance, 100); assert.ok(g.mainEngine.startedAt > Date.now() - 60000 * 60); assert.ok(g.mainEngine.positions.every((p) => p.openedAt > g.mainEngine.startedAt - 1));
  // aynı yedekle yeniden açılış: ikinci kez sıfırlamaz
  g.history = [trade(1)]; g.balance = 110; const again = await runServer(t, { gist: g }), z = await again.status();
  assert.equal(z.history.length, 1); assert.ok(Math.abs(z.stats.balance - g.mainEngine.cash) < 1); assert.equal(z.resetEpoch, g.resetEpoch); assert.equal(z.engine.positions.length, 18);
});

test('yedek geç okunursa sıfırlama da okunduktan sonra yapılır; yedek okunmadan üstüne yazılmaz', async (t) => {
  const old = backup({ mainEngine: await oldRun() }), s = await runServer(t, { gist: old, gistDown: true }); await wait(1500);
  assert.equal((await s.status()).cloudVault.restorePending, true); assert.equal(s.gist().history.length, 1);
  s.setGistDown(false); const x = await s.until((y) => !y.cloudVault.restorePending && y.engine.positions.length === 18 && y.history.length === 0, 'geç sıfırlama'); assert.ok(Math.abs(x.stats.balance - 100) < 1e-6);
});

test('sıfırlamadan sonra elle yüklenen eski yedek, yeniden açılışta silinmez', async (t) => {
  const old = backup({ mainEngine: await oldRun() }), s = await runServer(t, { gist: old, env }); await s.until((y) => y.resetEpoch > 0, 'sıfırlama');
  assert.equal((await s.post('/api/import-backup', old, PASSWORD)).status, 200); await s.until(() => s.gist().resetEpoch > 0 && s.gist().history.length === 1, 'yedeğe yazılması');
  const again = await runServer(t, { gist: s.gist(), env }), x = await again.status(); assert.equal(x.history.length, 1); assert.equal(x.engine.positions.length, 18);
});
