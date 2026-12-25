const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMainEngine, toHistoryRecord, CONFIG } = require('../main_engine');
const { createLeveragedComboLab } = require('../leveraged_combo_lab');
const { DAY, T_BASKET, T_TREND, market } = require('./fake_market');

/** Yalnız sepet: toplam tutar ve pozisyonlar */
const basket = (E) => E.getStatus().positions.filter((p) => p.sleeve === 'Sepet 8+8');
const basketUsd = (E) => basket(E).reduce((a, p) => a + p.notional, 0);
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} ${a} ≈ ${b}`);

/** Sunucudaki kasa ve geçmiş */
function setup(m, startMs, { balance = 132.38, legacy = [] } = {}) {
  const t = { now: startMs }, dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-'));
  const host = {
    balance, legacy: [...legacy], trades: [], decisions: [], saves: 0,
    getBalance: () => host.balance,
    setBalance: (v) => { host.balance = v; },
    closeLegacyPositions: async () => { for (const p of host.legacy) host.balance += p.pnl; host.legacy = []; return true; },
    addTrade: (x) => host.trades.push(x),
    onDecision: (d) => host.decisions.push(d),
    save: () => { host.saves++; }
  };
  const make = () => createMainEngine({ dataDir, fetchBinance: m.fetch(() => t.now), now: () => t.now, pause: async () => {}, host });
  return { t, host, make, E: make() };
}

test('mevcut kasayla başlar: 8 long + 8 short, eski kasa değişmez', async () => {
  const { E, host } = setup(market({ btcUp: false }), T_BASKET); await E.tick();
  const s = E.getStatus();
  for (const side of ['LONG', 'SHORT']) { const b = basket(E).filter((p) => p.side === side); assert.equal(b.length, 8, side); near(b.reduce((a, p) => a + p.notional, 0), 132.38, 0.4, side); }
  assert.deepEqual(s.positions.filter((p) => p.sleeve !== 'Sepet 8+8').map((p) => p.symbol).sort(), ['BTCUSDT', 'ETHUSDT']); assert.ok(s.grossX > 2 && s.grossX <= 3.02, `toplam ${s.grossX}`);
  near(host.balance, 132.38, 1e-9, 'kapanan işlem yokken kasa');
  near(s.equity, 132.38 - basketUsd(E) * 0.0007 - (s.positions.reduce((a, p) => a + p.notional, 0) - basketUsd(E)) * 0.001, 0.01, 'açık işlemlerin masrafı kasadan düşülmüş görünür');
  assert.equal(host.trades.length, 0);
});

test('BTC yükselirken: trend ve BTC/ETH yönü en çok 1 kat, sepet 2 kat; toplam 4 katı geçmez', async () => {
  const { E, t } = setup(market({ btcUp: true }), T_TREND); await E.tick();
  const part = (s, name) => s.positions.filter((p) => p.sleeve === name).reduce((a, p) => a + p.notional, 0) / s.equity, tr = part(E.getStatus(), 'Trend');
  assert.ok(tr > 0.5 && tr <= 1.01, `trend ${tr}`);
  const yon = E.getStatus().positions.filter((p) => p.sleeve === 'BTC/ETH yön'); assert.equal(yon.length, 2); assert.ok(yon.every((p) => p.side === 'LONG'));
  assert.ok(part(E.getStatus(), 'BTC/ETH yön') <= 1.01);
  t.now = T_BASKET; await E.tick();
  const s = E.getStatus(); near(part(s, 'Sepet 8+8'), 2, 0.02, 'sepet'); assert.ok(s.grossX <= 4.05, `toplam ${s.grossX}`);
});

test('BTC düşerken: trend nakitte, BTC short açık; kapanınca geçmişe doğru etiketle yazılır', async () => {
  const m = market({ btcUp: false }), { E, host, t } = setup(m, T_TREND); await E.tick();
  const b = E.getStatus().positions.find((p) => p.symbol === 'BTCUSDT'); assert.equal(b.side, 'SHORT'); assert.equal(b.sleeve, 'BTC/ETH yön'); assert.equal(b.targetPrice, null);
  assert.equal(E.getStatus().positions.some((p) => p.sleeve === 'Trend'), false);
  m.btcUp = true; t.now = T_TREND + DAY; await E.tick();
  const x = host.trades.find((y) => y.symbol === 'BTCUSDT'); assert.equal(x.side, 'SHORT'); assert.equal(x.strategy, 'YON'); assert.equal(x.leverage, 4); assert.match(x.radarTag, /BTC\/ETH yön SHORT/); assert.equal(x.exitReason, 'Yön değişti');
});

test('ana motor sepetteki 16 coine eşit tutar koyar; eski ağırlıkla açılmış pozisyonlar ilk sepet kararında eşitlenir', async () => {
  const spread = (E) => { const v = basket(E).map((p) => p.notional); return Math.max(...v) / Math.min(...v); }, m = market({ btcUp: false });
  const old = createLeveragedComboLab({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'pay-')), fetchBinance: m.fetch(() => T_BASKET), now: () => T_BASKET, pause: async () => {}, config: { ...CONFIG, initialBalance: 100, equalWeight: false } }); await old.tick();
  const { E, t, host } = setup(m, T_BASKET + 3600000); assert.equal(E.importState(JSON.parse(JSON.stringify(old.exportState()))), true); await E.tick();
  assert.ok(spread(E) > 1.05, 'karardan önce dokunulmaz'); assert.equal(basket(E).length, 16);
  t.now = T_BASKET + DAY; await E.tick(); near(spread(E), 1, 0.001, 'karardan sonra'); assert.equal(E.getStatus().lastError, null);
});

test('ana motor kalabalık oranını kullanır', async () => {
  const m = market({ btcUp: false }); m.crowd = { UP0USDT: 9 }; const { E } = setup(m, T_BASKET); await E.tick();
  assert.equal(E.getStatus().positions.some((p) => p.symbol === 'UP0USDT' && p.side === 'LONG'), false);
});

test('1 kat ile açılmış pozisyonlar güncellemede kaybolmaz; ilk sepet kararında 2 kata çıkar', async () => {
  const m = market({ btcUp: false }), x = setup(m, T_BASKET), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'old-'));
  const old = createLeveragedComboLab({ dataDir: dir, fetchBinance: m.fetch(() => x.t.now), now: () => x.t.now, pause: async () => {}, config: { ...CONFIG, crowdWeight: 0, sizes: { TREND: 1, SEPET: 1, YON: 0 } } });
  old.start(132.38); await old.tick();
  assert.equal(x.E.importState(JSON.parse(JSON.stringify(old.exportState()))), true);
  const before = x.E.getStatus(); near(before.grossX, 1, 0.01, 'eski büyüklük');
  x.t.now += 3600000; await x.E.tick(); // karar saati değil: dokunulmaz
  near(basketUsd(x.E), 132.38, 0.6, 'karardan önce'); assert.equal(x.host.trades.length, 0);
  m.jump = { UP0USDT: 1.1 }; x.t.now = T_BASKET + DAY; await x.E.tick();
  const s = x.E.getStatus(); near(basketUsd(x.E) / s.equity, 2, 0.02, 'karardan sonra');
  const kept = s.positions.filter((p) => before.positions.some((q) => q.symbol === p.symbol && q.side === p.side)); assert.ok(kept.length >= 10, `korunan ${kept.length}`);
  for (const p of kept) { const q = before.positions.find((y) => y.symbol === p.symbol); assert.equal(p.openedAt, q.openedAt, p.symbol); near(p.targetPrice, q.targetPrice, 1e-9, `${p.symbol} kâr al fiyatı ilk alıştan`); }
  near(s.equity, x.host.balance + s.openPnl, 1e-6, 'kasa tutuyor');
});

test('eski motordan açık kalan işlem önce kapatılır, yeni motor kalan kasayla başlar', async () => {
  const { E, host } = setup(market({ btcUp: false }), T_BASKET, { legacy: [{ pnl: -2.38 }] }); await E.tick();
  assert.equal(host.legacy.length, 0);
  near(basketUsd(E), 260, 0.4);
});

test('eski işlem kapatılamazsa yeni motor başlamaz', async () => {
  const x = setup(market({ btcUp: false }), T_BASKET); x.host.closeLegacyPositions = async () => false; await x.E.tick();
  assert.equal(x.E.getStatus().started, false); assert.equal(x.E.getStatus().positions.length, 0);
});

test('kapanan her işlem geçmişe yazılır; kasa = başlangıç + geçmişin toplamı, her gün', async () => {
  const m = market(), { E, host, t } = setup(m, T_TREND); await E.tick();
  for (let d = 0; d < 12; d++) {
    t.now = T_BASKET + d * DAY; await E.tick();
    m.jump = { [`UP${d}USDT`]: 0.6, [`DN${d}USDT`]: 1.5 }; // sıralama her gün değişsin
    m.btcUp = d % 5 !== 4;
    t.now = T_TREND + (d + 1) * DAY; await E.tick();
    const s = E.getStatus(), sum = host.trades.reduce((a, x) => a + x.pnl, 0);
    near(host.balance, 132.38 + sum, 1e-6, `gün ${d} kasa`);
    near(s.equity, host.balance + s.openPnl, 1e-6, `gün ${d} açıklar dahil kasa`);
    near(s.openPnl, s.positions.reduce((a, p) => a + p.pnl, 0), 1e-6, `gün ${d} açık toplam`);
  }
  assert.ok(host.trades.length > 10);
  assert.ok(host.decisions.length > 12);
});

test('geçmiş kaydı eski işlem tablosunun beklediği alanları taşır', async () => {
  const m = market({ btcUp: false }), { E, host, t } = setup(m, T_BASKET); await E.tick();
  m.jump = { UP0USDT: 0.5 }; m.premium = { UP0USDT: 0.01 }; t.now = T_BASKET + DAY; await E.tick(); // yarıya düştü, funding'i pahalandı
  const x = host.trades.find((y) => y.symbol === 'UP0USDT');
  assert.ok(x, 'funding sınırını aşan coin kapanmalı');
  assert.equal(x.side, 'LONG'); assert.equal(x.strategy, 'SEPET8'); assert.equal(x.leverage, 4);
  assert.equal(x.durationMin, 1440); assert.equal(x.entryTimeMs, T_BASKET); assert.equal(x.closeTimeMs, t.now);
  near(x.margin * x.leverage, x.notional, 0.011); near(x.roi, x.pnl / x.margin * 100, 0.2);
  near(x.pnl, x.grossPnl - x.feeUsd, 1e-6); near(x.balanceAfter, 132.38 + host.trades.slice(0, host.trades.indexOf(x) + 1).reduce((a, y) => a + y.pnl, 0), 0.006, 'işlem sonrası kasa');
  assert.ok(x.mae > 45 && x.mfe >= 0); assert.ok(x.exitReason && x.radarTag);
  for (const k of ['entryPrice', 'exitPrice', 'pnl', 'roi', 'mfe', 'mae']) assert.ok(Number.isFinite(x[k]), k);
});

test('yeniden başlatma ve bulut yedeği: pozisyonlar ve kasa aynen döner', async () => {
  const m = market(), a = setup(m, T_TREND); await a.E.tick(); a.t.now = T_BASKET; await a.E.tick();
  const again = a.make(); again.init();
  assert.deepEqual(again.getStatus().positions, a.E.getStatus().positions);
  const b = setup(m, a.t.now, { balance: 1 }), saved = JSON.parse(JSON.stringify(a.E.exportState()));
  assert.equal(b.E.importState(saved), true);
  near(b.host.balance, a.host.balance, 1e-9, 'kasa yedekten');
  await b.E.tick();
  assert.equal(b.E.getStatus().positions.length, a.E.getStatus().positions.length);
  assert.equal(b.E.importState({ version: 'x' }), false);
});

test('sıfırlama: açık pozisyonlar silinir, yeni kasayla baştan karar verir', async () => {
  const { E, host, t } = setup(market({ btcUp: false }), T_BASKET); await E.tick();
  host.balance = 100; E.reset(100);
  assert.equal(E.getStatus().positions.length, 0); assert.equal(E.getStatus().equity, 100);
  t.now += 60000; await E.tick();
  near(basketUsd(E), 200, 0.4);
});

test('hacim listesinin başını 2 sentin altındaki coinler doldursa da en güçlü coin kaçmaz', async () => {
  const m = market({ btcUp: false });
  for (let i = 0; i < 135; i++) { const s = `UP${100 + i}USDT`; m.syms.push(s); m.jump[s] = 1e-5; m.volume[s] = 5e8; } // ucuz ama çok hacimli
  const { E } = setup(m, T_BASKET); await E.tick();
  const held = basket(E).map((p) => p.symbol);
  assert.equal(held.length, 16);
  assert.ok(held.includes('UP0USDT') && held.includes('DN0USDT'), held.join());
});

/** Karar sürerken, seçilen istek yapıldığı anda bir şey çalıştırır */
function during(m, part, act) {
  const real = m.fetch; let armed = false, fired = 0;
  m.fetch = (clock) => { const f = real(clock); return async (u) => { if (armed && u.includes(part)) { armed = false; fired++; act(); } return f(u); }; };
  return { arm: () => { armed = true; }, fired: () => fired };
}

for (const part of ['exchangeInfo', 'ticker/24hr', 'klines', 'ticker/price', 'fundingRate']) {
  test(`karar sürerken sıfırlama (${part}): eski funding ve eski plan yeni kasaya geçmez`, async () => {
    const m = market({ btcUp: false }); let x;
    const hook = during(m, part, () => { x.host.balance = 100; x.E.reset(100); });
    x = setup(m, T_BASKET); await x.E.tick();
    for (const s of m.syms) m.funding.push({ symbol: s, fundingTime: T_BASKET + DAY - 3600e3, fundingRate: 0.01, markPrice: 0 });
    x.t.now = T_BASKET + DAY; hook.arm(); await x.E.tick();
    assert.equal(hook.fired(), 1);
    near(x.host.balance, 100, 1e-9, 'yeni kasa'); assert.equal(x.E.getStatus().fundingUsd, 0); assert.equal(x.E.getStatus().lastError, null);
    assert.equal(x.host.trades.length, 0);
    x.t.now += 60000; await x.E.tick();
    assert.equal(basket(x.E).length, 16, 'yeni kasa sonraki turda kendi kararını verir');
    near(basketUsd(x.E), 200, 0.4);
  });
}

test('eski işlemler kapatılırken yüklenen yedek silinmez', async () => {
  const m = market({ btcUp: false }), a = setup(m, T_BASKET); await a.E.tick();
  const saved = JSON.parse(JSON.stringify(a.E.exportState())), b = setup(m, a.t.now, { balance: 50 });
  b.host.closeLegacyPositions = async () => { b.E.importState(saved); return true; };
  await b.E.tick();
  near(b.host.balance, 132.38, 1e-9); assert.equal(basket(b.E).length, 16);
});

test('küçültülen pozisyonun ROI yüzdesi en büyük hâlinin teminatına göre hesaplanır', () => {
  const p = { sleeve: 'SEPET', symbol: 'XUSDT', qty: 1, entryPrice: 2, currentPrice: 2, openedAt: 0, closedAt: 60000, net: 1, costUsd: 0, settledAfter: 1, reason: 'x', peakNotional: 8 };
  const r = toHistoryRecord(p);
  assert.equal(r.roi, 50); assert.equal(r.notional, 8); assert.equal(r.margin, 2); assert.equal(r.leverage, 4);
  assert.equal(toHistoryRecord({ ...p, peakNotional: undefined }).roi, 200, 'eski kayıtlarda eldeki miktar kullanılır');
});

test('motor pozisyonun ulaştığı en büyük tutarı saklar', async () => {
  const m = market({ btcUp: false }), { E, t } = setup(m, T_BASKET); await E.tick();
  const pos = () => E.exportState().positions.find((p) => p.symbol === 'UP0USDT'), first = pos().peakNotional;
  near(first, Math.abs(pos().qty) * pos().entryPrice, 1e-9);
  m.jump = { UP0USDT: 1.5 }; t.now = T_BASKET + DAY; await E.tick(); // yükseldi: payı korumak için küçültülür
  assert.ok(Math.abs(pos().qty) * pos().entryPrice < first * 0.9); near(pos().peakNotional, first, 1e-9);
});

test('en iyi fiyat (MFE) kararlar arasında da en geç 30 dakikada bir kaydedilir', async () => {
  const m = market({ btcUp: false }), { E, t, make, host } = setup(m, T_BASKET); await E.tick();
  const mfe = (e) => e.exportState().positions.find((p) => p.symbol === 'UP0USDT').mfe;
  t.now += 31 * 60000; await E.tick();
  m.jump = { UP0USDT: 1.3 }; t.now += 31 * 60000; const before = host.saves; await E.tick();
  assert.equal(host.saves, before + 1);
  const again = make(); again.init();
  assert.ok(mfe(E) > 25); near(mfe(again), mfe(E), 1e-9);
  t.now += 30000; await E.tick(); assert.equal(host.saves, before + 1, 'her turda kaydetmez');
});

test('kasa batınca haber verilir', async () => {
  const m = market({ btcUp: false }), { E, t, host } = setup(m, T_BASKET), news = []; host.onLiquidated = (x) => news.push(x); await E.tick();
  for (let i = 0; i < 24; i++) m.jump[`DN${i}USDT`] = 6;
  t.now += 60000; await E.tick(); t.now += 60000; await E.tick();
  assert.equal(news.length, 1); assert.equal(news[0].closed, 18); near(news[0].equity, E.getStatus().equity, 1e-9);
  assert.equal(E.getStatus().stopped, true);
});

test('kasa boşsa motor başlamaz ve nedenini söyler', async () => {
  for (const balance of [0, -3]) {
    const { E, host } = setup(market({ btcUp: false }), T_BASKET, { balance }); await E.tick(); await E.tick();
    const s = E.getStatus();
    assert.equal(host.saves, 0); assert.equal(s.stopped, true); assert.match(s.lastError, /Kasa boş/);
    host.balance = 100; E.reset(100); await E.tick();
    assert.equal(E.getStatus().lastError, null); assert.equal(basket(E).length, 16);
  }
});

const openOf = (E, s) => E.getStatus().positions.find((p) => p.symbol === s);

test('kâr al: %60 kâra ulaşan sepet coini karar saati beklenmeden satılır, diğerlerine dokunulmaz', async () => {
  const m = market({ btcUp: false }), { E, host, t } = setup(m, T_BASKET), news = []; host.onTakeProfit = (x) => news.push(x); await E.tick();
  m.jump = { UP0USDT: 1.55, DN0USDT: 0.45 }; t.now += 3600000; await E.tick();
  assert.equal(host.trades.length, 0, '%55 kârda satılmaz');
  m.jump = { UP0USDT: 1.65, DN0USDT: 0.35 }; t.now += 30000; const saves = host.saves; await E.tick();
  assert.deepEqual(host.trades.map((x) => [x.symbol, x.side, x.exitReason]).sort(), [['DN0USDT', 'SHORT', 'Kâr al +%60'], ['UP0USDT', 'LONG', 'Kâr al +%60']]);
  assert.ok(host.trades.every((x) => x.pnl > 0)); assert.equal(basket(E).length, 14); assert.ok(host.saves > saves, 'satış hemen kaydedilir');
  near(host.balance, 132.38 + host.trades.reduce((a, x) => a + x.pnl, 0), 1e-9, 'kasa'); near(E.getStatus().equity, host.balance + E.getStatus().openPnl, 1e-9);
  assert.deepEqual(news.map((x) => x.symbol).sort(), ['DN0USDT', 'UP0USDT']); assert.equal(news[0].exitReason, 'Kâr al +%60');
  t.now += 30000; await E.tick(); assert.equal(host.trades.length, 2, 'ikinci kez satılmaz');
});

test('kâr al: satılan coin 7 gün alınmaz (yeniden başlatmada da), yerine başkası girer, sonra yeniden alınabilir', async () => {
  const m = market({ btcUp: false }), { E, host, t, make } = setup(m, T_BASKET); await E.tick();
  m.jump = { UP0USDT: 1.65 }; t.now += 3600000; await E.tick(); assert.equal(host.trades.length, 1);
  const again = make(); again.init();
  for (let d = 1; d <= 7; d++) { t.now = T_BASKET + d * DAY; await again.tick(); assert.equal(openOf(again, 'UP0USDT'), undefined, `${d}. gün`); assert.equal(basket(again).length, 16); }
  m.premium = Object.fromEntries(basket(again).filter((p) => p.side === 'LONG').slice(0, 1).map((p) => [p.symbol, 0.01])); // bir yer boşalsın
  t.now = T_BASKET + 8 * DAY; await again.tick(); assert.ok(openOf(again, 'UP0USDT'), '8. gün yeniden alınır');
});

test('kâr al: karar anında %60 görülürse satılır ve aynı kararda geri alınmaz', async () => {
  const m = market({ btcUp: false }), { E, host, t } = setup(m, T_BASKET); await E.tick();
  m.jump = { UP0USDT: 1.65 }; t.now = T_BASKET + DAY; await E.tick();
  assert.equal(host.trades.filter((x) => x.exitReason === 'Kâr al +%60').length, 1);
  assert.equal(openOf(E, 'UP0USDT'), undefined); assert.equal(basket(E).length, 16);
});

test('kâr al: trend pozisyonlarına uygulanmaz', async () => {
  const m = market(), { E, host, t } = setup(m, T_TREND); await E.tick();
  const trend = () => E.exportState().positions.filter((p) => p.sleeve === 'TREND').map((p) => p.symbol), held = trend(); assert.ok(held.length > 3);
  for (const s of held) m.jump[s] = 1.8;
  t.now += 3600000; await E.tick();
  assert.deepEqual(host.trades.filter((x) => x.strategy === 'TREND30'), []); assert.deepEqual(trend(), held);
});

test('kâr al kaydı bozuk yedek yüklenmez; kaydı olmayan eski yedek yüklenir', async () => {
  const m = market({ btcUp: false }), { E } = setup(m, T_BASKET); await E.tick();
  const s = JSON.parse(JSON.stringify(E.exportState()));
  for (const cooldown of [null, 5, [], { UP0USDT: 'x' }]) assert.equal(E.importState({ ...s, cooldown }), false, JSON.stringify(cooldown));
  const { cooldown, ...old } = s; assert.deepEqual(cooldown, {}); assert.equal(E.importState(old), true); assert.deepEqual(E.exportState().cooldown, {});
});

test('kâr al ilk alış fiyatına bakar; günlük eklemelerle düşen ortalamaya göre erken satmaz', async () => {
  const m = market({ btcUp: false }), { E, host, t } = setup(m, T_BASKET); await E.tick();
  const first = openOf(E, 'UP0USDT').entryPrice; near(openOf(E, 'UP0USDT').targetPrice, first * 1.6, 1e-9);
  m.jump = { UP0USDT: 0.5 }; t.now = T_BASKET + DAY; await E.tick(); // yarıya düştü: pay sabit kalsın diye ekleme yapılır
  const p = openOf(E, 'UP0USDT'); assert.ok(p.entryPrice < first * 0.85, 'ortalama düştü'); near(p.targetPrice, first * 1.6, 1e-9);
  m.jump = { UP0USDT: 1.3 }; t.now += 3600000; await E.tick();
  assert.ok(openOf(E, 'UP0USDT').movePct > 60, 'ortalamaya göre %60 üstü'); assert.equal(host.trades.filter((x) => x.symbol === 'UP0USDT').length, 0);
  m.jump = { UP0USDT: 1.65 }; t.now += 30000; await E.tick();
  assert.equal(host.trades.find((x) => x.symbol === 'UP0USDT').exitReason, 'Kâr al +%60');
});

test('hedef fiyat: short için ilk fiyatın %60 altı, trendde yok; ilk fiyatı olmayan eski kayıt girişe bakar', async () => {
  const m = market(), { E, t } = setup(m, T_TREND); await E.tick();
  const ps = E.getStatus().positions, s = ps.find((p) => p.symbol === 'DN0USDT'); near(s.targetPrice, s.entryPrice * 0.4, 1e-9);
  assert.ok(ps.filter((p) => p.sleeve !== 'Sepet 8+8').every((p) => p.targetPrice === null));
  const old = JSON.parse(JSON.stringify(E.exportState())); for (const p of old.positions) delete p.firstPrice;
  assert.equal(E.importState(old), true); near(openOf(E, 'DN0USDT').targetPrice, s.entryPrice * 0.4, 1e-9);
  old.positions[0].firstPrice = 'x'; assert.equal(E.importState(old), false);
  const st = E.getStatus(); assert.equal(new Date(st.nextBasketAt).toISOString().slice(11, 16), '16:01'); assert.ok(st.nextTrendAt > t.now && st.nextBasketAt > t.now);
});

test('eski sürümde açılmış pozisyonun hedefi, günlük ayarlamadan sonra da ilk girişine göre kalır', async () => {
  const m = market({ btcUp: false }), { E, t } = setup(m, T_BASKET); await E.tick();
  const old = JSON.parse(JSON.stringify(E.exportState())); for (const p of old.positions) delete p.firstPrice;
  E.importState(old); const first = openOf(E, 'UP0USDT').entryPrice;
  m.jump = { UP0USDT: 0.5 }; t.now = T_BASKET + DAY; await E.tick();
  assert.ok(openOf(E, 'UP0USDT').entryPrice < first * 0.85); near(openOf(E, 'UP0USDT').targetPrice, first * 1.6, 1e-9);
});

test('kâr al satışından önce birikmiş funding işleme yazılır', async () => {
  const m = market({ btcUp: false }), { E, host, t } = setup(m, T_BASKET); await E.tick();
  m.funding.push({ symbol: 'UP0USDT', fundingTime: T_BASKET + 300000, fundingRate: 0.01, markPrice: 0 });
  m.jump = { UP0USDT: 1.65 }; t.now += 600000; await E.tick(); // 30 dakikalık funding kontrolünden önce
  const x = host.trades.find((y) => y.symbol === 'UP0USDT'); assert.equal(x.exitReason, 'Kâr al +%60');
  assert.ok(E.getStatus().fundingUsd < -0.05, 'long öder'); near(host.balance, 132.38 + x.pnl, 1e-9);
});
