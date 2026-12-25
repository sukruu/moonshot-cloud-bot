const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLeveragedComboLab, pickBasket, CFG } = require('../leveraged_combo_lab');
const { directionTargets, DAYS } = require('../btc_eth_direction');
const { toDaily } = require('../daily_trend_lab');
const { H4, DAY, D0, T_TREND, T_BASKET, market } = require('./fake_market');

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} ${a} ≈ ${b}`);
const of = (L, sleeve) => L.exportState().positions.filter((p) => p.sleeve === sleeve);
const size = (ps) => ps.reduce((a, p) => a + Math.abs(p.qty * p.currentPrice), 0);
const ratioCalls = (m) => m.calls.filter((u) => u.includes('globalLongShortAccountRatio')).length;

function lab(m, startMs, config) {
  const t = { now: startMs }, dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yeni-'));
  const make = () => createLeveragedComboLab({ dataDir, fetchBinance: m.fetch(() => t.now), now: () => t.now, pause: async () => {}, config: { kTop: 8, bufferRank: 13, ...config } });
  return { t, make, L: make() };
}

// ---- BTC + ETH yönü ----
const daily = (drift, n = 100) => toDaily(Array.from({ length: n }, (_, i) => [D0 - (n - 1 - i) * DAY, 0, 0, 0, 100 * Math.exp(drift * i + 0.02 * Math.sin(i * 2.1)), 0, 0, 1e9]));

test('yön: düşen coinde short, yükselende long; ikisi toplam en çok 1 kat', () => {
  const t = directionTargets(new Map([['BTCUSDT', daily(-0.01)], ['ETHUSDT', daily(0.01)]]), D0);
  assert.deepEqual(t.map((x) => [x.sym, x.side]), [['BTCUSDT', -1], ['ETHUSDT', 1]]);
  assert.ok(t.every((x) => x.w > 0.3 && x.w <= 0.5), JSON.stringify(t));
  assert.ok(t[0].signalPct < 0 && t[1].signalPct > 0);
});

test('yön: süreler birbiriyle çelişince pozisyon küçülür, eşitse açılmaz', () => {
  // Son 25 gün düşüş, öncesi yükseliş: 10/14/20/25 gün aşağı, 40/50/60 gün yukarı
  const mixed = toDaily(Array.from({ length: 100 }, (_, i) => [D0 - (99 - i) * DAY, 0, 0, 0, 100 * Math.exp(0.02 * Math.min(i, 74) - 0.012 * Math.max(0, i - 74) + 0.005 * Math.sin(i * 2.1)), 0, 0, 1e9]));
  const full = directionTargets(new Map([['BTCUSDT', daily(0.01)]]), D0)[0], half = directionTargets(new Map([['BTCUSDT', mixed]]), D0);
  assert.ok(half.length === 0 || half[0].w < full.w * 0.6, JSON.stringify(half));
});

test('yön: oynak piyasada pozisyon küçülür; verisi eksik coinde karar yok', () => {
  const wild = toDaily(Array.from({ length: 100 }, (_, i) => [D0 - (99 - i) * DAY, 0, 0, 0, 100 * Math.exp(0.02 * i + 0.08 * Math.sin(i * 2.1)), 0, 0, 1e9]));
  const a = directionTargets(new Map([['BTCUSDT', wild]]), D0)[0], b = directionTargets(new Map([['BTCUSDT', daily(0.01)]]), D0)[0];
  assert.ok(a.w < b.w * 0.6, `${a.w} ${b.w}`);
  assert.equal(directionTargets(new Map([['BTCUSDT', daily(0.01, 40)]]), D0), null, '60 günlük geçmiş yoksa');
  assert.equal(Math.max(...DAYS), 60);
});

test('motor: BTC düşerken BTC short açar, ETH yükseldiği için long; varsayılanda kapalı', async () => {
  const x = lab(market({ btcUp: false }), T_TREND, { sizes: { TREND: 1, SEPET: 2, YON: 1 } }); await x.L.tick();
  const y = of(x.L, 'YON'); assert.deepEqual(y.map((p) => [p.symbol, Math.sign(p.qty)]).sort(), [['BTCUSDT', -1], ['ETHUSDT', 1]]);
  assert.ok(size(y) > 50 && size(y) <= 100.1, `yön ${size(y)}`);
  near(size(of(x.L, 'SEPET')), 200, 0.3, 'sepet 2 kat'); assert.equal(of(x.L, 'TREND').length, 0);
  const d = lab(market({ btcUp: false }), T_TREND); await d.L.tick(); assert.equal(of(d.L, 'YON').length, 0);
  assert.equal(d.L.exportState().decisions.some((q) => q.sleeve === 'YON'), false);
});

test('motor: BTC yönü dönünce short kapanır, long açılır; günde bir karar', async () => {
  const m = market({ btcUp: false }), { L, t } = lab(m, T_TREND, { sizes: { TREND: 1, SEPET: 1, YON: 1 } }); await L.tick();
  const n = () => L.exportState().decisions.filter((q) => q.sleeve === 'YON').length; assert.equal(n(), 1);
  t.now += 6 * 3600000; await L.tick(); assert.equal(n(), 1);
  m.btcUp = true; t.now = T_TREND + DAY; await L.tick(); assert.equal(n(), 2);
  assert.ok(of(L, 'YON').find((p) => p.symbol === 'BTCUSDT').qty > 0);
  assert.ok(L.exportState().closedTrades.some((c) => c.sleeve === 'YON' && c.side === 'SHORT'));
});

test('motor: BTC mumu gelmezse yön pozisyonuna dokunulmaz, sonra yeniden denenir', async () => {
  const m = market({ btcUp: false }), { L, t } = lab(m, T_TREND, { sizes: { TREND: 1, SEPET: 1, YON: 1 } }); await L.tick();
  const q = JSON.stringify(of(L, 'YON').map((p) => p.qty)); m.down.add('symbol=ETHUSDT&interval=1d'); t.now = T_TREND + DAY; await L.tick();
  assert.equal(JSON.stringify(of(L, 'YON').map((p) => p.qty)), q); assert.match(L.getPublicStatus().lastError, /Yön/);
  m.down.clear(); t.now += 6 * 60000; await L.tick(); assert.equal(L.getPublicStatus().lastError, null);
});

test('yön bölümü olmayan eski kayıt yüklenir, eldeki pozisyonlar korunur, yön ilk turda kurulur', async () => {
  const m = market({ btcUp: false }), old = lab(m, T_BASKET); await old.L.tick();
  const s = JSON.parse(JSON.stringify(old.L.exportState())); delete s.sleeves.YON;
  const x = lab(m, T_BASKET + 3600000, { sizes: { TREND: 1, SEPET: 1, YON: 1 } }); assert.equal(x.L.importState(JSON.parse(JSON.stringify(s))), true);
  assert.doesNotThrow(() => x.L.getPublicStatus());
  await x.L.tick();
  assert.deepEqual(of(x.L, 'SEPET').map((p) => [p.symbol, p.qty]), s.positions.map((p) => [p.symbol, p.qty]));
  assert.equal(of(x.L, 'YON').length, 2);
  const again = lab(m, T_BASKET + 3600000, { sizes: { TREND: 1, SEPET: 1, YON: 1 } }); assert.equal(again.L.importState(JSON.parse(JSON.stringify(x.L.exportState()))), true); assert.equal(of(again.L, 'YON').length, 2);
});

test('muhasebe üç bölümle de tutar; kasa batarsa hepsi kapanır', async () => {
  const m = market({ btcUp: false }), { L, t } = lab(m, T_TREND, { sizes: { TREND: 1, SEPET: 2, YON: 1 }, crowdWeight: 1 }); await L.tick();
  for (let d = 1; d < 8; d++) {
    m.btcUp = d % 3 === 0; m.jump = { [`UP${d}USDT`]: 0.7 }; t.now = T_TREND + d * DAY; await L.tick(); t.now = T_BASKET + d * DAY; await L.tick();
    const s = L.exportState(), a = L.account(); near(a.equity, a.settled + a.positions.reduce((q, p) => q + p.net, 0), 1e-6, `gün ${d}`);
    near(s.cash, 100 + Object.values(s.sleeves).reduce((q, z) => q + z.cash, 0), 1e-6, `gün ${d} bölümler`);
  }
  for (const p of of(L, 'SEPET')) m.jump[p.symbol] = (m.jump[p.symbol] || 1) * (p.qty > 0 ? 0.3 : 2.2);
  t.now += 60000; await L.tick(); assert.ok(L.exportState().liquidatedAt); assert.equal(L.exportState().positions.length, 0);
});

// ---- Eşit pay ----
test('eşit pay: aynı coinler seçilir, her birine aynı tutar düşer; varsayılanda oynak coine daha az', async () => {
  const usd = (L) => of(L, 'SEPET').map((p) => Math.abs(p.qty * p.currentPrice)), spread = (v) => Math.max(...v) / Math.min(...v);
  const a = lab(market({ btcUp: false }), T_BASKET), b = lab(market({ btcUp: false }), T_BASKET, { equalWeight: true }); await a.L.tick(); await b.L.tick();
  assert.deepEqual(of(b.L, 'SEPET').map((p) => p.symbol).sort(), of(a.L, 'SEPET').map((p) => p.symbol).sort());
  assert.ok(spread(usd(a.L)) > 1.05, `varsayılan ${spread(usd(a.L))}`); near(spread(usd(b.L)), 1, 1e-6, 'eşit'); near(size(of(b.L, 'SEPET')), 100, 0.2, 'toplam aynı');
});

// ---- Kalabalık ----
test('kalabalık: herkesin long olduğu coin alınmaz, kalabalığın kaçtığı coin öne geçer', async () => {
  const m = market({ btcUp: false }), base = lab(m, T_BASKET); await base.L.tick();
  assert.ok(of(base.L, 'SEPET').some((p) => p.symbol === 'UP0USDT' && p.qty > 0)); assert.equal(ratioCalls(m), 0, 'kapalıyken istek atmaz');
  m.crowd = { UP0USDT: 9, UP12USDT: 0.2 };
  const x = lab(m, T_BASKET, { crowdWeight: 1 }); await x.L.tick();
  const longs = of(x.L, 'SEPET').filter((p) => p.qty > 0).map((p) => p.symbol);
  assert.ok(!longs.includes('UP0USDT'), longs.join()); assert.ok(longs.includes('UP12USDT'), longs.join());
  assert.equal(longs.length, 8); assert.ok(ratioCalls(m) >= 40);
});

test('kalabalık: bütün oranlar aynıysa seçim değişmez', async () => {
  const m = market({ btcUp: false }), a = lab(m, T_BASKET), b = lab(m, T_BASKET, { crowdWeight: 1 }); await a.L.tick(); await b.L.tick();
  assert.deepEqual(of(b.L, 'SEPET').map((p) => p.symbol).sort(), of(a.L, 'SEPET').map((p) => p.symbol).sort());
});

test('kalabalık verisi gelmezse bekler; 6 denemeden sonra yalnız fiyat sıralamasıyla devam eder', async () => {
  const m = market({ btcUp: false }), { L, t } = lab(m, T_BASKET, { crowdWeight: 1 }); m.down.add('globalLongShortAccountRatio'); await L.tick();
  assert.equal(of(L, 'SEPET').length, 0); assert.match(L.getPublicStatus().lastError, /long\/short oranı/);
  for (let i = 0; i < 7; i++) { t.now += 5 * 60000 + 1000; await L.tick(); }
  assert.equal(of(L, 'SEPET').length, 16); assert.equal(L.getPublicStatus().lastError, null);
  assert.ok(L.exportState().logs.some((l) => /kalabalık verisi olmadan/i.test(l.msg)));
});

test('kalabalık oranı yalnız sıralamaya girecek coinler için istenir; küçük coinlerin eksik oranı kararı geciktirmez', async () => {
  const m = market({ btcUp: false }); for (let i = 0; i < 60; i++) { const s = `UP${100 + i}USDT`; m.syms.push(s); m.volume[s] = 8e6; m.down.add(`symbol=${s}&period`); } // $10M sınırının altında
  const { L } = lab(m, T_BASKET, { crowdWeight: 1 }); await L.tick();
  assert.equal(L.getPublicStatus().lastError, null); assert.equal(of(L, 'SEPET').length, 16);
  assert.ok(!m.calls.some((u) => /symbol=UP1\d\dUSDT&period/.test(u)));
});

test('kalabalık: birkaç coinin oranı eksik ya da eskiyse o coin nötr sayılır, karar ertelenmez', async () => {
  const m = market({ btcUp: false }); m.crowd = { UP0USDT: 9 }; m.crowdOld = new Set(['UP0USDT']); m.down.add('symbol=DN5USDT&period');
  const { L } = lab(m, T_BASKET, { crowdWeight: 1 }); await L.tick();
  assert.equal(of(L, 'SEPET').length, 16); assert.equal(L.getPublicStatus().lastError, null);
  assert.ok(of(L, 'SEPET').some((p) => p.symbol === 'UP0USDT'), 'bir günlük eski oran kullanılmaz');
});

test('pickBasket: kalabalık puanı testteki formülle aynı (iki z puanının toplamı, ±3 sınır)', () => {
  const m = market({ btcUp: false }), end = T_BASKET - 2 * 60000, coins = m.syms.filter((s) => /^(UP|DN)/.test(s)).map((sym, i) => {
    const bars = new Map(); for (let k = 1; k <= 90; k++) { const t = end - k * H4, c = m.price(sym, t + H4); bars.set(t, { h: c * 1.01, l: c * 0.99, c, q: 2e7 }); }
    return { sym, bars, price: m.price(sym, end), funding: 0.0001, crowd: i % 7 === 0 ? undefined : 0.5 + ((i * 37) % 48) / 16 };
  });
  const cfg = { ...CFG, kTop: 8, bufferRank: 13, crowdWeight: 1 }, got = pickBasket(coins, new Map(), end, cfg);
  const base = pickBasket(coins, new Map(), end, { ...CFG, kTop: 24, bufferRank: 24, crowdWeight: 0 }), sc = new Map(base.map((x) => [x.sym, x.score]));
  const z = (pairs) => { const v = pairs.map((p) => p[1]), mu = v.reduce((a, b) => a + b, 0) / v.length, sd = Math.sqrt(v.reduce((a, b) => a + (b - mu) ** 2, 0) / v.length); return new Map(pairs.map(([s, x]) => [s, Math.max(-3, Math.min(3, (x - mu) / sd))])); };
  const zs = z([...sc]), zc = z(coins.filter((c) => c.crowd > 0).map((c) => [c.sym, -c.crowd])), want = [...sc.keys()].sort((a, b) => zs.get(b) + (zc.get(b) || 0) - zs.get(a) - (zc.get(a) || 0));
  assert.deepEqual(got.filter((x) => x.side > 0).map((x) => x.sym), want.slice(0, 8)); assert.deepEqual(got.filter((x) => x.side < 0).map((x) => x.sym), want.slice(-8).reverse());
});
