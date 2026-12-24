const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDailyTrendLab, computeTargets, toDaily, CFG } = require('../daily_trend_lab');

const DAY = 86400000;
const D0 = Date.UTC(2026, 5, 10); // 10 Haziran 2026

/** Sahte Binance: 25 coin; UP* yükselir, DN* düşer. btcUp, BTC'nin yönünü belirler. */
function market({ btcUp = true } = {}) {
  const syms = ['BTCUSDT', 'BNBUSDT', ...Array.from({ length: 12 }, (_, i) => `UP${i}USDT`), ...Array.from({ length: 11 }, (_, i) => `DN${i}USDT`)];
  const m = { btcUp, down: new Set(), delisted: new Set(), funding: [], calls: [] };
  const price = (s, day) => {
    const n = (day - D0) / DAY; const dir = s === 'BTCUSDT' ? (m.btcUp ? 1 : -1) : s.startsWith('DN') ? -1 : 1;
    return 100 * Math.exp(dir * 0.004 * n + 0.02 * Math.sin(n * 2.1 + s.length));
  };
  m.price = price;
  m.fetch = (clock) => async (url) => {
    m.calls.push(url);
    const q = new URLSearchParams(url.split('?')[1] || ''); const s = q.get('symbol');
    if ([...m.down].some((k) => url.includes(k))) return null;
    if (url.includes('exchangeInfo')) return { symbols: [...syms.map((x) => ({ symbol: x, status: m.delisted.has(x) ? 'SETTLING' : 'TRADING', contractType: 'PERPETUAL', underlyingType: 'COIN' })), { symbol: 'TSLAUSDT', status: 'TRADING', contractType: 'PERPETUAL', underlyingType: 'EQUITY' }] };
    if (url.includes('ticker/24hr')) return [...syms, 'TSLAUSDT'].map((x) => ({ symbol: x, quoteVolume: '9e7' }));
    if (url.includes('ticker/price')) return syms.map((x) => ({ symbol: x, price: String(price(x, Math.floor(clock() / DAY) * DAY)) }));
    if (url.includes('fundingRate')) return m.funding.filter((f) => f.symbol === s && f.fundingTime >= Number(q.get('startTime')));
    if (url.includes('klines')) {
      const end = Number(q.get('endTime')), rows = [];
      for (let d = Math.floor(end / DAY) * DAY - (Number(q.get('limit')) - 1) * DAY; d <= end; d += DAY) rows.push([d, 0, 0, 0, String(price(s, d + DAY)), 0, d + DAY - 1, String(5e7 + s.length * 1e6)]);
      return rows;
    }
    throw new Error('beklenmeyen istek ' + url);
  };
  return m;
}

function lab(m, startMs = D0 + 60000) {
  const t = { now: startMs }; const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trend-'));
  const make = () => createDailyTrendLab({ dataDir, fetchBinance: m.fetch(() => t.now), now: () => t.now, pause: async () => {} });
  return { t, make, L: make() };
}
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} ${a} ≈ ${b}`);

test('yalnızca yükselen coinleri LONG alır, hisse kontratını almaz', async () => {
  const { L } = lab(market()); await L.tick();
  const s = L.getPublicStatus();
  assert.ok(s.positions.length > 0);
  assert.ok(s.positions.every((p) => !p.symbol.startsWith('DN') && p.symbol !== 'TSLAUSDT'));
  assert.ok(s.universe.length <= CFG.universeSize && !s.universe.includes('TSLAUSDT'));
});

test('BTC 100 gün ortalamasının altındaysa nakitte kalır ve açık pozisyonları kapatır', async () => {
  const m = market(); const { L, t } = lab(m); await L.tick();
  assert.ok(L.getPublicStatus().positions.length > 0);
  m.btcUp = false; t.now += DAY; await L.tick();
  const s = L.getPublicStatus();
  assert.equal(s.btc.ok, false); assert.equal(s.positions.length, 0); assert.ok(s.closedTrades.length > 0);
});

test('aynı gün içinde ikinci kez karar vermez', async () => {
  const { L, t } = lab(market()); await L.tick(); t.now += 3600000; await L.tick(); t.now += 3600000; await L.tick();
  assert.equal(L.getPublicStatus().decisions.length, 1);
});

test('gün dönümünden hemen sonra 60 sn bekler', async () => {
  const { L } = lab(market(), D0 + 20000); await L.tick();
  assert.equal(L.getPublicStatus().decisions.length, 0);
});

test('veri eksikse pozisyonlara dokunmaz, 5 dk sonra yeniden dener', async () => {
  const m = market(); const { L, t } = lab(m); await L.tick(); const before = L.getPublicStatus().positions.map((p) => p.symbol).sort();
  m.btcUp = false; m.down.add('symbol=UP3USDT&interval'); t.now += DAY; await L.tick();
  let s = L.getPublicStatus(); assert.deepEqual(s.positions.map((p) => p.symbol).sort(), before); assert.ok(s.lastError);
  const n = m.calls.length; t.now += 60000; await L.tick(); assert.ok(m.calls.length - n < 40 && L.getPublicStatus().decisions.length === 1);
  m.down.clear(); t.now += 5 * 60000; await L.tick(); s = L.getPublicStatus();
  assert.equal(s.decisions.length, 2); assert.equal(s.lastError, null); assert.equal(s.positions.length, 0);
});

test('BTC verisi hiç gelmezse kaç deneme olursa olsun işlem açmaz', async () => {
  const m = market(); m.down.add('symbol=BTCUSDT&interval'); const { L, t } = lab(m);
  for (let i = 0; i < 12; i++) { await L.tick(); t.now += 6 * 60000; }
  assert.equal(L.getPublicStatus().positions.length, 0); assert.equal(L.getPublicStatus().decisions.length, 0);
});

test('tek coinin verisi sürekli yoksa 6 denemeden sonra diğerleriyle devam eder', async () => {
  const m = market(); m.down.add('symbol=UP3USDT&interval'); const { L, t } = lab(m);
  for (let i = 0; i < 8; i++) { await L.tick(); t.now += 6 * 60000; }
  const s = L.getPublicStatus(); assert.equal(s.decisions.length, 1); assert.ok(s.positions.length > 0 && !s.positions.some((p) => p.symbol === 'UP3USDT'));
});

test('eksik hacim listesiyle evren kurmaz', async () => {
  const m = market(); const full = m.fetch; m.fetch = (c) => { const f = full(c); return async (u) => { const r = await f(u); return u.includes('24hr') ? r.slice(0, 15) : r; }; };
  const { L } = lab(m); await L.tick(); const s = L.getPublicStatus(); assert.equal(s.decisions.length, 0); assert.equal(s.lastError, 'Hacim listesi eksik');
});

test('işleme kapanan coin son fiyattan kapatılır', async () => {
  const m = market(); const { L, t } = lab(m); await L.tick(); m.delisted.add('UP1USDT'); t.now += DAY; await L.tick();
  const s = L.getPublicStatus(); assert.ok(!s.positions.some((p) => p.symbol === 'UP1USDT')); assert.equal(s.closedTrades.find((c) => c.symbol === 'UP1USDT').reason, 'İşleme kapandı');
});

test('funding: LONG öder, kaçan ödemeler sonradan işlenir, hiçbiri iki kez işlenmez', async () => {
  const m = market(); const { L, t } = lab(m); await L.tick(); const p = L.exportState().positions.find((x) => x.symbol === 'UP2USDT');
  m.funding = [{ symbol: 'UP2USDT', fundingTime: D0, fundingRate: '0.5', markPrice: '100' }, { symbol: 'UP2USDT', fundingTime: D0 + 8 * 3600000, fundingRate: '0.001', markPrice: '100' }, { symbol: 'UP2USDT', fundingTime: D0 + 16 * 3600000, fundingRate: '-0.002', markPrice: '100' }];
  t.now = D0 + 20 * 3600000; await L.tick(); t.now += 3600000; await L.tick();
  near(L.exportState().totalFundingUsd, -p.qty * 100 * 0.001 + p.qty * 100 * 0.002, 1e-9, 'funding'); // açılıştan önceki %50'lik kayıt sayılmaz
});

test('funding kaydı alınamıyorsa durumda uyarı görünür, gelince kalkar', async () => {
  const m = market(); const { L, t } = lab(m); await L.tick(); m.down.add('fundingRate'); t.now += 3600000; await L.tick();
  assert.match(L.getPublicStatus().lastError, /Funding/); m.down.clear(); t.now += 3600000; await L.tick(); assert.equal(L.getPublicStatus().lastError, null);
});

test('muhasebe: kasa = 100 + tüm işlemlerin neti', async () => {
  const m = market(); const { L, t } = lab(m);
  for (let i = 0; i < 40; i++) { if (i === 25) m.btcUp = false; await L.tick(); t.now += DAY; }
  const s = L.exportState(); assert.equal(s.positions.length, 0);
  near(s.equity, 100 + s.closedTrades.reduce((a, c) => a + c.netUsd, 0), 0.01, 'kasa'); assert.ok(s.totalCostUsd > 0);
});

test('yeniden başlatınca ve bulut yedeğinden durum aynen döner; bozuk yedek reddedilir', async () => {
  const m = market(); const { L, make } = lab(m); await L.tick(); const a = L.exportState();
  const B = make(); assert.equal(B.init(), true); assert.deepEqual(B.exportState().positions, a.positions); assert.equal(B.exportState().cash, a.cash);
  const C = lab(m).L; assert.equal(C.importState(JSON.parse(JSON.stringify(a))), true); assert.equal(C.exportState().equity, a.equity);
  assert.equal(C.importState({ positions: [] }), false); assert.equal(C.importState(null), false); assert.equal(C.exportState().equity, a.equity);
});

test('durum okumak hiçbir şeyi değiştirmez', async () => {
  const { L } = lab(market()); await L.tick(); const a = JSON.stringify(L.exportState()); L.getPublicStatus(); L.buildCsvExport(); assert.equal(JSON.stringify(L.exportState()), a);
});

test('ağırlık sınırları: coin başı %25, toplam 2x', () => {
  const rows = (k) => Array.from({ length: 60 }, (_, i) => [D0 - (59 - i) * DAY, 0, 0, 0, 100 * Math.exp(0.001 * i + 0.0001 * Math.sin(i * k)), 0, 0, 1e8]);
  const m = new Map(Array.from({ length: 20 }, (_, i) => [`C${i}`, toDaily(rows(i + 1))]));
  const t = computeTargets(m, [...m.keys()], D0, true); near(t.reduce((a, x) => a + x.w, 0), 2, 1e-9); assert.ok(t.every((x) => x.w <= 0.25));
  assert.deepEqual(computeTargets(m, [...m.keys()], D0, false), []);
});
