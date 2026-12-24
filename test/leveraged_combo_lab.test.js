const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLeveragedComboLab, pickBasket, CFG } = require('../leveraged_combo_lab');

const H4 = 4 * 3600000, DAY = 86400000;
const D0 = Date.UTC(2026, 5, 10); // 10 Haziran 2026 00:00 UTC
const T_TREND = D0 + 4 * 60000, T_BASKET = D0 + 16 * 3600000 + 2 * 60000;

/** Sahte Binance: BTC, ETH + 24 yükselen (UP) + 24 düşen (DN) coin. Numara büyüdükçe hareket yavaşlar. */
function market({ btcUp = true } = {}) {
  const syms = ['BTCUSDT', 'ETHUSDT', ...Array.from({ length: 24 }, (_, i) => `UP${i}USDT`), ...Array.from({ length: 24 }, (_, i) => `DN${i}USDT`)];
  const m = { btcUp, syms, down: new Set(), delisted: new Set(), funding: [], premium: {}, jump: {}, volume: {}, calls: [] };
  m.price = (s, t) => {
    const n = (t - D0) / DAY, k = Number((s.match(/\d+/) || [0])[0]);
    const drift = s === 'BTCUSDT' ? (m.btcUp ? 0.004 : -0.004) : s === 'ETHUSDT' ? 0.002 : (s.startsWith('UP') ? 1 : -1) * (0.012 - k * 0.0004);
    return 100 * Math.exp(drift * n + 0.02 * Math.sin(n * 5.3 + k)) * (m.jump[s] || 1);
  };
  m.fetch = (clock) => async (url) => {
    m.calls.push(url);
    const q = new URLSearchParams(url.split('?')[1] || ''), s = q.get('symbol');
    if ([...m.down].some((k) => url.includes(k))) return null;
    if (url.includes('exchangeInfo')) return { symbols: [...syms.map((x) => ({ symbol: x, status: m.delisted.has(x) ? 'SETTLING' : 'TRADING', contractType: 'PERPETUAL', underlyingType: 'COIN' })), { symbol: 'TSLAUSDT', status: 'TRADING', contractType: 'PERPETUAL', underlyingType: 'EQUITY' }] };
    if (url.includes('ticker/24hr')) return [...syms, 'TSLAUSDT'].map((x) => ({ symbol: x, quoteVolume: String(m.volume[x] || 9e7) }));
    if (url.includes('ticker/price')) return syms.map((x) => ({ symbol: x, price: String(m.price(x, clock())) }));
    if (url.includes('premiumIndex')) return syms.map((x) => ({ symbol: x, lastFundingRate: String(m.premium[x] || 0.0001) }));
    if (url.includes('fundingRate')) return m.funding.filter((f) => f.symbol === s && f.fundingTime >= Number(q.get('startTime')));
    if (url.includes('klines')) {
      const step = q.get('interval') === '4h' ? H4 : DAY, end = Number(q.get('endTime')), rows = [];
      const vol = (m.volume[s] || 9e7) * (step / DAY);
      for (let t = Math.floor(end / step) * step - (Number(q.get('limit')) - 1) * step; t <= end; t += step) {
        const o = m.price(s, t), c = m.price(s, t + step);
        rows.push([t, String(o), String(Math.max(o, c) * 1.01), String(Math.min(o, c) * 0.99), String(c), 0, t + step - 1, String(vol)]);
      }
      return rows;
    }
    throw new Error('beklenmeyen istek ' + url);
  };
  return m;
}

function lab(m, startMs) {
  const t = { now: startMs }, dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'combo-'));
  const make = () => createLeveragedComboLab({ dataDir, fetchBinance: m.fetch(() => t.now), now: () => t.now, pause: async () => {} });
  return { t, make, L: make() };
}
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} ${a} ≈ ${b}`);
const of = (L, sleeve) => L.exportState().positions.filter((p) => p.sleeve === sleeve);
const size = (ps) => ps.reduce((a, p) => a + Math.abs(p.qty * p.currentPrice), 0);

test('sepet: 15 long + 15 short, her taraf kasanın yarısı; majör ve hisse yok', async () => {
  const { L } = lab(market({ btcUp: false }), T_BASKET); await L.tick(); // trend nakitte: kasa tam $100
  const b = of(L, 'SEPET'), lo = b.filter((p) => p.qty > 0), sh = b.filter((p) => p.qty < 0);
  assert.equal(lo.length, 15); assert.equal(sh.length, 15);
  near(size(lo), 50, 0.01, 'long'); near(size(sh), 50, 0.01, 'short');
  assert.ok(lo.every((p) => p.symbol.startsWith('UP')) && sh.every((p) => p.symbol.startsWith('DN')));
});

test('trend: yalnızca long alır; toplam büyüklük karar anında kasanın 2 katını geçmez', async () => {
  const { L } = lab(market(), T_BASKET); await L.tick();
  const tr = of(L, 'TREND'); assert.ok(tr.length > 0 && tr.every((p) => p.qty > 0));
  const s = L.exportState(); assert.ok(size(tr) <= 100.01, `trend ${size(tr)}`); assert.ok(size(s.positions) <= CFG.leverage * 100 + 0.02);
  assert.ok(size(s.positions) > 150, 'kaldıraç gerçekten kullanılmalı');
});

test('BTC 100 gün ortalamasının altındayken trend nakitte, sepet çalışmaya devam eder', async () => {
  const { L } = lab(market({ btcUp: false }), T_BASKET); await L.tick();
  assert.equal(of(L, 'TREND').length, 0); assert.equal(of(L, 'SEPET').length, 30); assert.equal(L.getPublicStatus().btc.ok, false);
});

test('trend 00:00, sepet 16:00 UTC kararını günde birer kez verir', async () => {
  const { L, t } = lab(market(), T_TREND); await L.tick(); // açılışta ikisi de hemen kurulur
  const n = () => { const d = L.exportState().decisions; return [d.filter((x) => x.sleeve === 'TREND').length, d.filter((x) => x.sleeve === 'SEPET').length]; };
  assert.deepEqual(n(), [1, 1]);
  t.now = D0 + 10 * 3600000; await L.tick(); assert.deepEqual(n(), [1, 1]);
  t.now = D0 + 16 * 3600000 + 10000; await L.tick(); assert.deepEqual(n(), [1, 1], '60 sn beklemeli');
  t.now = T_BASKET; await L.tick(); assert.deepEqual(n(), [1, 2]);
  t.now = D0 + 23 * 3600000; await L.tick(); assert.deepEqual(n(), [1, 2]);
  t.now = T_TREND + DAY; await L.tick(); assert.deepEqual(n(), [2, 2]);
});

test('stop yok: %40 ters giden sepet pozisyonu gün içinde kapatılmaz', async () => {
  const m = market(); const { L, t } = lab(m, T_BASKET); await L.tick();
  m.jump.UP0USDT = 0.6; t.now += 3600000; await L.tick();
  const p = of(L, 'SEPET').find((x) => x.symbol === 'UP0USDT'); assert.ok(p && p.currentPrice < p.entryPrice * 0.65); assert.equal(L.exportState().closedCount, 0);
});

test('sepet verisi eksikse pozisyonlara dokunmaz, 5 dk sonra yeniden dener', async () => {
  const m = market(); const { L, t } = lab(m, T_BASKET); await L.tick(); const before = JSON.stringify(of(L, 'SEPET').map((p) => [p.symbol, p.qty]));
  m.down.add('symbol=UP3USDT&interval=4h'); t.now = T_BASKET + DAY; await L.tick();
  assert.equal(JSON.stringify(of(L, 'SEPET').map((p) => [p.symbol, p.qty])), before); assert.match(L.getPublicStatus().lastError, /Sepet/);
  m.down.clear(); t.now += 6 * 60000; await L.tick();
  assert.equal(L.getPublicStatus().lastError, null); assert.notEqual(JSON.stringify(of(L, 'SEPET').map((p) => [p.symbol, p.qty])), before);
});

test('eksik hacim listesiyle sepet kurmaz', async () => {
  const m = market(); const full = m.fetch; m.fetch = (c) => { const f = full(c); return async (u) => { const r = await f(u); return u.includes('24hr') ? r.slice(0, 35) : r; }; };
  const { L } = lab(m, T_BASKET); await L.tick(); assert.equal(of(L, 'SEPET').length, 0); assert.match(L.getPublicStatus().lastError, /Hacim listesi eksik/);
});

test('tek coinin verisi hiç gelmezse 6 denemeden sonra diğerleriyle devam eder', async () => {
  const m = market(); m.down.add('symbol=UP3USDT&interval=4h'); const { L, t } = lab(m, T_BASKET);
  for (let i = 0; i < 8; i++) { await L.tick(); t.now += 6 * 60000; }
  assert.equal(of(L, 'SEPET').length, 30); assert.ok(!of(L, 'SEPET').some((p) => p.symbol === 'UP3USDT'));
});

test('Binance uzun süre kısmi veri verirse sepeti yarım listeyle yeniden kurmaz', async () => {
  const m = market({ btcUp: false }); const { L, t } = lab(m, T_BASKET); await L.tick(); const before = of(L, 'SEPET').map((p) => p.symbol).sort();
  for (let i = 0; i < 9; i++) m.down.add(`symbol=UP${i}USDT&interval=4h`); t.now = T_BASKET + DAY;
  for (let i = 0; i < 15; i++) { await L.tick(); t.now += 6 * 60000; }
  assert.deepEqual(of(L, 'SEPET').map((p) => p.symbol).sort(), before); assert.match(L.getPublicStatus().lastError, /4 saatlik mumu eksik/);
});

test('funding: long öder, short alır, hiçbir ödeme iki kez işlenmez', async () => {
  const m = market({ btcUp: false }); const { L, t } = lab(m, T_BASKET); await L.tick();
  const up = of(L, 'SEPET').find((p) => p.symbol === 'UP2USDT'), dn = of(L, 'SEPET').find((p) => p.symbol === 'DN2USDT');
  const at = D0 + DAY; m.funding = ['UP2USDT', 'DN2USDT'].flatMap((symbol) => [{ symbol, fundingTime: D0 + 8 * 3600000, fundingRate: '0.5', markPrice: '100' }, { symbol, fundingTime: at, fundingRate: '0.001', markPrice: '100' }]);
  t.now = at + 30 * 60000; await L.tick(); t.now += 3600000; await L.tick();
  const f = (s) => of(L, 'SEPET').find((p) => p.symbol === s).fundingUsd;
  near(f('UP2USDT'), -up.qty * 0.1, 1e-9, 'long'); near(f('DN2USDT'), -dn.qty * 0.1, 1e-9, 'short'); assert.ok(f('UP2USDT') < 0 && f('DN2USDT') > 0);
});

test('aynı coin iki tarafta da varsa funding ikisine de birer kez işlenir', async () => {
  const m = market(); const { L, t } = lab(m, T_BASKET); await L.tick();
  const sym = of(L, 'TREND').map((p) => p.symbol).find((s) => of(L, 'SEPET').some((p) => p.symbol === s)); assert.ok(sym);
  m.funding = [{ symbol: sym, fundingTime: T_BASKET + 3600000, fundingRate: '0.001', markPrice: '100' }];
  t.now = T_BASKET + 2 * 3600000; await L.tick(); t.now += 3600000; await L.tick();
  for (const k of ['TREND', 'SEPET']) { const p = of(L, k).find((x) => x.symbol === sym); near(p.fundingUsd, -p.qty * 0.1, 1e-9, k); }
});

test('aşırı funding ödeyecek yöne girmez', async () => {
  const m = market(); m.premium = { UP0USDT: 0.001, DN0USDT: -0.001 }; const { L } = lab(m, T_BASKET); await L.tick();
  assert.ok(!of(L, 'SEPET').some((p) => p.symbol === 'UP0USDT' || p.symbol === 'DN0USDT')); assert.equal(of(L, 'SEPET').length, 30);
});

/** n coinlik yapay liste; puan sırası = numara sırası */
function coins(n) {
  const end = D0;
  return Array.from({ length: n }, (_, i) => {
    const k = new Map(); let c = 100;
    for (let b = 90; b >= 1; b--) { const o = c; c *= Math.exp((n / 2 - i) * 0.0005 + 0.01 * (b % 2 ? 1 : -1)); k.set(end - b * H4, { h: Math.max(o, c) * 1.01, l: Math.min(o, c) * 0.99, c, q: 1e7 }); }
    return { sym: `C${i}`, bars: k, price: c, funding: 0 };
  });
}

test('tampon: sırası 24 içinde kalan eldeki coin korunur, dışına çıkan bırakılır', () => {
  const xs = coins(50).map((x) => ({ ...x, price: 100 })); const longs = (prev) => pickBasket(xs, prev, D0).filter((x) => x.side > 0).map((x) => x.sym);
  assert.deepEqual(longs(new Map()).sort(), Array.from({ length: 15 }, (_, i) => `C${i}`).sort());
  const kept = longs(new Map([['C23', 1], ['C24', 1]])); assert.ok(kept.includes('C23') && !kept.includes('C24')); assert.equal(kept.length, 15);
});

test('oynak coine daha az pay verir; taraf başına toplam pay yarım', () => {
  const xs = coins(50).map((x) => ({ ...x, price: 100 })); for (const b of xs[0].bars.values()) { b.h *= 1.05; b.l *= 0.95; }
  const r = pickBasket(xs, new Map(), D0), w = (s) => r.find((x) => x.sym === s).w; assert.ok(w('C0') < w('C1'));
  for (const side of [1, -1]) near(r.filter((x) => x.side === side).reduce((a, x) => a + x.w, 0), 0.5, 1e-9);
});

test('34 coinden az puanlanabiliyorsa, hacmi veya fiyatı düşükse seçmez', () => {
  assert.equal(pickBasket(coins(33).map((x) => ({ ...x, price: 100 })), new Map(), D0), null);
  const xs = coins(50).map((x) => ({ ...x, price: 100 })); xs[0].price = 0.01; for (const b of xs[1].bars.values()) b.q = 1e6;
  const s = pickBasket(xs, new Map(), D0).map((x) => x.sym); assert.ok(!s.includes('C0') && !s.includes('C1'));
});

test('yön değişince eski pozisyon kapanır, ters yönde yenisi açılır', async () => {
  const m = market({ btcUp: false }); const { L, t } = lab(m, T_BASKET); await L.tick();
  const p0 = m.price; m.price = (s, x) => (x <= T_BASKET ? p0(s, x) : p0(s, T_BASKET) ** 2 / p0(s, x)); // o andan sonra herkes yön değiştirir
  for (let d = 1; d <= 20; d++) { t.now = T_BASKET + d * DAY; await L.tick(); }
  const u = of(L, 'SEPET').find((p) => p.symbol === 'UP0USDT'); assert.ok(u && u.qty < 0);
  assert.equal(L.exportState().closedTrades.filter((c) => c.symbol === 'UP0USDT' && c.side === 'LONG').length, 1);
});

test('muhasebe: kasa = 100 + kapanan işlemler + açık pozisyonların neti', async () => {
  const m = market(); const { L, t } = lab(m, T_TREND);
  for (let i = 0; i < 60; i++) { if (i === 35) m.btcUp = false; m.funding.push({ symbol: 'UP1USDT', fundingTime: t.now - 1000, fundingRate: '0.0005', markPrice: '100' }); await L.tick(); t.now += 12 * 3600000; }
  const s = L.exportState(), open = L.getPublicStatus().positions.reduce((a, p) => a + p.netUsd, 0), closed = s.closedTrades.reduce((a, c) => a + c.netUsd, 0);
  assert.ok(s.closedCount > 0 && s.totalCostUsd > 0 && s.totalFundingUsd < 0); near(s.equity, 100 + open + closed, 0.05, 'kasa');
  const st = L.getPublicStatus().stats; near(st.trendUsd + st.basketUsd, st.pnlUsd, 0.03, 'bacaklar');
});

test('kasa teminatı karşılayamaz hâle gelirse her şey kapanır ve sistem durur', async () => {
  const m = market({ btcUp: false }); const { L, t } = lab(m, T_BASKET); await L.tick();
  for (const s of m.syms) if (s.startsWith('DN')) m.jump[s] = 3.5; t.now += 60000; await L.tick();
  let s = L.exportState(); assert.equal(s.positions.length, 0); assert.ok(s.liquidatedAt); assert.ok(s.equity >= 0 && s.equity < 10);
  t.now += 3 * DAY; await L.tick(); s = L.exportState(); assert.equal(s.positions.length, 0); assert.match(L.getPublicStatus().lastError, /battı/i);
});

test('işleme kapanan coin son fiyattan kapatılır', async () => {
  const m = market(); const { L, t } = lab(m, T_BASKET); await L.tick(); m.delisted.add('DN1USDT'); t.now += DAY; await L.tick();
  assert.ok(!of(L, 'SEPET').some((p) => p.symbol === 'DN1USDT')); assert.equal(L.exportState().closedTrades.find((c) => c.symbol === 'DN1USDT').reason, 'İşleme kapandı');
});

test('yeniden başlatınca ve bulut yedeğinden durum aynen döner; bozuk yedek reddedilir', async () => {
  const m = market(); const { L, make } = lab(m, T_BASKET); await L.tick(); const a = L.exportState();
  const B = make(); assert.equal(B.init(), true); assert.deepEqual(B.exportState().positions, a.positions); assert.equal(B.exportState().cash, a.cash);
  const C = lab(m, T_BASKET).L; assert.equal(C.importState(JSON.parse(JSON.stringify(a))), true); assert.equal(C.exportState().equity, a.equity);
  assert.equal(C.importState({ positions: [] }), false); assert.equal(C.importState(null), false); assert.equal(C.exportState().equity, a.equity);
});

test('durum okumak ve CSV almak hiçbir şeyi değiştirmez', async () => {
  const { L } = lab(market(), T_BASKET); await L.tick(); const a = JSON.stringify(L.exportState()); L.getPublicStatus(); assert.match(L.buildCsvExport(), /SEPET/); assert.equal(JSON.stringify(L.exportState()), a);
});
