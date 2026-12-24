/**
 * ============================================================================
 * 📈 GÜNLÜK TREND LABORATUVARI (D_MOM30_L_BTC100) — yalnızca simülasyon
 * ============================================================================
 * Diğer iki motordan bağımsız $100 sanal kasa. Günde bir kez (00:00 UTC / 03:00 TR) karar verir.
 *
 * Kurallar (geçmiş testle birebir aynı, DONDURULMUŞ — sonuca bakıp değiştirme):
 *  - Evren : ayın 1'inde, son 30 gün ortalama hacmi en yüksek 20 kripto perp (≥ $20M/gün).
 *  - Filtre: BTC günlük kapanışı 100 günlük ortalamasının altındaysa tamamen nakit.
 *  - Sinyal: coin son 30 günde yükseldiyse LONG, değilse yok. SHORT yok, stop yok.
 *  - Boyut : %20 / yıllık oynaklık / √20 (coin başı en çok %25, toplam en çok 2x).
 *  - Ayar  : hedef ağırlık %25'ten fazla saparsa düzeltilir.
 *  - Masraf: tek yön %0.10 (komisyon + kayma) + Binance'in gerçekleşen funding kayıtları.
 *
 * Geçmiş test: Oca 2021–Haz 2024 yıllık +%57.8 (seçim dönemi) · Tem 2024–Kas 2026 yıllık +%8.5,
 * düşüş -%26.9, Sharpe 0.42 (sınav dönemi, %95 aralık -0.92..1.69). Kârlılığı KANITLANMIŞ DEĞİLDİR.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');

const DAY = 86400000;
const TR_TZ = 'Europe/Istanbul';

const CFG = Object.freeze({
  name: 'D_MOM30_L_BTC100',
  initialBalance: 100,
  universeSize: 20,
  minDailyVolUsd: 2e7,
  prefilterCount: 120,   // Evren hesabında günlük mumu çekilecek en hacimli coin sayısı
  momDays: 30,
  btcSmaDays: 100,
  volDays: 30,
  targetVol: 0.20,
  maxWeight: 0.25,
  maxGross: 2,
  rebalanceBand: 0.25,
  oneWayCost: 0.001,
  klineLimit: 135,       // 30 gün evren geçmişi + ay içi 31 gün + pay; BTC ortalaması için 100 gün
  maxAttempts: 6         // Eksik veriyle bu kadar denemeden sonra eksik coini olduğu gibi bırakıp devam et
});

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const round = (v, d) => Number(num(v).toFixed(d));
const dayStart = (ms) => Math.floor(ms / DAY) * DAY;
const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
const trDateTime = (ms) => new Date(ms).toLocaleString('tr-TR', { timeZone: TR_TZ });

function monthStart(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

/** Binance günlük mumları -> Map(gün açılış ms -> { c, q }) */
function toDaily(rows) {
  const m = new Map();
  for (const r of rows || []) {
    const c = num(r[4]);
    if (c > 0) m.set(dayStart(num(r[0])), { c, q: num(r[7]) });
  }
  return m;
}

/** Son 30 günlük log-getirilerin yıllıklandırılmış oynaklığı; veri yetersizse null */
function annualVol(daily, lastDay) {
  let s = 0, s2 = 0, n = 0;
  for (let i = 0; i < CFG.volDays; i++) {
    const a = daily.get(lastDay - i * DAY), b = daily.get(lastDay - (i + 1) * DAY);
    if (!a || !b) continue;
    const r = Math.log(a.c / b.c);
    s += r; s2 += r * r; n++;
  }
  if (n < CFG.volDays - 2) return null;
  return Math.sqrt(Math.max(1e-8, s2 / n - (s / n) ** 2) * 365);
}

function avgVolumeUsd(daily, lastDay) {
  let v = 0;
  for (let i = 0; i < CFG.volDays; i++) v += (daily.get(lastDay - i * DAY) || { q: 0 }).q;
  return v / CFG.volDays;
}

/** Ay başı evreni: ayın 1'inden önceki son kapanışa kadarki veriyle en hacimli 20 coin */
function pickUniverse(dailyBySym, monthStartMs) {
  const last = monthStartMs - DAY;
  return [...dailyBySym.entries()]
    .map(([sym, d]) => ({ sym, vol: avgVolumeUsd(d, last), ok: annualVol(d, last) !== null }))
    .filter((x) => x.ok && x.vol >= CFG.minDailyVolUsd)
    .sort((a, b) => b.vol - a.vol)
    .slice(0, CFG.universeSize)
    .map((x) => x.sym);
}

function btcFilter(btcDaily, lastDay) {
  let s = 0;
  for (let i = 0; i < CFG.btcSmaDays; i++) {
    const x = btcDaily.get(lastDay - i * DAY);
    if (!x) return null;
    s += x.c;
  }
  const sma = s / CFG.btcSmaDays, close = btcDaily.get(lastDay).c;
  return { close, sma, ok: close > sma };
}

/** Hedef ağırlıklar (kasanın oranı olarak). lastDay = kapanmış son gün. */
function computeTargets(dailyBySym, universe, lastDay, btcOk) {
  const out = [];
  if (!btcOk) return out;
  for (const sym of universe) {
    const d = dailyBySym.get(sym);
    if (!d) continue;
    const now = d.get(lastDay), old = d.get(lastDay - CFG.momDays * DAY), vol = annualVol(d, lastDay);
    if (!now || !old || vol === null) continue;
    const mom = now.c / old.c - 1;
    if (mom <= 0) continue;
    out.push({ sym, mom, vol, w: Math.min(CFG.maxWeight, CFG.targetVol / vol / Math.sqrt(CFG.universeSize)) });
  }
  const gross = out.reduce((a, x) => a + x.w, 0);
  if (gross > CFG.maxGross) for (const x of out) x.w *= CFG.maxGross / gross;
  return out;
}

function createDailyTrendLab(deps) {
  const { dataDir, fetchBinance, isExcludedSymbol, onStateChanged, addMainLog } = deps;
  const clock = deps.now || (() => Date.now());
  const pause = deps.pause || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const STATE_FILE = path.join(dataDir, 'daily_trend_state.json');

  let state = freshState();
  let busy = false;

  function freshState() {
    return {
      version: 'DT_V1',
      startedAt: clock(),
      cash: CFG.initialBalance,       // gerçekleşmiş kasa (açık kâr/zarar hariç)
      equity: CFG.initialBalance,
      peakEquity: CFG.initialBalance,
      maxDrawdownPct: 0,
      lastDecisionDay: null,          // kararın verildiği UTC günü
      attempts: 0,
      nextAttemptAt: 0,
      nextFundingCheckAt: 0,
      universeMonth: null,
      universe: [],
      btc: null,                      // { close, sma, ok }
      btcStartPrice: 0,
      btcPrice: 0,
      totalCostUsd: 0,
      totalFundingUsd: 0,             // + alınan, - ödenen
      closedCount: 0,
      wins: 0,
      lastError: null,
      fundingMissing: false,
      positions: [],
      closedTrades: [],
      decisions: [],
      snapshots: [],
      logs: []
    };
  }

  function log(msg, type = 'INFO') {
    state.logs.unshift({ time: trDateTime(clock()), type, msg });
    if (state.logs.length > 60) state.logs.length = 60;
    if (typeof addMainLog === 'function' && type !== 'INFO') addMainLog(`📈 [GÜNLÜK TREND]: ${msg}`, type);
  }

  function persist() {
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(state), 'utf8'); } catch (e) { state.lastError = `Kayıt yazılamadı: ${e.message}`; }
    if (typeof onStateChanged === 'function') { try { onStateChanged(); } catch (e) {} }
  }

  function isValidState(s) {
    return Boolean(s && typeof s === 'object' && s.version === 'DT_V1' && Array.isArray(s.positions) && Number.isFinite(s.cash));
  }

  function init() {
    try {
      if (!fs.existsSync(STATE_FILE)) return false;
      const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (!isValidState(s)) return false;
      state = { ...freshState(), ...s };
      return true;
    } catch (e) { return false; }
  }

  const exportState = () => ({ ...state, snapshots: state.snapshots.slice(0, 400), closedTrades: state.closedTrades.slice(0, 200), decisions: state.decisions.slice(0, 120), logs: state.logs.slice(0, 40) });

  function importState(incoming) {
    if (!isValidState(incoming)) return false;
    state = { ...freshState(), ...incoming };
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(state), 'utf8'); } catch (e) {}
    return true;
  }

  const unrealized = () => state.positions.reduce((a, p) => a + p.qty * (p.currentPrice - p.entryPrice), 0);

  function markEquity() {
    state.equity = state.cash + unrealized();
    if (state.equity > state.peakEquity) state.peakEquity = state.equity;
    const dd = (1 - state.equity / state.peakEquity) * 100;
    if (dd > state.maxDrawdownPct) state.maxDrawdownPct = dd;
  }

  async function fetchPrices() {
    const rows = await fetchBinance('/fapi/v1/ticker/price');
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const m = new Map();
    for (const r of rows) { const p = num(r && r.price); if (p > 0) m.set(r.symbol, p); }
    return m;
  }

  function applyPrices(prices) {
    for (const p of state.positions) if (prices.has(p.symbol)) p.currentPrice = prices.get(p.symbol);
    if (prices.has('BTCUSDT')) state.btcPrice = prices.get('BTCUSDT');
    markEquity();
  }

  /** Yalnızca kapanmış günlük mumlar (endTime = bugünün başlangıcı - 1ms) */
  async function fetchDaily(sym, today) {
    const rows = await fetchBinance(`/fapi/v1/klines?symbol=${sym}&interval=1d&limit=${CFG.klineLimit}&endTime=${today - 1}`);
    return Array.isArray(rows) ? toDaily(rows) : null;
  }

  async function fetchDailyMany(syms, today) {
    const got = new Map(), missing = [];
    for (let i = 0; i < syms.length; i += 5) {
      await Promise.all(syms.slice(i, i + 5).map(async (s) => {
        const d = await fetchDaily(s, today);
        if (d) got.set(s, d); else missing.push(s);
      }));
      if (i + 5 < syms.length) await pause(250); // Diğer motorların Binance limitini zorlamamak için
    }
    return { got, missing };
  }

  async function fetchTradable() {
    const info = await fetchBinance('/fapi/v1/exchangeInfo');
    if (!info || !Array.isArray(info.symbols) || info.symbols.length < 20) return null;
    return new Set(info.symbols
      .filter((s) => s && s.status === 'TRADING' && s.contractType === 'PERPETUAL' && s.underlyingType === 'COIN'
        && /^[A-Z0-9]{2,16}USDT$/.test(s.symbol) && !(isExcludedSymbol && isExcludedSymbol(s.symbol)))
      .map((s) => s.symbol));
  }

  /** Gerçekleşmiş funding ödemelerini işler. Sunucu kapalı kaldıysa kaçanları da yakalar. false = veri eksik. */
  async function settleFunding() {
    let complete = true, sum = 0;
    for (const p of state.positions) {
      for (let page = 0; page < 10; page++) {
        const rows = await fetchBinance(`/fapi/v1/fundingRate?symbol=${p.symbol}&startTime=${p.fundedThrough + 1}&limit=100`);
        if (!Array.isArray(rows)) { complete = false; break; }
        for (const r of rows) {
          const t = num(r.fundingTime);
          if (r.symbol !== p.symbol || t <= p.fundedThrough || t > clock()) continue;
          const usd = -p.qty * (num(r.markPrice) || p.currentPrice) * num(r.fundingRate); // LONG öder
          p.fundingUsd += usd; p.fundedThrough = t;
          state.cash += usd; state.totalFundingUsd += usd; sum += usd;
        }
        if (rows.length < 100) break;
      }
    }
    state.fundingMissing = !complete;
    if (sum !== 0) { markEquity(); log(`💸 Funding işlendi: ${sum >= 0 ? '+' : '-'}$${Math.abs(sum).toFixed(4)}`); }
    return { complete, changed: sum !== 0 };
  }

  function charge(p, notional) {
    const c = Math.abs(notional) * CFG.oneWayCost;
    state.cash -= c; state.totalCostUsd += c; p.costUsd += c;
    return c;
  }

  function setPosition(sym, targetNotional, price, meta, now) {
    let p = state.positions.find((x) => x.symbol === sym);
    if (!p) {
      p = { symbol: sym, qty: 0, entryPrice: price, currentPrice: price, openedAt: now, fundedThrough: now, costUsd: 0, fundingUsd: 0, realizedUsd: 0 };
      state.positions.push(p);
    }
    p.currentPrice = price;
    const dq = targetNotional / price - p.qty;
    const cost = charge(p, dq * price);
    if (dq > 0) p.entryPrice = (p.entryPrice * p.qty + price * dq) / (p.qty + dq);
    else { const g = -dq * (price - p.entryPrice); p.realizedUsd += g; state.cash += g; }
    p.qty += dq;
    Object.assign(p, meta);
    return cost;
  }

  function closePosition(p, price, reason, now) {
    const cost = charge(p, p.qty * price);
    const g = p.qty * (price - p.entryPrice);
    state.cash += g;
    const net = p.realizedUsd + g + p.fundingUsd - p.costUsd;
    state.positions = state.positions.filter((x) => x !== p);
    state.closedCount++;
    if (net > 0) state.wins++;
    state.closedTrades.unshift({
      id: state.closedCount, symbol: p.symbol, openedAt: p.openedAt, closedAt: now, reason,
      entryPrice: p.entryPrice, exitPrice: price, movePct: round((price / p.entryPrice - 1) * 100, 2),
      netUsd: round(net, 4), costUsd: round(p.costUsd, 4), fundingUsd: round(p.fundingUsd, 4)
    });
    if (state.closedTrades.length > 300) state.closedTrades.length = 300;
    return cost;
  }

  function fail(msg) {
    state.attempts++;
    state.nextAttemptAt = clock() + 5 * 60000;
    state.lastError = msg;
    log(`${msg} — 5 dk sonra tekrar denenecek (${state.attempts}. deneme)`, state.attempts === 1 ? 'WARN' : 'INFO');
    return { ok: false, error: msg };
  }

  /** Günün kararı. Önce tüm veri toplanır; eksikse hiçbir pozisyona dokunulmaz. */
  async function decide() {
    const now0 = clock(), today = dayStart(now0), lastDay = today - DAY, month = monthStart(today);
    const lenient = state.attempts >= CFG.maxAttempts;

    const tradable = await fetchTradable();
    if (!tradable || !tradable.has('BTCUSDT')) return fail('Kontrat listesi alınamadı');

    let universe = state.universe, daily = new Map(), missing = [];
    const newUniverse = state.universeMonth !== month || universe.length === 0;
    if (newUniverse) {
      const tick = await fetchBinance('/fapi/v1/ticker/24hr');
      if (!Array.isArray(tick)) return fail('Hacim listesi alınamadı');
      const cands = tick.filter((t) => t && tradable.has(t.symbol)).sort((a, b) => num(b.quoteVolume) - num(a.quoteVolume)).slice(0, CFG.prefilterCount).map((t) => t.symbol);
      // Yedek (spot/kısa) liste gelirse evren bir ay boyunca yanlış kalırdı: tam listeyi bekle
      if (cands.length < Math.min(CFG.prefilterCount, tradable.size * 0.8)) return fail('Hacim listesi eksik');
      const r = await fetchDailyMany(cands, today);
      if (r.missing.length && !lenient) return fail(`${r.missing.length} coinin günlük mumu alınamadı`);
      daily = r.got; missing = r.missing;
      universe = pickUniverse(daily, month);
      if (universe.length === 0) return fail('Evren oluşturulamadı');
    } else {
      const r = await fetchDailyMany(universe.filter((s) => tradable.has(s)), today);
      if (r.missing.length && !lenient) return fail(`${r.missing.length} coinin günlük mumu alınamadı`);
      daily = r.got; missing = r.missing;
    }
    const btcDaily = daily.get('BTCUSDT') || await fetchDaily('BTCUSDT', today);
    const btc = btcDaily && btcFilter(btcDaily, lastDay);
    if (!btc) return fail('BTC günlük mumları eksik'); // Filtre bilinmeden asla işlem yapılmaz

    // Dünün mumu olmayan coin: Binance henüz yayınlamamış olabilir
    const stale = universe.filter((s) => tradable.has(s) && daily.has(s) && !daily.get(s).has(lastDay));
    if (stale.length && !lenient) return fail(`${stale.length} coinde dünün mumu henüz yok`);

    const prices = await fetchPrices();
    if (!prices) return fail('Fiyat listesi alınamadı');
    const fund = await settleFunding();
    if (!fund.complete && !lenient) { persist(); return fail('Funding kayıtları eksik'); }

    // ---- Buradan sonrası eşzamanlı (await yok): karar ya tamamen uygulanır ya hiç ----
    const now = clock();
    applyPrices(prices);
    const unknown = new Set([...missing, ...stale]);
    const targets = new Map(computeTargets(daily, universe, lastDay, btc.ok).filter((t) => tradable.has(t.sym) && prices.has(t.sym)).map((t) => [t.sym, t]));
    const eq = state.equity;
    let cost = 0; const opened = [], closed = [], resized = [];

    for (const p of [...state.positions]) {
      if (targets.has(p.symbol)) continue;
      if (unknown.has(p.symbol) && btc.ok && tradable.has(p.symbol)) continue; // verisi yoksa olduğu gibi kalsın
      const reason = !tradable.has(p.symbol) ? 'İşleme kapandı' : !btc.ok ? 'BTC 100 gün ort. altında' : !universe.includes(p.symbol) ? 'Evrenden çıktı' : '30 günlük getiri eksiye döndü';
      cost += closePosition(p, p.currentPrice, reason, now); closed.push(p.symbol);
    }
    for (const t of targets.values()) {
      const p = state.positions.find((x) => x.symbol === t.sym), price = prices.get(t.sym);
      const cur = p ? (p.qty * price) / eq : 0;
      const meta = { momPct: round(t.mom * 100, 1), volPct: round(t.vol * 100, 0), targetPct: round(t.w * 100, 2) };
      if (p && Math.abs(t.w - cur) <= CFG.rebalanceBand * t.w) { Object.assign(p, meta); continue; }
      cost += setPosition(t.sym, t.w * eq, price, meta, now);
      (p ? resized : opened).push(t.sym);
    }
    markEquity();

    if (newUniverse) { state.universe = universe; state.universeMonth = month; }
    state.btc = btc;
    if (!state.btcStartPrice) state.btcStartPrice = prices.get('BTCUSDT');
    state.lastDecisionDay = today; state.attempts = 0; state.nextAttemptAt = 0; state.lastError = null;
    const delayMin = Math.round((now - today) / 60000);
    state.decisions.unshift({ day: dayKey(today), time: trDateTime(now), delayMin, btcOk: btc.ok, btcClose: btc.close, btcSma: round(btc.sma, 1), opened, closed, resized, held: state.positions.length, costUsd: round(cost, 4), equity: round(state.equity, 3), skipped: [...unknown] });
    if (state.decisions.length > 200) state.decisions.length = 200;
    state.snapshots.unshift({ day: dayKey(today), equity: round(state.equity, 3), btc: prices.get('BTCUSDT') });
    if (state.snapshots.length > 800) state.snapshots.length = 800;
    log(`Günlük karar: BTC ${btc.ok ? 'ortalamanın üstünde' : 'ortalamanın altında, nakit'} · ${opened.length} açıldı, ${closed.length} kapandı, ${resized.length} ayarlandı · kasa $${state.equity.toFixed(2)}`, 'TRADE');
    persist();
    return { ok: true };
  }

  /** server.js bunu 30 sn'de bir çağırır */
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const now = clock();
      // Binance'in dünkü mumu ve funding kaydını yayınlaması için gün dönümünden 60 sn sonra
      if (state.lastDecisionDay !== dayStart(now) && now - dayStart(now) >= 60000 && now >= state.nextAttemptAt) {
        await decide();
        return;
      }
      if (state.positions.length === 0 && !state.btcStartPrice) return;
      const prices = await fetchPrices();
      if (prices) applyPrices(prices);
      if (state.positions.length && now >= state.nextFundingCheckAt) {
        state.nextFundingCheckAt = now + 30 * 60000;
        const f = await settleFunding();
        if (f.changed) persist();
      }
    } catch (e) {
      fail(`Beklenmeyen hata: ${e && e.message ? e.message : e}`);
    } finally {
      busy = false;
    }
  }

  /** Salt okunur: durumu değiştirmez */
  function getPublicStatus() {
    const now = clock(), eq = state.equity;
    const pos = state.positions.map((p) => ({
      symbol: p.symbol, entryPrice: p.entryPrice, currentPrice: p.currentPrice, openedAt: trDateTime(p.openedAt),
      notional: round(p.qty * p.currentPrice, 2), weightPct: round((p.qty * p.currentPrice / eq) * 100, 1), targetPct: p.targetPct,
      momPct: p.momPct, volPct: p.volPct, movePct: round((p.currentPrice / p.entryPrice - 1) * 100, 2),
      netUsd: round(p.realizedUsd + p.qty * (p.currentPrice - p.entryPrice) + p.fundingUsd - p.costUsd, 3), fundingUsd: round(p.fundingUsd, 4)
    })).sort((a, b) => b.notional - a.notional);
    const gross = pos.reduce((a, p) => a + p.notional, 0);
    return {
      ok: true, config: CFG, startedStr: trDateTime(state.startedAt), daysRunning: Math.floor((now - state.startedAt) / DAY),
      lastDecision: state.decisions[0] || null, nextDecisionStr: trDateTime(state.lastDecisionDay === dayStart(now) ? dayStart(now) + DAY + 60000 : Math.max(now, state.nextAttemptAt)),
      lastError: state.lastError || (state.fundingMissing ? 'Funding kayıtları alınamıyor; kasa henüz funding düşülmemiş hâliyle görünüyor' : null), btc: state.btc, universe: state.universe,
      stats: {
        equity: round(eq, 2), pnlUsd: round(eq - CFG.initialBalance, 2), roiPct: round((eq / CFG.initialBalance - 1) * 100, 2),
        peakEquity: round(state.peakEquity, 2), currentDdPct: round((1 - eq / state.peakEquity) * 100, 2), maxDdPct: round(state.maxDrawdownPct, 2),
        btcHoldPct: state.btcStartPrice > 0 ? round((state.btcPrice / state.btcStartPrice - 1) * 100, 2) : 0,
        exposurePct: round((gross / eq) * 100, 1), totalCostUsd: round(state.totalCostUsd, 3), totalFundingUsd: round(state.totalFundingUsd, 3),
        openCount: pos.length, closedCount: state.closedCount, wins: state.wins
      },
      positions: pos, closedTrades: state.closedTrades.slice(0, 40).map((t) => ({ ...t, closedAt: trDateTime(t.closedAt) })),
      decisions: state.decisions.slice(0, 40), logs: state.logs.slice(0, 30)
    };
  }

  function buildCsvExport() {
    const L = ['\uFEFFTip;Tarih;Koin;Giriş;Çıkış;Hareket (%);Net ($);Masraf ($);Funding ($);Kasa ($);BTC;Açıklama'];
    for (const s of state.snapshots) L.push(['GÜN', s.day, '', '', '', '', '', '', '', s.equity, s.btc, ''].join(';'));
    for (const t of state.closedTrades) L.push(['İŞLEM', `"${trDateTime(t.closedAt)}"`, t.symbol, t.entryPrice, t.exitPrice, t.movePct, t.netUsd, t.costUsd, t.fundingUsd, '', '', `"${t.reason}"`].join(';'));
    for (const d of state.decisions) L.push(['KARAR', `"${d.time}"`, '', '', '', '', '', d.costUsd, '', d.equity, d.btcClose, `"BTC filtresi ${d.btcOk ? 'açık' : 'kapalı'} | açılan: ${d.opened.join(' ')} | kapanan: ${d.closed.join(' ')} | ayarlanan: ${d.resized.join(' ')}"`].join(';'));
    return L.join('\n') + '\n';
  }

  return { init, exportState, importState, tick, getPublicStatus, buildCsvExport };
}

module.exports = { createDailyTrendLab, CFG, toDaily, annualVol, pickUniverse, btcFilter, computeTargets };
