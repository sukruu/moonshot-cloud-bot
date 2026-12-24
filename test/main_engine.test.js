const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMainEngine } = require('../main_engine');
const { DAY, T_BASKET, T_TREND, market } = require('./fake_market');

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} ${a} ≈ ${b}`);

/** 1. sekmenin sunucudaki kasası ve geçmişi */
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
  assert.equal(s.positions.filter((p) => p.side === 'LONG').length, 8);
  assert.equal(s.positions.filter((p) => p.side === 'SHORT').length, 8);
  near(s.positions.reduce((a, p) => a + p.notional, 0), 132.38, 0.2, 'büyüklük');
  near(host.balance, 132.38, 1e-9, 'kapanan işlem yokken kasa');
  near(s.equity, 132.38 - 132.38 * 0.0007, 0.01, 'açık işlemlerin masrafı kasadan düşülmüş görünür');
  assert.equal(host.trades.length, 0);
});

test('eski motordan açık kalan işlem önce kapatılır, yeni motor kalan kasayla başlar', async () => {
  const { E, host } = setup(market({ btcUp: false }), T_BASKET, { legacy: [{ pnl: -2.38 }] }); await E.tick();
  assert.equal(host.legacy.length, 0);
  near(E.getStatus().positions.reduce((a, p) => a + p.notional, 0), 130, 0.2);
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
  assert.equal(x.side, 'LONG'); assert.equal(x.strategy, 'SEPET8'); assert.equal(x.leverage, 2);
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
  near(E.getStatus().positions.reduce((a, p) => a + p.notional, 0), 100, 0.2);
});

test('hacim listesinin başını 2 sentin altındaki coinler doldursa da en güçlü coin kaçmaz', async () => {
  const m = market({ btcUp: false });
  for (let i = 0; i < 135; i++) { const s = `UP${100 + i}USDT`; m.syms.push(s); m.jump[s] = 1e-5; m.volume[s] = 5e8; } // ucuz ama çok hacimli
  const { E } = setup(m, T_BASKET); await E.tick();
  const held = E.getStatus().positions.map((p) => p.symbol);
  assert.equal(held.length, 16);
  assert.ok(held.includes('UP0USDT') && held.includes('DN0USDT'), held.join());
});
