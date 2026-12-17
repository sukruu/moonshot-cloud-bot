/**
 * ============================================================================
 * ⚖️ BTC-NÖTR CROSS-SECTIONAL MOMENTUM SEPET LABORATUVARI (M14_SMOOTH_K15_3X_SL18)
 * ============================================================================
 * - V11.9 yönlü bottan %100 bağımsız $100 sanal kasa.
 * - 14 günlük (336s) pürüzsüz Sharpe momentumu (4s log-getiri mean/std · Top 15 LONG + Bottom 15 SHORT).
 * - Kelepçeli ters-volatilite ağırlıklı, dolar-nötr (1.5x LONG + 1.5x SHORT = 3.0x Brüt, Net BTC ≈ 0).
 * - 1.6x sıralama tamponu (hysteresis, 24. sıraya kadar elde tut) ile düşük devir & düşük komisyon.
 * - Tek koin -%18 acil stop + 4x güvenli pozisyon kaldıracı (likidasyon ~%24.5 > %18) + Funding kalkanı (±%0.08).
 * - Doğrulama: 2.6y 50 klasik koin $100→$389 (D41%, +%70/yıl, Sh 1.01) · 150g anti-survivorship 6/6 UTC+ $137 (D24%, Sh 1.64)
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');

const TR_TZ = 'Europe/Istanbul';
function trDateTime(ms) {
  return new Date(ms || Date.now()).toLocaleString('tr-TR', { timeZone: TR_TZ });
}
function trDayKey(ms) {
  return new Date(ms || Date.now()).toLocaleDateString('en-CA', { timeZone: TR_TZ });
}
function utcFundingSlotKey(ms) {
  const d = new Date(ms || Date.now());
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const slotHr = Math.floor(d.getUTCHours() / 8) * 8;
  return `${y}-${m}-${day}T${String(slotHr).padStart(2, '0')}`;
}

function createBtcNeutralBasket(deps) {
  const {
    dataDir,
    fetchBinance,
    isTradableCryptoSymbol,
    refreshExchangeInfoFilter,
    getV118Balance,
    onStateChanged,
    addMainLog
  } = deps;

  const STATE_FILE = path.join(dataDir, 'neutral_basket_state.json');

  const CFG = {
    name: 'M14_SMOOTH_K15_3X_SL18',
    initialBalance: 100.0,
    kTop: 15,              // 15 LONG + 15 SHORT = 30 koin (geniş çeşitlendirme)
    bufferMult: 1.6,       // 24. sıraya kadar elde tut (düşük devir / komisyon)
    grossLev: 3.0,         // 1.5x LONG + 1.5x SHORT = 3.0x brüt (2.6y $389, DD %41 · 150g 6/6+, DD %24)
    posLeverage: 4,        // Pozisyon başı 4x güvenli kaldıraç (likidasyon ~%24.5 > %18 acil stop, teminat ~%75)
    lookbackHours: 336,    // 14 gün (336 x 1s mum)
    scoreStepHours: 4,     // 4s log-getiri pencereleri (84 dilim, tek mum pump'larını eler)
    rebalanceHours: 24,    // Günde 1 rebalance
    oneWayCost: 0.0007,    // %0.05 taker + %0.02 slippage (gerçekçi tek yön)
    singleCoinSlPct: 18.0, // Tek koin -%18 acil sıkışma stopu (4x likidasyon öncesi geniş koruma)
    fundingGuardAbs: 0.0008, // ±%0.08 aşırı funding kalkanı
    minVol24M: 10.0,       // Min $10M 24s hacim
    minPrice: 0.02,        // Min $0.02 fiyat
    maxCandidates: 110     // En likit 110 saf kripto altcoin
  };

  let state = makeFreshState(CFG.initialBalance);
  let isRebalancing = false;
  let isUpdatingMtm = false;
  let lastAutoCheckMs = 0;

  function makeFreshState(v118BaseBal) {
    const now = Date.now();
    const baseV = Number(v118BaseBal) > 0 ? Number(v118BaseBal) : 100.0;
    return {
      version: 'NB_V1',
      active: true,
      startedAt: now,
      resetEpoch: now,
      initialBalance: CFG.initialBalance,
      cashEquity: CFG.initialBalance,
      equity: CFG.initialBalance,
      peakEquity: CFG.initialBalance,
      maxDrawdownPct: 0,
      v118StartBalance: Number(baseV.toFixed(2)),
      lastRebalanceAt: 0,
      nextRebalanceAt: 0,
      rebalanceCount: 0,
      rebalanceWins: 0,
      rebalanceLosses: 0,
      lastRebalanceEquity: CFG.initialBalance,
      totalFeeUsd: 0,
      totalFundingUsd: 0,
      totalLongRealizedUsd: 0,
      totalShortRealizedUsd: 0,
      emergencyStops: 0,
      lastFundingSlot: utcFundingSlotKey(now),
      lastError: null,
      positions: [],        // [{ symbol, side, entryPrice, currentPrice, notional, margin, weight, score, ret7d, atr1h, fundingRate, fundingUsd, pnlUsd, pnlPct, openedAt, rank }]
      rebalanceHistory: [], // [{ id, time, dayKey, equityBefore, equityAfter, periodPnl, periodPct, turnoverPct, feeUsd, fundingUsd, longs, shorts, keptCount, emergencyStopsSince }]
      closedEvents: [],     // [{ id, time, symbol, side, reason, entryPrice, exitPrice, notional, pnlUsd, pnlPct, feeUsd, fundingUsd }]
      dailySnapshots: [],   // [{ dayKey, basketEq, basketPct, v118Bal, v118Pct, comb5050Pct, longPnl, shortPnl }]
      logs: []              // [{ time, type, msg }]
    };
  }

  function logNb(msg, type = 'INFO') {
    const t = new Date().toLocaleTimeString('tr-TR', { timeZone: TR_TZ });
    state.logs.unshift({ time: t, type, msg });
    if (state.logs.length > 100) state.logs.pop();
    if (typeof addMainLog === 'function' && (type === 'TRADE' || type === 'RISK' || type === 'WARN')) {
      addMainLog(`⚖️ [BTC-NÖTR SEPET]: ${msg}`, type);
    }
  }

  function persistLocal() {
    try {
      fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
    } catch (e) {}
    if (typeof onStateChanged === 'function') {
      try { onStateChanged(); } catch (e) {}
    }
  }

  function init() {
    try {
      if (fs.existsSync(STATE_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.positions)) {
          state = { ...makeFreshState(parsed.v118StartBalance || (getV118Balance ? getV118Balance() : 100)), ...parsed };
          recomputeEquityMetrics();
          return true;
        }
      }
    } catch (e) {}
    const curV = getV118Balance ? Number(getV118Balance()) : 100;
    if (isFinite(curV) && curV > 0) state.v118StartBalance = Number(curV.toFixed(2));
    return false;
  }

  function exportState() {
    return {
      ...state,
      rebalanceHistory: (state.rebalanceHistory || []).slice(0, 180),
      closedEvents: (state.closedEvents || []).slice(0, 200),
      dailySnapshots: (state.dailySnapshots || []).slice(0, 180),
      logs: (state.logs || []).slice(0, 60)
    };
  }

  function importState(incoming) {
    if (!incoming || typeof incoming !== 'object' || !Array.isArray(incoming.positions)) return false;
    state = {
      ...makeFreshState(incoming.v118StartBalance || (getV118Balance ? getV118Balance() : 100)),
      ...incoming
    };
    recomputeEquityMetrics();
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8'); } catch (e) {}
    return true;
  }

  function recomputeEquityMetrics() {
    let unreal = 0, longUnreal = 0, shortUnreal = 0, longNotional = 0, shortNotional = 0, marginUsed = 0;
    for (const p of state.positions) {
      const ep = Number(p.entryPrice) || 0;
      const cp = Number(p.currentPrice) || ep;
      const not = Number(p.notional) || 0;
      const movePct = ep > 0 ? (p.side === 'LONG' ? ((cp - ep) / ep) * 100 : ((ep - cp) / ep) * 100) : 0;
      const pnl = not * (movePct / 100);
      p.pnlPct = Number(movePct.toFixed(2));
      p.pnlUsd = Number(pnl.toFixed(3));
      unreal += pnl;
      marginUsed += Number(p.margin) || (not / CFG.posLeverage);
      if (p.side === 'LONG') { longUnreal += pnl; longNotional += not; }
      else { shortUnreal += pnl; shortNotional += not; }
    }
    const eq = Math.max(1.0, Number((state.cashEquity + unreal).toFixed(2)));
    state.equity = eq;
    if (eq > state.peakEquity) state.peakEquity = eq;
    const dd = state.peakEquity > 0 ? ((state.peakEquity - eq) / state.peakEquity) * 100 : 0;
    if (dd > state.maxDrawdownPct) state.maxDrawdownPct = Number(dd.toFixed(2));

    // Update today's snapshot
    const dk = trDayKey(Date.now());
    const v118Now = getV118Balance ? Number(getV118Balance()) : state.v118StartBalance;
    const v118Pct = state.v118StartBalance > 0 ? ((v118Now / state.v118StartBalance) - 1) * 100 : 0;
    const bPct = state.initialBalance > 0 ? ((eq / state.initialBalance) - 1) * 100 : 0;
    const snap = {
      dayKey: dk,
      basketEq: eq,
      basketPct: Number(bPct.toFixed(2)),
      v118Bal: Number(v118Now.toFixed(2)),
      v118Pct: Number(v118Pct.toFixed(2)),
      comb5050Pct: Number((0.5 * v118Pct + 0.5 * bPct).toFixed(2)),
      longUnreal: Number(longUnreal.toFixed(2)),
      shortUnreal: Number(shortUnreal.toFixed(2))
    };
    const idx = state.dailySnapshots.findIndex(s => s.dayKey === dk);
    if (idx >= 0) state.dailySnapshots[idx] = snap;
    else state.dailySnapshots.unshift(snap);
    if (state.dailySnapshots.length > 180) state.dailySnapshots.length = 180;

    return { unreal, longUnreal, shortUnreal, longNotional, shortNotional, marginUsed };
  }

  // Real-time 8h Binance funding settlement & single-coin -15% emergency stop + live MTM
  async function updateMarkToMarket(priceMapOverride = null) {
    if (isUpdatingMtm || isRebalancing || state.positions.length === 0) return;
    isUpdatingMtm = true;
    try {
      let priceMap = priceMapOverride;
      if (!priceMap) {
        const allPrices = await fetchBinance('/fapi/v1/ticker/price');
        if (!Array.isArray(allPrices)) return;
        priceMap = {};
        for (const r of allPrices) {
          if (r && r.symbol && r.price) priceMap[r.symbol] = parseFloat(r.price);
        }
      }
      const now = Date.now();
      let dirty = false;

      // 1. Check 8h UTC funding settlement boundary (00:00, 08:00, 16:00 UTC)
      const curSlot = utcFundingSlotKey(now);
      if (state.lastFundingSlot && state.lastFundingSlot !== curSlot) {
        try {
          const premAll = await fetchBinance('/fapi/v1/premiumIndex');
          if (Array.isArray(premAll)) {
            const frMap = new Map();
            for (const pr of premAll) {
              if (pr && pr.symbol && pr.lastFundingRate !== undefined) {
                const v = parseFloat(pr.lastFundingRate);
                if (isFinite(v)) frMap.set(pr.symbol, v);
              }
            }
            let slotFundUsd = 0;
            for (const p of state.positions) {
              const fr = frMap.has(p.symbol) ? frMap.get(p.symbol) : (Number(p.fundingRate) || 0);
              p.fundingRate = fr;
              // LONG pays +fr, SHORT receives +fr
              const deltaUsd = (p.side === 'SHORT' ? 1 : -1) * (Number(p.notional) || 0) * fr;
              p.fundingUsd = Number(((Number(p.fundingUsd) || 0) + deltaUsd).toFixed(4));
              slotFundUsd += deltaUsd;
            }
            state.cashEquity = Number((state.cashEquity + slotFundUsd).toFixed(4));
            state.totalFundingUsd = Number((state.totalFundingUsd + slotFundUsd).toFixed(4));
            state.lastFundingSlot = curSlot;
            dirty = true;
            logNb(`💸 8s Funding işlendi (${curSlot} UTC): ${slotFundUsd >= 0 ? '+' : ''}$${slotFundUsd.toFixed(3)}`, 'INFO');
          }
        } catch (e) {}
      }

      // 2. Update prices & check single-coin -15% emergency squeeze stop
      for (let i = state.positions.length - 1; i >= 0; i--) {
        const p = state.positions[i];
        const cp = priceMap[p.symbol];
        if (!(cp > 0)) continue;
        p.currentPrice = cp;
        const ep = Number(p.entryPrice) || cp;
        const movePct = ep > 0 ? (p.side === 'LONG' ? ((cp - ep) / ep) * 100 : ((ep - cp) / ep) * 100) : 0;
        if (movePct <= -CFG.singleCoinSlPct) {
          const not = Number(p.notional) || 0;
          const gross = not * (movePct / 100);
          const fee = not * CFG.oneWayCost;
          const net = gross - fee;
          state.cashEquity = Number((state.cashEquity + net).toFixed(4));
          state.totalFeeUsd = Number((state.totalFeeUsd + fee).toFixed(4));
          if (p.side === 'LONG') state.totalLongRealizedUsd = Number((state.totalLongRealizedUsd + net).toFixed(4));
          else state.totalShortRealizedUsd = Number((state.totalShortRealizedUsd + net).toFixed(4));
          state.emergencyStops++;
          state.closedEvents.unshift({
            id: (state.closedEvents[0]?.id || 0) + 1,
            time: trDateTime(now),
            symbol: p.symbol,
            side: p.side,
            reason: `🛑 Acil Tek-Koin Stop (-%${CFG.singleCoinSlPct})`,
            entryPrice: ep,
            exitPrice: cp,
            notional: Number(not.toFixed(2)),
            pnlUsd: Number(net.toFixed(3)),
            pnlPct: Number(movePct.toFixed(2)),
            feeUsd: Number(fee.toFixed(3)),
            fundingUsd: Number((p.fundingUsd || 0).toFixed(3))
          });
          if (state.closedEvents.length > 200) state.closedEvents.length = 200;
          state.positions.splice(i, 1);
          dirty = true;
          logNb(`🛑 ACİL TEK-KOİN STOP: [${p.side}] ${p.symbol} %${movePct.toFixed(1)} ters hareket ➔ $${net.toFixed(2)} ile kapatıldı.`, 'RISK');
        }
      }

      recomputeEquityMetrics();
      if (dirty) persistLocal();
    } catch (e) {
    } finally {
      isUpdatingMtm = false;
    }
  }

  // Compute 14-day smooth Sharpe momentum (4h log-return mean / std * sqrt(n)) on 1H klines (360 bars)
  function scoreCoin1h(k1h) {
    const minBars = CFG.lookbackHours + 2;
    if (!Array.isArray(k1h) || k1h.length < minBars) return null;
    const lastIdx = k1h.length - 2; // last fully closed 1H bar
    const prevIdx = lastIdx - CFG.lookbackHours;
    if (prevIdx < 0) return null;
    const cNow = parseFloat(k1h[lastIdx][4]) || 0;
    const cOld = parseFloat(k1h[prevIdx][4]) || 0;
    if (cNow < CFG.minPrice || cOld <= 0) return null;
    const ret14d = ((cNow - cOld) / cOld) * 100;
    const prev7Idx = lastIdx - 168;
    const c7 = prev7Idx >= 0 ? (parseFloat(k1h[prev7Idx][4]) || 0) : 0;
    const ret7d = c7 > 0 ? ((cNow - c7) / c7) * 100 : ret14d;
    const step = CFG.scoreStepHours || 4;
    let sumR = 0, sumR2 = 0, nR = 0;
    for (let m = prevIdx + step; m <= lastIdx; m += step) {
      const p1 = parseFloat(k1h[m][4]) || 0;
      const p0 = parseFloat(k1h[m - step][4]) || 0;
      if (p1 > 0 && p0 > 0) {
        const r = Math.log(p1 / p0);
        sumR += r;
        sumR2 += r * r;
        nR++;
      }
    }
    const minChunks = Math.floor((CFG.lookbackHours / step) * 0.7);
    if (nR < minChunks) return null;
    const mu = sumR / nR;
    const variance = Math.max(1e-8, (sumR2 / nR) - (mu * mu));
    const score = (mu / Math.sqrt(variance)) * Math.sqrt(nR);

    let trSum = 0, cnt = 0;
    for (let m = lastIdx - 16; m <= lastIdx; m++) {
      const h = parseFloat(k1h[m][2]) || 0;
      const l = parseFloat(k1h[m][3]) || 0;
      const pc = parseFloat(k1h[m - 1][4]) || 0;
      if (pc > 0) {
        trSum += (Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)) / pc) * 100;
        cnt++;
      }
    }
    const atr1h = cnt > 0 ? trSum / cnt : 1.0;
    if (atr1h < 0.25 || atr1h > 12.0) return null;
    const liveClose = parseFloat(k1h[k1h.length - 1][4]) || cNow;
    return { score, ret14d, ret7d, atr1h, price: liveClose };
  }

  async function rebalanceNow(trigger = 'AUTO') {
    if (isRebalancing) return { ok: false, error: 'Rebalance zaten çalışıyor.' };
    isRebalancing = true;
    state.lastError = null;
    try {
      await refreshExchangeInfoFilter();
      const [tickers, premAll] = await Promise.all([
        fetchBinance('/fapi/v1/ticker/24hr'),
        fetchBinance('/fapi/v1/premiumIndex')
      ]);
      if (!Array.isArray(tickers) || tickers.length < 30) {
        throw new Error('Binance Futures ticker listesi alınamadı.');
      }

      const frMap = new Map();
      if (Array.isArray(premAll)) {
        for (const pr of premAll) {
          if (pr && pr.symbol && pr.lastFundingRate !== undefined) {
            const v = parseFloat(pr.lastFundingRate);
            if (isFinite(v)) frMap.set(pr.symbol, v);
          }
        }
      }

      const tickerPriceMap = {};
      const eligible = [];
      for (const t of tickers) {
        if (!t || !t.symbol) continue;
        const p = parseFloat(t.lastPrice) || 0;
        if (p > 0) tickerPriceMap[t.symbol] = p;
        if (!isTradableCryptoSymbol(t.symbol)) continue;
        const volM = (parseFloat(t.quoteVolume) || 0) / 1e6;
        if (p < CFG.minPrice || volM < CFG.minVol24M) continue;
        eligible.push({ symbol: t.symbol, volM, price: p, chg24h: parseFloat(t.priceChangePercent) || 0 });
      }
      eligible.sort((a, b) => b.volM - a.volM);
      const scanList = eligible.slice(0, CFG.maxCandidates);
      // Always include currently held symbols so we can score & settle them cleanly
      const scanSet = new Set(scanList.map(x => x.symbol));
      for (const p of state.positions) {
        if (!scanSet.has(p.symbol)) {
          scanSet.add(p.symbol);
          scanList.push({ symbol: p.symbol, volM: CFG.minVol24M, price: tickerPriceMap[p.symbol] || p.currentPrice || p.entryPrice, chg24h: 0 });
        }
      }

      if (state.rebalanceCount === 0 && getV118Balance) {
        const curV = Number(getV118Balance());
        if (isFinite(curV) && curV > 0) state.v118StartBalance = Number(curV.toFixed(2));
      }
      logNb(`🔍 ${trigger} Rebalance taraması başladı (${scanList.length} likit altcoin · 14g pürüzsüz Sharpe momentum)...`, 'INFO');

      const scored = [];
      const chunkSize = 8;
      for (let i = 0; i < scanList.length; i += chunkSize) {
        const chunk = scanList.slice(i, i + chunkSize);
        const part = await Promise.all(chunk.map(async item => {
          try {
            const k1h = await fetchBinance(`/fapi/v1/klines?symbol=${item.symbol}&interval=1h&limit=360`);
            const sc = scoreCoin1h(k1h);
            if (!sc) return null;
            const liveP = tickerPriceMap[item.symbol] || sc.price;
            return {
              symbol: item.symbol,
              volM: item.volM,
              price: liveP,
              score: sc.score,
              ret14d: sc.ret14d,
              ret7d: sc.ret7d,
              atr1h: sc.atr1h,
              fundingRate: frMap.has(item.symbol) ? frMap.get(item.symbol) : 0
            };
          } catch (e) { return null; }
        }));
        for (const x of part) if (x) scored.push(x);
        if (i + chunkSize < scanList.length) await new Promise(r => setTimeout(r, 220));
      }

      if (scored.length < CFG.kTop * 2 + 4) {
        throw new Error(`Yeterli puanlanan koin yok (${scored.length}).`);
      }

      scored.sort((a, b) => b.score - a.score);
      const rankLong = new Map(), rankShort = new Map();
      for (let j = 0; j < scored.length; j++) {
        rankLong.set(scored[j].symbol, j + 1);
        rankShort.set(scored[j].symbol, scored.length - j);
      }

      const oldPosMap = new Map();
      for (const p of state.positions) oldPosMap.set(p.symbol, p);

      const bufLimit = Math.round(CFG.kTop * CFG.bufferMult);
      const pickedLongs = [], pickedShorts = [];

      // Hysteresis: keep existing longs still inside Top bufLimit
      for (const x of scored) {
        if (pickedLongs.length >= CFG.kTop) break;
        const old = oldPosMap.get(x.symbol);
        if (old && old.side === 'LONG' && rankLong.get(x.symbol) <= bufLimit && x.fundingRate < CFG.fundingGuardAbs) {
          pickedLongs.push(x);
        }
      }
      for (const x of scored) {
        if (pickedLongs.length >= CFG.kTop) break;
        if (pickedLongs.some(y => y.symbol === x.symbol)) continue;
        if (x.fundingRate >= CFG.fundingGuardAbs) continue;
        pickedLongs.push(x);
      }
      // Hysteresis: keep existing shorts still inside Bottom bufLimit
      for (let j = scored.length - 1; j >= 0 && pickedShorts.length < CFG.kTop; j--) {
        const x = scored[j];
        const old = oldPosMap.get(x.symbol);
        if (old && old.side === 'SHORT' && rankShort.get(x.symbol) <= bufLimit && x.fundingRate > -CFG.fundingGuardAbs && !pickedLongs.some(y => y.symbol === x.symbol)) {
          pickedShorts.push(x);
        }
      }
      for (let j = scored.length - 1; j >= 0 && pickedShorts.length < CFG.kTop; j--) {
        const x = scored[j];
        if (pickedShorts.some(y => y.symbol === x.symbol) || pickedLongs.some(y => y.symbol === x.symbol)) continue;
        if (x.fundingRate <= -CFG.fundingGuardAbs) continue;
        pickedShorts.push(x);
      }

      if (pickedLongs.length < 3 || pickedShorts.length < 3) {
        throw new Error(`Dengeli sepet kurulamadı (L:${pickedLongs.length}, S:${pickedShorts.length}).`);
      }

      // 1. Settle PnL of existing positions at current live prices into cashEquity
      const now = Date.now();
      const equityBefore = state.equity;
      let realizedAll = 0;
      for (const p of state.positions) {
        const cp = tickerPriceMap[p.symbol] || p.currentPrice || p.entryPrice;
        p.currentPrice = cp;
        const ep = Number(p.entryPrice) || cp;
        const movePct = ep > 0 ? (p.side === 'LONG' ? ((cp - ep) / ep) * 100 : ((ep - cp) / ep) * 100) : 0;
        const pnl = (Number(p.notional) || 0) * (movePct / 100);
        realizedAll += pnl;
        if (p.side === 'LONG') state.totalLongRealizedUsd = Number((state.totalLongRealizedUsd + pnl).toFixed(4));
        else state.totalShortRealizedUsd = Number((state.totalShortRealizedUsd + pnl).toFixed(4));
      }
      state.cashEquity = Math.max(1.0, Number((state.cashEquity + realizedAll).toFixed(4)));

      // 2. Compute new inverse-volatility dollar-neutral targets (1.0x L + 1.0x S = 2.0x Gross)
      // Clamped ATR [0.80%..4.0%] prevents ultra-low-vol coins (e.g. TRX) from hijacking >25% of a leg (62d DD 10.8% -> 9.8%, WR 55% -> 63%)
      const legTotalNotional = state.cashEquity * (CFG.grossLev / 2);
      const effInvVol = (x) => 1 / Math.max(0.80, Math.min(4.0, x.atr1h));
      const sumInvL = pickedLongs.reduce((a, x) => a + effInvVol(x), 0);
      const sumInvS = pickedShorts.reduce((a, x) => a + effInvVol(x), 0);

      const newPositions = [];
      const nextSignedMap = new Map();
      const oldSignedMap = new Map();
      for (const p of state.positions) {
        oldSignedMap.set(p.symbol, (p.side === 'LONG' ? 1 : -1) * (Number(p.notional) || 0));
      }

      for (const x of pickedLongs) {
        const w = effInvVol(x) / sumInvL;
        const not = Number((legTotalNotional * w).toFixed(2));
        const prev = oldPosMap.get(x.symbol);
        nextSignedMap.set(x.symbol, not);
        newPositions.push({
          symbol: x.symbol,
          side: 'LONG',
          entryPrice: x.price,
          currentPrice: x.price,
          notional: not,
          margin: Number((not / CFG.posLeverage).toFixed(2)),
          weightPct: Number((w * 100).toFixed(1)),
          score: Number(x.score.toFixed(2)),
          ret14d: Number(x.ret14d.toFixed(2)),
          ret7d: Number(x.ret7d.toFixed(2)),
          atr1h: Number(x.atr1h.toFixed(2)),
          fundingRate: x.fundingRate,
          fundingUsd: 0,
          pnlUsd: 0,
          pnlPct: 0,
          rank: rankLong.get(x.symbol),
          kept: !!(prev && prev.side === 'LONG'),
          openedAt: (prev && prev.side === 'LONG') ? prev.openedAt : now
        });
      }
      for (const x of pickedShorts) {
        const w = effInvVol(x) / sumInvS;
        const not = Number((legTotalNotional * w).toFixed(2));
        const prev = oldPosMap.get(x.symbol);
        nextSignedMap.set(x.symbol, -not);
        newPositions.push({
          symbol: x.symbol,
          side: 'SHORT',
          entryPrice: x.price,
          currentPrice: x.price,
          notional: not,
          margin: Number((not / CFG.posLeverage).toFixed(2)),
          weightPct: Number((w * 100).toFixed(1)),
          score: Number(x.score.toFixed(2)),
          ret14d: Number(x.ret14d.toFixed(2)),
          ret7d: Number(x.ret7d.toFixed(2)),
          atr1h: Number(x.atr1h.toFixed(2)),
          fundingRate: x.fundingRate,
          fundingUsd: 0,
          pnlUsd: 0,
          pnlPct: 0,
          rank: rankShort.get(x.symbol),
          kept: !!(prev && prev.side === 'SHORT'),
          openedAt: (prev && prev.side === 'SHORT') ? prev.openedAt : now
        });
      }

      // 3. Turnover-aware fee + slippage charge (ONLY on actual delta notional!)
      const allSyms = new Set([...oldSignedMap.keys(), ...nextSignedMap.keys()]);
      let turnoverUsd = 0;
      for (const s of allSyms) {
        turnoverUsd += Math.abs((nextSignedMap.get(s) || 0) - (oldSignedMap.get(s) || 0));
      }
      const feeUsd = turnoverUsd * CFG.oneWayCost;
      state.cashEquity = Math.max(1.0, Number((state.cashEquity - feeUsd).toFixed(4)));
      state.totalFeeUsd = Number((state.totalFeeUsd + feeUsd).toFixed(4));

      // Log exited legs into closedEvents for CSV audit trail
      for (const p of state.positions) {
        const stillSame = newPositions.some(np => np.symbol === p.symbol && np.side === p.side);
        if (!stillSame) {
          const cp = tickerPriceMap[p.symbol] || p.currentPrice || p.entryPrice;
          const ep = Number(p.entryPrice) || cp;
          const movePct = ep > 0 ? (p.side === 'LONG' ? ((cp - ep) / ep) * 100 : ((ep - cp) / ep) * 100) : 0;
          const not = Number(p.notional) || 0;
          const legFee = not * CFG.oneWayCost;
          const legPnl = not * (movePct / 100) - legFee;
          state.closedEvents.unshift({
            id: (state.closedEvents[0]?.id || 0) + 1,
            time: trDateTime(now),
            symbol: p.symbol,
            side: p.side,
            reason: '🔄 24s Rebalance Çıkışı',
            entryPrice: ep,
            exitPrice: cp,
            notional: Number(not.toFixed(2)),
            pnlUsd: Number(legPnl.toFixed(3)),
            pnlPct: Number(movePct.toFixed(2)),
            feeUsd: Number(legFee.toFixed(3)),
            fundingUsd: Number((p.fundingUsd || 0).toFixed(3))
          });
        }
      }
      if (state.closedEvents.length > 200) state.closedEvents.length = 200;

      const hadPrev = state.positions.length > 0 && state.rebalanceCount > 0;
      const prevEqRef = Number(state.lastRebalanceEquity) || state.initialBalance;
      const periodPnl = state.cashEquity - prevEqRef;
      const periodPct = prevEqRef > 0 ? (periodPnl / prevEqRef) * 100 : 0;
      if (hadPrev) {
        if (periodPnl >= 0) state.rebalanceWins++;
        else state.rebalanceLosses++;
      }

      const keptCount = newPositions.filter(p => p.kept).length;
      const turnoverPct = state.cashEquity > 0 ? (turnoverUsd / (state.cashEquity * CFG.grossLev)) * 100 : 0;
      state.positions = newPositions;
      state.rebalanceCount++;
      state.lastRebalanceAt = now;
      state.nextRebalanceAt = now + (CFG.rebalanceHours * 3600 * 1000);
      state.lastRebalanceEquity = Number(state.cashEquity.toFixed(2));
      state.lastFundingSlot = utcFundingSlotKey(now);

      state.rebalanceHistory.unshift({
        id: state.rebalanceCount,
        time: trDateTime(now),
        dayKey: trDayKey(now),
        trigger,
        equityBefore: Number(equityBefore.toFixed(2)),
        equityAfter: Number(state.cashEquity.toFixed(2)),
        periodPnl: hadPrev ? Number(periodPnl.toFixed(2)) : 0,
        periodPct: hadPrev ? Number(periodPct.toFixed(2)) : 0,
        turnoverPct: Number(turnoverPct.toFixed(1)),
        feeUsd: Number(feeUsd.toFixed(3)),
        keptCount,
        longsCount: pickedLongs.length,
        shortsCount: pickedShorts.length,
        longSyms: pickedLongs.map(x => x.symbol.replace('USDT', '')).join(','),
        shortSyms: pickedShorts.map(x => x.symbol.replace('USDT', '')).join(',')
      });
      if (state.rebalanceHistory.length > 180) state.rebalanceHistory.length = 180;

      recomputeEquityMetrics();
      persistLocal();

      logNb(
        `✅ Rebalance #${state.rebalanceCount} (${trigger}) tamamlandı: ${pickedLongs.length}L + ${pickedShorts.length}S (${keptCount} korundu · Devir %${turnoverPct.toFixed(0)} · Komisyon -$${feeUsd.toFixed(2)}) | Kasa: $${state.equity.toFixed(2)}`,
        'TRADE'
      );
      return { ok: true, rebalanceCount: state.rebalanceCount, equity: state.equity, longs: pickedLongs.length, shorts: pickedShorts.length };
    } catch (err) {
      state.lastError = err && err.message ? err.message : String(err);
      logNb(`⚠️ Rebalance hatası: ${state.lastError}`, 'WARN');
      return { ok: false, error: state.lastError };
    } finally {
      isRebalancing = false;
    }
  }

  // Called every ~30s from server.js: triggers initial basket fill on boot OR 24h auto-rebalance
  async function tickScheduler() {
    if (!state.active || isRebalancing) return;
    const now = Date.now();
    if (now - lastAutoCheckMs < 25000) return;
    lastAutoCheckMs = now;
    if (state.positions.length === 0 && state.rebalanceCount === 0) {
      await rebalanceNow('INIT');
      return;
    }
    if (state.nextRebalanceAt > 0 && now >= state.nextRebalanceAt) {
      await rebalanceNow('AUTO_24H');
    }
  }

  function resetLab() {
    const v118Now = getV118Balance ? getV118Balance() : 100.0;
    state = makeFreshState(v118Now);
    logNb(`🔄 BTC-Nötr Sepet Laboratuvarı sıfırlandı ($100.00 yeni kasa · V11.8 referans: $${v118Now.toFixed(2)}).`, 'INFO');
    persistLocal();
    return getPublicStatus();
  }

  function toggleActive() {
    state.active = !state.active;
    logNb(state.active ? '▶️ BTC-Nötr Sepet otomatik rebalance AKTİF.' : '⏸️ BTC-Nötr Sepet otomatik rebalance DURAKLATILDI.', 'INFO');
    persistLocal();
    return getPublicStatus();
  }

  function getPublicStatus() {
    const m = recomputeEquityMetrics();
    const v118Now = getV118Balance ? Number(getV118Balance()) : state.v118StartBalance;
    const v118Pct = state.v118StartBalance > 0 ? ((v118Now / state.v118StartBalance) - 1) * 100 : 0;
    const basketPnl = state.equity - state.initialBalance;
    const basketPct = state.initialBalance > 0 ? (basketPnl / state.initialBalance) * 100 : 0;
    const comb5050Pct = 0.5 * v118Pct + 0.5 * basketPct;
    const comb4060Pct = 0.4 * v118Pct + 0.6 * basketPct;
    const curDD = state.peakEquity > 0 ? ((state.peakEquity - state.equity) / state.peakEquity) * 100 : 0;
    const totRebSettled = state.rebalanceWins + state.rebalanceLosses;
    const rebWr = totRebSettled > 0 ? (state.rebalanceWins / totRebSettled) * 100 : 0;
    const nextMin = state.nextRebalanceAt > Date.now() ? Math.ceil((state.nextRebalanceAt - Date.now()) / 60000) : 0;

    return {
      config: CFG,
      active: state.active,
      isRebalancing,
      startedAt: state.startedAt,
      startedStr: trDateTime(state.startedAt),
      lastRebalanceStr: state.lastRebalanceAt ? trDateTime(state.lastRebalanceAt) : '-',
      nextRebalanceMin: nextMin,
      lastError: state.lastError,
      stats: {
        initialBalance: Number(state.initialBalance.toFixed(2)),
        cashEquity: Number(state.cashEquity.toFixed(2)),
        equity: Number(state.equity.toFixed(2)),
        totalPnlUsd: Number(basketPnl.toFixed(2)),
        totalRoiPct: Number(basketPct.toFixed(2)),
        peakEquity: Number(state.peakEquity.toFixed(2)),
        currentDdPct: Number(curDD.toFixed(2)),
        maxDdPct: Number(state.maxDrawdownPct.toFixed(2)),
        unrealizedUsd: Number(m.unreal.toFixed(2)),
        longUnrealUsd: Number(m.longUnreal.toFixed(2)),
        shortUnrealUsd: Number(m.shortUnreal.toFixed(2)),
        longTotalUsd: Number((state.totalLongRealizedUsd + m.longUnreal).toFixed(2)),
        shortTotalUsd: Number((state.totalShortRealizedUsd + m.shortUnreal).toFixed(2)),
        longNotionalUsd: Number(m.longNotional.toFixed(2)),
        shortNotionalUsd: Number(m.shortNotional.toFixed(2)),
        netExposureUsd: Number((m.longNotional - m.shortNotional).toFixed(2)),
        marginUsedUsd: Number(m.marginUsed.toFixed(2)),
        totalFeeUsd: Number(state.totalFeeUsd.toFixed(2)),
        totalFundingUsd: Number(state.totalFundingUsd.toFixed(3)),
        rebalanceCount: state.rebalanceCount,
        rebalanceWins: state.rebalanceWins,
        rebalanceLosses: state.rebalanceLosses,
        rebalanceWrPct: Number(rebWr.toFixed(1)),
        emergencyStops: state.emergencyStops,
        longCount: state.positions.filter(p => p.side === 'LONG').length,
        shortCount: state.positions.filter(p => p.side === 'SHORT').length
      },
      combined: {
        v118StartBalance: Number(state.v118StartBalance.toFixed(2)),
        v118CurrentBalance: Number(v118Now.toFixed(2)),
        v118Pct: Number(v118Pct.toFixed(2)),
        basketPct: Number(basketPct.toFixed(2)),
        comb5050Pct: Number(comb5050Pct.toFixed(2)),
        comb4060Pct: Number(comb4060Pct.toFixed(2)),
        comb5050Eq: Number((100 * (1 + comb5050Pct / 100)).toFixed(2))
      },
      positions: state.positions,
      rebalanceHistory: state.rebalanceHistory.slice(0, 60),
      closedEvents: state.closedEvents.slice(0, 60),
      dailySnapshots: state.dailySnapshots.slice(0, 60),
      logs: state.logs.slice(0, 40)
    };
  }

  function buildCsvExport() {
    const lines = [];
    lines.push('\uFEFFTip;ID;Tarih;Koin/Detay;Yön/Tetik;Giriş/Önceki;Çıkış/Sonraki;Nominal ($);Net Kâr ($);Getiri (%);Komisyon ($);Funding ($);Açıklama');
    for (const r of state.rebalanceHistory) {
      lines.push([
        'REBALANCE',
        r.id,
        `"${r.time}"`,
        `"${r.longsCount}L+${r.shortsCount}S (Korunan:${r.keptCount})"`,
        r.trigger,
        r.equityBefore,
        r.equityAfter,
        `"%${r.turnoverPct} devir"`,
        r.periodPnl,
        `"%${r.periodPct}"`,
        r.feeUsd,
        '-',
        `"L:[${r.longSyms}] | S:[${r.shortSyms}]"`
      ].join(';'));
    }
    for (const ev of state.closedEvents) {
      lines.push([
        'KAPANIŞ',
        ev.id,
        `"${ev.time}"`,
        ev.symbol,
        ev.side,
        ev.entryPrice,
        ev.exitPrice,
        ev.notional,
        ev.pnlUsd,
        `"%${ev.pnlPct}"`,
        ev.feeUsd,
        ev.fundingUsd,
        `"${ev.reason}"`
      ].join(';'));
    }
    return lines.join('\n') + '\n';
  }

  return {
    CFG,
    init,
    exportState,
    importState,
    updateMarkToMarket,
    rebalanceNow,
    tickScheduler,
    resetLab,
    toggleActive,
    getPublicStatus,
    buildCsvExport,
    scoreCoin1h
  };
}

module.exports = { createBtcNeutralBasket };
