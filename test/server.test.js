const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runServer, wait } = require('./run_server');
const { market } = require('./fake_market');
const { createMainEngine } = require('../main_engine');

const PASSWORD = 'deneme şifresi 1', env = { ADMIN_PASSWORD: PASSWORD, NTFY_TOPIC: 'deneme-kanali' };
const trade = (id, x = {}) => ({ id, time: '10:00:00', dateFullStr: '20.12.2026 10:00:00', symbol: 'AAAUSDT', side: 'LONG', entryPrice: 1, exitPrice: 1.1, durationMin: 60, mfe: 1, mae: 1, pnl: 10.79, roi: 5, exitReason: 'Sıralamadan çıktı', radarTag: '[Sepet 8+8 LONG | 14g +%5.0]', ...x });
const backup = (x = {}) => ({ version: 'V12.0', balance: 132.38, initialBalance: 100, activePositions: [], dailyArchive: {}, history: [3, 2, 1].map((i) => trade(i)), ...x });
const bal = (s) => Math.round(Number(s.stats.balance) * 1e6) / 1e6; // toplama sırasından gelen 1e-13'lük yuvarlama farkı sayılmaz

test('yedek okunamazsa motor bekler ve yedeğe dokunmaz; okununca kasa ve geçmiş geri gelir', async (t) => {
  const s = await runServer(t, { gist: backup(), gistDown: true, env });
  await wait(3000); // 50 kat hızda 2,5 dakika
  let x = await s.status();
  assert.equal(x.cloudVault.restorePending, true);
  assert.equal(x.engine.positions.length, 0, 'yedek yokken işlem açılmaz');
  s.setGistDown(false);
  x = await s.until((y) => y.engine.positions.length === 18, 'yedekten sonra motorun başlaması');
  assert.equal(bal(x), 132.38); assert.equal(x.history.length, 3); assert.equal(x.cloudVault.restorePending, false);
  await s.until((y) => y.cloudVault.pushCount > 0, 'yeni yedek');
  assert.equal(s.gist().history.length, 3); assert.ok(Math.abs(s.gist().balance - 132.38) < 1e-6);
});

test('yedek okunamazken şifreyle sıfırlama yeni kasayı başlatır, eski yedek geri gelip üstüne yazmaz', async (t) => {
  const s = await runServer(t, { gist: backup(), gistDown: true, env });
  assert.equal((await s.post('/api/reset-balance?amount=100', {}, PASSWORD)).status, 200);
  s.setGistDown(false);
  await s.until((y) => y.engine.positions.length === 18 && y.cloudVault.pushCount > 0, 'sıfırdan başlama');
  assert.equal(bal(await s.status()), 100); assert.equal(s.gist().history.length, 0);
});

test('şifresiz hiçbir değişiklik yapılamaz', async (t) => {
  const s = await runServer(t, { gist: backup(), env });
  const calls = [['/api/reset-balance?amount=100'], ['/api/import-backup', backup({ balance: 5, history: [] })], ['/api/whatsapp-config', { enabled: false }], ['/api/whatsapp-test', { onOpen: true }], ['/api/cloud-backup-now']];
  for (const [p, body] of calls) for (const pw of [undefined, 'yanlis']) assert.equal((await s.post(p, body, pw)).status, 401, `${p} ${pw}`);
  assert.equal((await fetch(s.url + '/api/reset-balance?amount=100', { headers: { 'X-Admin-Password': encodeURIComponent(PASSWORD) } })).status, 405, 'bağlantı açmak sıfırlamaz');
  let x = await s.status();
  assert.equal(bal(x), 132.38); assert.equal(x.history.length, 3); assert.equal(x.whatsapp.enabled, true); assert.equal(x.whatsapp.onOpen, false);
  assert.equal((await fetch(s.url + '/api/status')).headers.get('access-control-allow-origin'), null, 'başka siteler okuyamaz');
  assert.equal((await s.post('/api/reset-balance?amount=100', {}, PASSWORD)).status, 200);
  assert.equal(bal(await s.status()), 100);
});

test('sunucuda şifre tanımlı değilse değiştiren işlemler kapalıdır', async (t) => {
  const s = await runServer(t);
  const r = await s.post('/api/reset-balance?amount=50', {}, 'herhangi');
  assert.equal(r.status, 403); assert.match((await r.json()).error, /ADMIN_PASSWORD/);
  assert.equal(bal(await s.status()), 100);
});

test('bozuk kayıtlı yedek yüklenmez; geçerli yedek yüklenir', async (t) => {
  const s = await runServer(t, { gist: backup(), env }), evil = '<img src=x onerror=alert(1)>';
  const bad = [{ symbol: evil }, { side: evil }, { pnl: 'x' }, { mfe: '1' }, { durationMin: evil }, { time: 5 }];
  for (const b of bad) assert.equal((await s.post('/api/import-backup', backup({ history: [trade(1, b)] }), PASSWORD)).status, 400, JSON.stringify(b));
  assert.equal((await s.post('/api/import-backup', backup({ history: [null] }), PASSWORD)).status, 400);
  assert.equal((await s.status()).history.length, 3, 'reddedilen yedek hiçbir şeyi değiştirmez');
  assert.equal((await s.post('/api/import-backup', backup({ balance: 110, history: [trade(1, { symbol: '币安人生USDT' })] }), PASSWORD)).status, 200);
  assert.equal(bal(await s.status()), 110);
});

test('kayıttaki metin sayfaya kod olarak basılmaz', async (t) => {
  const evil = '<b id=kotu>';
  const s = await runServer(t, { gist: backup({ history: [trade(1, { symbol: evil, side: evil, time: evil, radarTag: evil, exitReason: evil })] }), env });
  const html = await (await fetch(s.url + '/')).text();
  assert.ok(html.includes('&lt;b id=kotu&gt;')); assert.ok(!html.includes(evil));
  // Tarayıcıdaki tablo da aynı alanları temizlemeli
  const script = html.slice(html.lastIndexOf('<script>'));
  assert.doesNotMatch(script, />\$\{(h\.(symbol|side|time)|p\.(symbol|sleeve)|(sig|exit)\.short)\}</);
});

test('bildirim tercihi bulut yedeğinde saklanır ve yeniden başlatmada geri gelir', async (t) => {
  const a = await runServer(t, { gist: backup(), env });
  assert.equal((await a.post('/api/whatsapp-config', { enabled: false, onClose: false, onOpen: false }, PASSWORD)).status, 200);
  await a.until(() => a.gist().notify && a.gist().notify.enabled === false, 'tercihin yedeklenmesi');
  assert.deepEqual(Object.keys(a.gist().notify).sort(), ['enabled', 'onClose', 'onOpen'], 'telefon ve anahtar yedeğe yazılmaz');
  const w = (await (await runServer(t, { gist: a.gist(), env })).status()).whatsapp;
  assert.deepEqual([w.enabled, w.onClose, w.onOpen], [false, false, false]);
  const e = (await (await runServer(t, { gist: a.gist(), env: { ...env, NTFY_ENABLED: 'true' } })).status()).whatsapp;
  assert.equal(e.enabled, true, 'Render ayarı önceliklidir');
});

test('durum yanıtı gerçek kayıt sayısını verir; sayfa onu gösterir', async (t) => {
  const s = await runServer(t, { gist: backup({ history: Array.from({ length: 80 }, (_, i) => trade(80 - i)) }), env });
  const x = await s.status();
  assert.equal(x.history.length, 50); assert.equal(x.historyCount, 80);
  assert.match(await (await fetch(s.url + '/')).text(), /getElementById\("histCount"\)\.innerText = data\.historyCount;/);
});

test('CSV sinyal adı eksi sinyalli işlemlerde de doğru yazılır', async (t) => {
  const s = await runServer(t, { gist: backup({ history: [trade(1, { side: 'SHORT', signal: 'Sepet 8+8', radarTag: '[Sepet 8+8 SHORT | 14g -%30.4]' })] }), env });
  const [head, row] = (await (await fetch(s.url + '/api/download-csv')).text()).trim().split('\n').map((l) => l.split(';'));
  const i = head.findIndex((c) => c.includes('Sinyal') && !c.includes('Radar Sinyali')), j = head.findIndex((c) => c.includes('Radar Sinyali'));
  assert.equal(row[j === -1 ? i : j], '"Sepet 8+8"');
});

test('bildirimde kasa tutarı dolar işaretiyle yazılır', async (t) => {
  const s = await runServer(t, { gist: backup(), env });
  assert.equal((await s.post('/api/whatsapp-test', {}, PASSWORD)).status, 200);
  assert.match(s.sent().at(-1), /Güncel Kasa: \$1\d\d\.\d\d /);
});

test('dosyadan yüklenen yedek, kaldırılan kasaların kayıtlarını ve başlangıç bakiyesini de geri getirir', async (t) => {
  const s = await runServer(t, { gist: backup(), env }), old = { positions: [], kaynak: 'trend' };
  assert.equal((await s.post('/api/import-backup', backup({ initialBalance: 200, balance: 210, trendLab: old }), PASSWORD)).status, 200);
  const b = await (await fetch(s.url + '/api/backup-json')).json();
  assert.deepEqual(b.trendLab, old); assert.equal(b.initialBalance, 200); assert.equal(b.stats.equityPnl, '10.00');
});

test('bağlantı testi, sepetin kullandığı long/short oranına ulaşılıp ulaşılmadığını da gösterir', async (t) => {
  const s = await runServer(t, { gist: backup(), env }), x = await (await fetch(s.url + '/api/test-fetch')).json();
  assert.deepEqual(x.mirrorTests.filter((m) => m.type === 'oran').map((m) => m.ok), [true, true]);
});

test('kâr al satışı geçmişe yazılır, telefona bildirilir ve sayfada kural olarak yazar', async (t) => {
  const m = market({ btcUp: false }); let kasa = 100;
  const E = createMainEngine({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'kar-')), fetchBinance: m.fetch(() => Date.now()), pause: async () => {}, host: { getBalance: () => kasa, setBalance: (v) => { kasa = v; }, closeLegacyPositions: async () => true, addTrade() {}, onDecision() {}, save() {} } });
  await E.tick();
  const state = E.exportState(), p = state.positions.find((x) => x.sleeve === 'SEPET' && x.qty > 0); p.entryPrice /= 2; p.firstPrice = p.entryPrice; p.qty *= 2; // %100 kârda
  const s = await runServer(t, { gist: backup({ mainEngine: state }), env }), x = await s.until((y) => y.history.some((h) => h.exitReason === 'Kâr al +%60'), 'kâr al satışı');
  const h = x.history[0]; assert.equal(h.symbol, p.symbol); assert.ok(h.pnl > 0); assert.equal(x.engine.positions.length, 17);
  await wait(300);
  const msg = s.sent().filter((l) => l.includes(p.symbol)); assert.equal(msg.length, 1); assert.match(msg[0], /Kâr al \+%60/);
  const html = await (await fetch(s.url + '/')).text(); assert.match(html, /🎯 Kâr al %60/, 'geçmiş tablosu'); assert.match(html, /<b>Kâr al<\/b>/, 'kurallar');
});

test('bağlantı testi üst üste çağrılınca dışarıya yeniden istek yapmaz', async (t) => {
  const s = await runServer(t, { gist: backup(), env }), ask = async () => (await fetch(s.url + '/api/test-fetch')).json();
  const count = () => s.requests().filter((u) => u.includes('symbol=BTCUSDT&period=5m')).length;
  const before = count(), [a, b] = await Promise.all([ask(), ask()]), c = await ask();
  assert.deepEqual([b.mirrorTests, c.mirrorTests], [a.mirrorTests, a.mirrorTests]);
  assert.ok(count() - before <= 3, 'tek deneme: iki adres, motorun kendi isteği'); // eskiden 6
});

test('vadeli hacim listesi alınamazsa spot listesi kullanılmaz; sepet kurulmaz ve nedeni yazar', async (t) => {
  const s = await runServer(t, { gist: backup(), env, files: { liste_yok: '' } });
  const x = await s.until((q) => /Hacim|hacim|liste/.test(q.engine.lastError || ''), 'liste uyarısı');
  assert.equal(x.engine.positions.length, 0);
  assert.deepEqual(s.requests().filter((u) => u.includes('/api/v3/')), []);
});

test('eski 15 dakikalık motorun fiyat taraması çalışmaz', async (t) => {
  const s = await runServer(t, { gist: backup(), env });
  await s.until((x) => x.engine.positions.length > 0, 'ilk kararlar');
  assert.deepEqual(s.requests().filter((u) => u.includes('interval=5m')), []);
});

test('5 MB üstündeki istek askıda kalmaz, nedeni söylenir', async (t) => {
  const s = await runServer(t, { env }), r = await s.post('/api/whatsapp-config', { x: 'a'.repeat(6 * 1024 * 1024) }, PASSWORD);
  assert.equal(r.status, 413);
  assert.match((await r.json()).error, /5 MB/);
});

test('durum yanıtındaki düşüş, bu motorun açık işlemler dahil kendi zirvesine göredir', async (t) => {
  const s = await runServer(t, { gist: backup(), env }), x = await s.until((q) => q.engine.positions.length > 0, 'ilk kararlar'); // masraf kadar düşüş var
  assert.ok(x.engine.ddPct > 0 && x.engine.ddPct < 5, 'düşüş ' + x.engine.ddPct);
  assert.ok(x.engine.maxDdPct >= x.engine.ddPct);
  assert.equal(x.stats.drawdownPct, x.engine.ddPct.toFixed(1));
});
