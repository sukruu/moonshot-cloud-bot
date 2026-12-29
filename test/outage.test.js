const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLeveragedComboLab } = require('../leveraged_combo_lab');
const { CONFIG } = require('../main_engine');
const { DAY, T_TREND, T_BASKET, market } = require('./fake_market');

const MIN = 60000;
/** Canlıdaki ayarlarla motor: $100 kasa, sahte Binance */
function lab(m, startMs) {
  const t = { now: startMs }, dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kesinti-'));
  return { t, L: createLeveragedComboLab({ dataDir, fetchBinance: m.fetch(() => t.now), now: () => t.now, pause: async () => {}, config: { ...CONFIG, initialBalance: 100 } }) };
}
const of = (L, sleeve) => L.exportState().positions.filter((p) => p.sleeve === sleeve);
/** 5 dakikada bir n kez dener (başarısız karar bu aralıkla yeniden denenir) */
async function retry(L, t, n) { for (let i = 0; i < n; i++) { await L.tick(); t.now += 5 * MIN + 1000; } }

// ---- Fiyat akışı ----
test('fiyat 5 dakikadan uzun gelmezse uyarı çıkar, gelince kalkar', async () => {
  const m = market({ btcUp: false }), { L, t } = lab(m, T_BASKET); await L.tick();
  m.down.add('ticker/price');
  t.now += 4 * MIN; await L.tick(); assert.equal(L.getPublicStatus().lastError, null, 'kısa aksaklık uyarı değildir');
  t.now += 2 * MIN; await L.tick(); assert.match(L.getPublicStatus().lastError, /Fiyat alınamıyor/);
  m.down.clear(); t.now += MIN; await L.tick(); assert.equal(L.getPublicStatus().lastError, null);
});

test('tek coinin fiyatı gelmezse uyarı o coini söyler', async () => {
  const m = market({ btcUp: false }), { L, t } = lab(m, T_BASKET); await L.tick();
  const sym = of(L, 'SEPET')[0].symbol; m.noPrice.add(sym);
  t.now += 6 * MIN; await L.tick();
  const e = L.getPublicStatus().lastError; assert.match(e, /Fiyat alınamıyor/); assert.ok(e.includes(sym), e); assert.ok(!e.includes(of(L, 'SEPET')[1].symbol), e);
});

test('yeniden başlatmada eski kayıt yüklenince fiyat uyarısı hemen çıkmaz', async () => {
  const m = market({ btcUp: false }), { L, t } = lab(m, T_BASKET); await L.tick();
  const b = lab(m, T_BASKET + 3 * 3600000); b.t.now += 10 * MIN;
  assert.equal(b.L.importState(JSON.parse(JSON.stringify(L.exportState()))), true); assert.equal(b.L.getPublicStatus().lastError, null);
});

test('yeni açılan pozisyon, fiyat hemen ardından kesilse bile eski fiyatlı sayılmaz', async () => {
  const m = market({ btcUp: false }), t = { now: T_BASKET }; // motor kararın bir saat öncesinden beri açık
  const L2 = createLeveragedComboLab({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'kesinti-')), now: () => t.now, pause: async () => {}, config: { ...CONFIG, initialBalance: 100 },
    fetchBinance: async (u) => { if (u.includes('ticker/price') && L2.exportState().positions.some((p) => p.sleeve === 'SEPET')) return null; return m.fetch(() => t.now)(u); } });
  t.now += 60 * MIN; await L2.tick(); assert.equal(of(L2, 'SEPET').length, 16); assert.equal(L2.getPublicStatus().lastError, null);
});

test('kararda fiyatı gelmeyen coine dokunulmaz; fiyatı gelince normal işler', async () => {
  const m = market({ btcUp: false }), { L, t } = lab(m, T_BASKET); await L.tick();
  const p = of(L, 'SEPET').find((x) => x.qty > 0), qty = p.qty; m.noPrice.add(p.symbol);
  t.now += DAY; await L.tick();
  const kept = of(L, 'SEPET').find((x) => x.symbol === p.symbol); assert.ok(kept, 'pozisyon duruyor'); assert.equal(kept.qty, qty);
  assert.equal(L.exportState().closedTrades.filter((x) => x.symbol === p.symbol).length, 0);
  m.noPrice.clear(); t.now += DAY; await L.tick();
  assert.notEqual((of(L, 'SEPET').find((x) => x.symbol === p.symbol) || {}).qty, qty, 'sonraki kararda ayarlanır ya da kapanır');
});

test('işleme kapanan coin fiyatı gelmese de kapatılır', async () => {
  const m = market({ btcUp: false }), { L, t } = lab(m, T_BASKET); await L.tick();
  const sym = of(L, 'SEPET')[0].symbol; m.noPrice.add(sym); m.delisted.add(sym);
  t.now += DAY; await L.tick();
  assert.equal(L.exportState().closedTrades.find((x) => x.symbol === sym).reason, 'İşleme kapandı');
});

// ---- Eksik veriyle karar ----
const dailyDown = (m, keep) => m.syms.filter((s) => !keep.includes(s)).forEach((s) => m.down.add(`symbol=${s}&interval=1d`));

test('ay listesi mumların çoğu yokken kurulmaz; veri gelince tam kurulur', async () => {
  const m = market(), { L, t } = lab(m, T_TREND); dailyDown(m, ['BTCUSDT', 'ETHUSDT', 'UP0USDT']);
  await retry(L, t, 9);
  assert.equal(L.exportState().universeMonth, null); assert.equal(of(L, 'TREND').length, 0); assert.match(L.getPublicStatus().lastError, /Trend/);
  m.down.clear(); await L.tick();
  assert.equal(L.exportState().universe.length, 20); assert.ok(of(L, 'TREND').length > 3);
});

test('uzun kesintide en çok %10 eksikle ay listesi yine kurulur', async () => {
  const m = market(), { L, t } = lab(m, T_TREND); ['DN20USDT', 'DN21USDT', 'DN22USDT'].forEach((s) => m.down.add(`symbol=${s}&interval=1d`));
  await L.tick(); assert.equal(L.exportState().universeMonth, null, 'ilk denemelerde tam veri beklenir');
  t.now += 5 * MIN + 1000; await retry(L, t, 7);
  assert.equal(L.exportState().universe.length, 20);
});

test('dünkü başarısız denemeler bugünkü kararı gevşetmez', async () => {
  const m = market({ btcUp: false }), { L, t } = lab(m, T_BASKET); m.down.add('ticker/24hr'); await retry(L, t, 8);
  m.down.clear(); m.down.add('premiumIndex'); t.now = T_BASKET + DAY; await L.tick();
  assert.equal(of(L, 'SEPET').length, 0); assert.match(L.getPublicStatus().lastError, /Funding oranları/);
  m.down.clear(); t.now += 5 * MIN + 1000; await L.tick(); assert.equal(of(L, 'SEPET').length, 16);
});

// ---- Binance'in en küçük emir tutarı ----
test('en küçük emirden küçük pozisyon açılmaz, nedeni durumda yazar', async () => {
  const m = market({ btcUp: false }); m.minNotional = { BTCUSDT: 60, ETHUSDT: 5 }; const { L } = lab(m, T_BASKET); await L.tick();
  assert.deepEqual(of(L, 'YON').map((p) => p.symbol), ['ETHUSDT']);
  const s = L.getPublicStatus().tooSmall; assert.equal(s.length, 1); assert.deepEqual([s[0].sleeve, s[0].symbol, s[0].min], ['YON', 'BTCUSDT', 60]); assert.ok(s[0].usd > 0 && s[0].usd <= 50);
});

test('küçük ekleme yapılmaz; küçük azaltma ve kapatma yapılır', async () => {
  const m = market({ btcUp: false }), { L, t } = lab(m, T_BASKET); await L.tick();
  const before = new Map(of(L, 'SEPET').map((p) => [p.symbol, Math.abs(p.qty)])); for (const s of m.syms) m.minNotional[s] = 5;
  t.now += DAY; await L.tick();
  const now = of(L, 'SEPET').filter((p) => before.has(p.symbol)), cost = L.exportState().decisions.find((d) => d.sleeve === 'SEPET');
  assert.ok(now.length > 5); assert.ok(now.every((p) => Math.abs(p.qty) <= before.get(p.symbol) + 1e-12), 'hiçbiri büyümedi');
  assert.ok(now.some((p) => Math.abs(p.qty) < before.get(p.symbol) - 1e-12), 'küçülenler ayarlandı'); assert.ok(cost.resized > 0);
});

test('sınırın üstündeki emirler aynen yapılır', async () => {
  const a = market({ btcUp: false }), b = market({ btcUp: false }); for (const s of b.syms) b.minNotional[s] = 5;
  const x = lab(a, T_BASKET), y = lab(b, T_BASKET); await x.L.tick(); await y.L.tick();
  const list = (L) => L.exportState().positions.map((p) => [p.symbol, p.qty]);
  assert.deepEqual(list(y.L), list(x.L)); assert.deepEqual(y.L.getPublicStatus().tooSmall, []);
});

// ---- Saatte bir funding ödeyen coin ----
test('saatte bir ödenen funding 4 saatlik tutarıyla değerlendirilir; 8 saatte bir ödeyen aynı oranla alınır', async () => {
  const picks = async (interval) => { const m = market({ btcUp: false }); m.premium = { UP0USDT: 0.0003 }; m.interval = { UP0USDT: interval }; const { L } = lab(m, T_BASKET); await L.tick(); return of(L, 'SEPET').map((p) => p.symbol); };
  const hourly = await picks(1), eight = await picks(8), four = await picks(4);
  assert.equal(hourly.includes('UP0USDT'), false, '4 saatte %0,12: alınmaz'); assert.equal(hourly.length, 16, 'yerine sıradaki girer');
  assert.ok(eight.includes('UP0USDT')); assert.ok(four.includes('UP0USDT'));
});

test('ödeme aralıkları alınamazsa sepet yine kurulur, uyarı yazılır', async () => {
  const m = market({ btcUp: false }); m.down.add('fundingInfo'); const { L } = lab(m, T_BASKET); await L.tick();
  assert.equal(of(L, 'SEPET').length, 16); assert.ok(L.getPublicStatus().logs.some((l) => l.type === 'WARN' && /funding aralık/i.test(l.msg)));
});
