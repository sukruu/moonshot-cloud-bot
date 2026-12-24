/**
 * 📡 ANA MOTOR: 8 long + 8 short sepet + günlük trend (2x) — yalnızca simülasyon
 *
 * Kurallar leveraged_combo_lab.js ile aynı; farkı: sepet 15+15 yerine 8+8 ve %60 kârda satış. Ayrı bir kasa açmaz: sayfanın mevcut
 * kasasından devam eder ve kapanan her işlemi sayfanın geçmişine yazar.
 *   kasa (kapanan işlemler) = başlangıç + geçmişe yazılan net sonuçlar
 *   gösterilen kasa         = kasa + açık pozisyonların neti
 *
 * Geçmiş test (mumlar gerçek, Aralık 2026 funding'i tahmini): 2021 – Haz 2024 yılda +%143, Tem 2024 – 24 Ara 2026
 * yılda +%107 (kâr al olmadan +%145 ve +%73), en büyük düşüş -%51; 8 Ekim – 24 Aralık 2026: -%4.
 * %60 kuralı yaklaşık 80 sürüm denenerek seçildi: kârlılığı KANITLANMIŞ DEĞİLDİR. Canlı sonuca bakıp sık sık değiştirme.
 */

const { createLeveragedComboLab } = require('./leveraged_combo_lab');

// candidatePool geniş: likit coin sayısı 130'u geçince dar liste, geçmiş testte alınan bazı coinleri hiç görmüyordu
const CONFIG = Object.freeze({ name: 'TAB1_8X8_2X', kTop: 8, bufferRank: 13, candidatePool: 400, initialBalance: 0, takeProfit: 0.6 });
const SLEEVES = { TREND: { strategy: 'TREND30', label: 'Trend', days: 30 }, SEPET: { strategy: 'SEPET8', label: 'Sepet 8+8', days: 14 } };

const round = (v, d) => Number(Number(v).toFixed(d));
const sideOf = (p) => (p.qty > 0 ? 'LONG' : 'SHORT');
const signed = (v) => `${v < 0 ? '-' : '+'}%${Math.abs(v).toFixed(1)}`;
const tag = (p) => `[${SLEEVES[p.sleeve].label} ${sideOf(p)} | ${SLEEVES[p.sleeve].days}g ${signed(p.signalPct || 0)}]`;

/** Kapanan pozisyon -> geçmiş kaydı. ROI, pozisyonun en büyük hâlinin 2x teminatına göredir. */
function toHistoryRecord(p) {
  const notional = Math.max(p.peakNotional || 0, Math.abs(p.qty) * p.entryPrice), margin = notional / 2;
  return {
    symbol: p.symbol, side: sideOf(p), entryPrice: p.entryPrice, exitPrice: p.currentPrice,
    entryTimeMs: p.openedAt, closeTimeMs: p.closedAt, durationMin: Math.round((p.closedAt - p.openedAt) / 60000),
    mfe: p.mfe || 0, mae: p.mae || 0, pnl: p.net, roi: (p.net / margin) * 100,
    grossPnl: p.net + p.costUsd, feeUsd: p.costUsd, slipUsd: 0, // brüt: fiyat farkı + funding
    exitReason: p.reason, radarTag: tag(p), signal: SLEEVES[p.sleeve].label, strategy: SLEEVES[p.sleeve].strategy,
    margin: round(margin, 2), leverage: 2, notional: round(notional, 2), balanceAfter: round(p.settledAfter, 2)
  };
}

/**
 * host: sunucudaki kasa — getBalance, setBalance, addTrade, save, onDecision, onLiquidated, onTakeProfit ve
 * closeLegacyPositions (eski motordan açık kalanları kapatır; hepsi kapandıysa true).
 */
function createMainEngine({ host, ...deps }) {
  const lab = createLeveragedComboLab({
    ...deps, config: CONFIG, stateFile: 'main_engine_state.json', title: '📡 [8+8]',
    onTradeClosed: (p) => host.addTrade(toHistoryRecord(p)),
    onDecision: host.onDecision,
    onLiquidated: (x) => { if (host.onLiquidated) host.onLiquidated(x); },
    onTakeProfit: (p) => { if (host.onTakeProfit) host.onTakeProfit(toHistoryRecord(p)); },
    onStateChanged: () => { host.setBalance(lab.account().settled); host.save(); }
  });
  let starting = false;

  function adopt(ok) {
    if (ok && lab.account().started) host.setBalance(lab.account().settled);
    return ok;
  }

  async function tick() {
    if (!lab.account().started) {
      if (starting) return;
      starting = true;
      try {
        if (!(await host.closeLegacyPositions())) return;
        if (!lab.account().started && !(host.getBalance() > 0)) return; // boş kasayla başlamaz; getStatus nedenini söyler
        if (!lab.account().started) lab.start(host.getBalance()); // bu arada yedek yüklenmiş olabilir
      } finally { starting = false; }
    }
    await lab.tick();
  }

  function getStatus() {
    const a = lab.account(), s = lab.getPublicStatus();
    const empty = !a.started && !(host.getBalance() > 0);
    return {
      started: a.started, equity: a.started ? a.equity : host.getBalance(), openPnl: a.positions.reduce((t, p) => t + p.net, 0),
      grossX: s.stats.grossX, longX: s.stats.longX, shortX: s.stats.shortX, btc: s.btc, stopped: a.liquidated || empty,
      nextTrendAt: s.nextTrendAt, nextBasketAt: s.nextBasketAt, nextTrendStr: s.nextTrendStr, nextBasketStr: s.nextBasketStr, lastError: empty ? 'Kasa boş: motor başlamıyor. Devam etmek için Sıfırla düğmesini kullan.' : s.lastError,
      startedStr: s.startedStr, costUsd: s.stats.totalCostUsd, fundingUsd: s.stats.totalFundingUsd,
      positions: a.positions.map((p) => ({
        symbol: p.symbol, side: sideOf(p), sleeve: SLEEVES[p.sleeve].label, signalPct: p.signalPct, signalDays: SLEEVES[p.sleeve].days,
        entryPrice: p.entryPrice, currentPrice: p.currentPrice, targetPrice: p.targetPrice, notional: Math.abs(p.qty) * p.currentPrice,
        movePct: (p.currentPrice / p.entryPrice - 1) * 100, pnl: p.net, openedAt: p.openedAt
      })).sort((x, y) => x.sleeve.localeCompare(y.sleeve) || x.side.localeCompare(y.side) || y.notional - x.notional)
    };
  }

  return {
    init: () => adopt(lab.init()),
    importState: (s) => adopt(lab.importState(s)),
    exportState: lab.exportState,
    reset: (balance) => lab.start(balance),
    tick, getStatus
  };
}

module.exports = { createMainEngine, toHistoryRecord, CONFIG };
