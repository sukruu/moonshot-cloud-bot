/**
 * ============================================================================
 * 🔥 KOMBİ 2x (stopsuz sepet + günlük trend) — yalnızca simülasyon
 * ============================================================================
 * Sepet + trend motoru. İki parça aynı kasayı kullanır. Varsayılan ayar eski Kombi sekmesinin 15+15 sepetidir
 * (sekme 24.12.2026'da kaldırıldı); canlıda main_engine.js bunu 8+8 ayarıyla çalıştırır.
 *
 *  TREND (00:00 UTC / 03:00 TR): daily_trend_lab.js ile aynı kurallar. BTC 100 günlük ortalamasının
 *    üstündeyse son 30 günde yükselen büyük coinler LONG, değilse nakit. En çok kasanın 1 katı.
 *  SEPET (16:00 UTC / 19:00 TR): 14 günlük 4s Sharpe momentumuna göre en güçlü 15 coin LONG, en zayıf
 *    15 coin SHORT; oynaklığa ters ağırlık (equalWeight: eşit pay). Toplam kasanın 1 katı. STOP YOK.
 *    takeProfit verilirse o kâra ulaşan sepet coini hemen satılır ve cooldownDays gün alınmaz (varsayılan: kapalı).
 *
 *  YÖN (00:00 UTC / 03:00 TR, varsayılan: kapalı): BTC ve ETH'de yükselirken long, düşerken short (btc_eth_direction.js).
 *  KALABALIK (crowdWeight, varsayılan: kapalı): sepet sıralamasına ikinci puan eklenir. Hesapların çoğu bir coinde long ise
 *    o coin geriye, kalabalık uzak duruyorsa öne geçer (Binance globalLongShortAccountRatio).
 *  sizes = her parçanın kasaya göre katı.
 *
 *  "2x" = toplam pozisyon hedefi en fazla kasanın 2 katı (borsadaki teminat ayarı değil). Trend %25 bandıyla
 *    ayarlandığı için fiyat oynadıkça 2.1–2.3x görülebilir.
 *  Masraf (tek yön): trend %0.10, sepet %0.07 + gerçekleşen funding kayıtları.
 *  En küçük emir: Binance'in kabul etmeyeceği kadar küçük açılış ve ekleme yapılmaz (çoğu coinde $5, ETH $20, BTC $50).
 *
 * Kurallar DONDURULMUŞTUR; sonuca bakıp değiştirme. Geçmiş test (2021 – Kas 2026, kapanan coinler dahil):
 * yıllık +%79, en büyük düşüş -%51, Sharpe 1.52 (%95 aralık 0.61..2.30), 72 ayın 32'si eksi.
 * Kurallar seçildikten sonra bakılan 1-23 Aralık 2026: -%6.7 (8 Ekim - 23 Aralık: -%2.5; Aralık funding'i 0 sayıldı).
 * Stopun kaldırılması eski veriye bakılarak seçildi: kârlılığı KANITLANMIŞ DEĞİLDİR.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const trend = require('./daily_trend_lab');
const direction = require('./btc_eth_direction');

const H4 = 4 * 3600000;
const DAY = 86400000;
const TR_TZ = 'Europe/Istanbul';

const CFG = Object.freeze({
  name: 'COMBO2X_NOSTOP',
  initialBalance: 100,
  leverage: 2,             // Parçaların toplamı en çok kasanın bu kadar katı
  sizes: Object.freeze({ TREND: 1, SEPET: 1, YON: 0 }), // her parçanın katı; 0 = kapalı
  crowdWeight: 0,          // sıralamada kalabalık puanının ağırlığı; 1 = fiyat puanı kadar
  crowdMaxAgeH: 12,        // bundan eski oran kullanılmaz
  equalWeight: false,      // true: sepetteki her coine eşit pay; false: oynaklığa ters ağırlık
  trendCost: 0.001,
  basketCost: 0.0007,
  basketHourUtc: 16,
  kTop: 15,
  bufferRank: 24,          // Eldeki coin ilk 24 içindeyse korunur
  lookbackBars: 84,        // 14 gün x 4s
  minScored: 34,
  maxCandidates: 110,
  candidatePool: 130,      // Mumu indirilen coin sayısı; fiyatı düşük coinler de bu sayıya girer
  minVolUsd: 1e7,
  minPrice: 0.02,
  fundingGuard: 0.0008,
  takeProfit: 0,           // 0.6 = %60 kârda sat; 0 = kapalı
  cooldownDays: 7,         // Kâr alınan coine bu kadar gün girilmez
  majors: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT'],
  liquidationBuffer: 0.05, // Kasa, toplam pozisyonun %5'ine inerse borsa pozisyonları kapatırdı
  maxAttempts: 6,
  maxMissing: 0.1,         // uzun kesintide bile verisi eksik coinlerin oranı bunu aşarsa liste kurulmaz
  stalePriceMs: 5 * 60000  // fiyat bundan uzun süre gelmezse uyarı çıkar
});

const SYMBOL = /^[\p{L}\p{N}_-]{2,30}$/u; // coin adı; bazıları Latin harfli değil
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const round = (v, d) => Number(num(v).toFixed(d));
const dayStart = (ms) => Math.floor(ms / DAY) * DAY;
const basketSlot = (ms) => dayStart(ms - CFG.basketHourUtc * 3600000) + CFG.basketHourUtc * 3600000;
const trDateTime = (ms) => new Date(ms).toLocaleString('tr-TR', { timeZone: TR_TZ });
const monthStart = (ms) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };

/** Binance 4s mumları -> Map(açılış ms -> { h, l, c, q }) */
function toBars(rows) {
  const m = new Map();
  for (const r of rows || []) if (num(r[4]) > 0) m.set(num(r[0]), { h: num(r[2]), l: num(r[3]), c: num(r[4]), q: num(r[7]) });
  return m;
}

/** Bir coinin 14 günlük puanı; end = kapanmış son mumun bitişi. Veri eksikse null. */
function scoreCoin(bars, end) {
  const n = CFG.lookbackBars;
  let s = 0, s2 = 0, tr = 0, vol = 0;
  for (let k = 1; k <= n; k++) {
    const x = bars.get(end - k * H4), prev = bars.get(end - (k + 1) * H4);
    if (!x || !prev) return null;
    const r = Math.log(x.c / prev.c);
    s += r; s2 += r * r;
    if (k <= 4) tr += Math.max(x.h - x.l, Math.abs(x.h - prev.c), Math.abs(x.l - prev.c)) / prev.c * 100;
    if (k <= 6) vol += x.q;
  }
  const mu = s / n;
  return { score: (mu / Math.sqrt(Math.max(1e-8, s2 / n - mu * mu))) * Math.sqrt(n), atr: tr / 8, vol, ret14: (Math.exp(s) - 1) * 100 };
}

/** Ortalamaya göre kaç standart sapma; ±3 ile sınırlı */
function zScores(values) {
  const m = values.reduce((a, b) => a + b, 0) / values.length, sd = Math.sqrt(values.reduce((a, b) => a + (b - m) ** 2, 0) / values.length) || 1;
  return values.map((v) => Math.max(-3, Math.min(3, (v - m) / sd)));
}

/** coin -> sıralama puanı: fiyat puanı, istenirse kalabalığın tersiyle birlikte */
function rankOf(pool, weight) {
  if (!(weight > 0)) return new Map(pool.map((x) => [x, x.score]));
  const known = pool.filter((x) => x.crowd > 0), price = zScores(pool.map((x) => x.score));
  const crowd = new Map(known.length >= 30 ? zScores(known.map((x) => -x.crowd)).map((z, i) => [known[i], z]) : []);
  return new Map(pool.map((x, i) => [x, price[i] + weight * (crowd.get(x) || 0)]));
}

/** Sıralamaya girebilecek coinler: fiyatı, hacmi ve oynaklığı uygun olanların en hacimlileri + eldekiler */
function eligible(coins, prev, end, cfg) {
  const scored = [];
  for (const x of coins) {
    if (!(x.price >= cfg.minPrice) || cfg.majors.includes(x.sym)) continue;
    const s = scoreCoin(x.bars, end);
    if (!s || s.atr < 0.25 || s.atr > 12 || (s.vol < cfg.minVolUsd && !prev.has(x.sym))) continue;
    scored.push({ sym: x.sym, funding: num(x.funding), crowd: num(x.crowd), ...s });
  }
  scored.sort((a, b) => b.vol - a.vol);
  return scored.filter((x, i) => i < cfg.maxCandidates || prev.has(x.sym));
}

/**
 * Sepet seçimi. coins: [{ sym, bars, price, funding }], prev: Map(sym -> +1/-1) eldeki sepet.
 * blocked: şu an alınmayacak coinler (sıralamada yerleri durur).
 * crowd (isteğe bağlı): long hesapların short hesaplara oranı; bilinmeyen coin nötr sayılır.
 * Dönen w, sepetin 1 kat büyüklüğü içindeki paydır (her taraf toplam 0.5). Yeterli coin yoksa null.
 */
function pickBasket(coins, prev, end, cfg = CFG, blocked = new Set()) {
  const pool = eligible(coins, prev, end, cfg);
  if (pool.length < cfg.minScored) return null;
  const rank = rankOf(pool, cfg.crowdWeight), ranked = pool.sort((a, b) => rank.get(b) - rank.get(a));

  const pick = (list, side, taken) => {
    const ok = (x) => !taken.has(x.sym) && !blocked.has(x.sym) && side * x.funding < cfg.fundingGuard;
    const out = list.filter((x, i) => i < cfg.bufferRank && prev.get(x.sym) === side && ok(x)).slice(0, cfg.kTop);
    for (const x of list) {
      if (out.length >= cfg.kTop) break;
      if (ok(x) && !out.includes(x)) out.push(x);
    }
    return out;
  };
  const longs = pick(ranked, 1, new Set());
  const shorts = pick([...ranked].reverse(), -1, new Set(longs.map((x) => x.sym)));
  const weigh = (list, side) => {
    const inv = (x) => (cfg.equalWeight ? 1 : 1 / Math.max(0.8, Math.min(4, x.atr))), total = list.reduce((a, x) => a + inv(x), 0);
    return list.map((x) => ({ sym: x.sym, side, score: x.score, ret14: x.ret14, w: 0.5 * inv(x) / total }));
  };
  return [...weigh(longs, 1), ...weigh(shorts, -1)];
}

function createLeveragedComboLab(deps) {
  const { dataDir, fetchBinance, isExcludedSymbol, onStateChanged, onTradeClosed, onDecision, onLiquidated, onTakeProfit, addMainLog } = deps;
  const cfg = Object.freeze({ ...CFG, ...deps.config }); // initialBalance 0 ise motor start(kasa) çağrılana kadar bekler
  const title = deps.title || '🔥 [KOMBİ 2x]';
  const clock = deps.now || (() => Date.now());
  const pause = deps.pause || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const STATE_FILE = path.join(dataDir, deps.stateFile || 'leveraged_combo_state.json');
  const NAMES = { TREND: 'Trend', SEPET: 'Sepet', YON: 'Yön' };

  let state = freshState(cfg.initialBalance);
  let busy = false;
  const pricedAt = new Map(); // coin -> fiyatının son geldiği an
  let watchSince = clock(); // kaydın yüklendiği an: daha eskisi için uyarı verilmez
  let epoch = 0; // durum her değiştirildiğinde (sıfırlama, yedek yükleme) artar; süren karar eskisini yenisine yazamaz

  function freshState(startBalance) {
    const sleeve = () => ({ key: null, attemptKey: null, attempts: 0, nextAttemptAt: 0, error: null, tooSmall: [], cash: 0 });
    return {
      version: 'LC_V1',
      startedAt: clock(),
      startBalance,
      cash: startBalance,             // gerçekleşmiş kasa = başlangıç + iki parçanın cash toplamı
      equity: startBalance,
      peakEquity: startBalance,
      maxDrawdownPct: 0,
      liquidatedAt: null,
      sleeves: { TREND: sleeve(), SEPET: sleeve(), YON: sleeve() },
      universeMonth: null,
      universe: [],
      btc: null,
      btcStartPrice: 0,
      btcPrice: 0,
      totalCostUsd: 0,
      totalFundingUsd: 0,             // + alınan, - ödenen
      closedCount: 0,
      wins: 0,
      fundingMissing: false,
      nextFundingCheckAt: 0,
      positions: [],                  // qty işaretli: + LONG, - SHORT
      cooldown: {},                   // kâr alınan coin -> yeniden alınabileceği an (ms)
      closedTrades: [],
      decisions: [],
      snapshots: [],
      logs: []
    };
  }

  function log(msg, type = 'INFO') {
    state.logs.unshift({ time: trDateTime(clock()), type, msg });
    if (state.logs.length > 40) state.logs.length = 40;
    if (typeof addMainLog === 'function' && type !== 'INFO') addMainLog(`${title}: ${msg}`, type);
  }

  function persist() {
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(state), 'utf8'); } catch (e) { log(`Kayıt yazılamadı: ${e.message}`, 'WARN'); }
    if (typeof onStateChanged === 'function') { try { onStateChanged(); } catch (e) {} }
  }

  const isValidPosition = (p) => Boolean(p && NAMES[p.sleeve] && SYMBOL.test(p.symbol) && p.entryPrice > 0 && p.currentPrice > 0 && (p.firstPrice === undefined || p.firstPrice > 0)
    && ['qty', 'entryPrice', 'currentPrice', 'openedAt', 'fundedThrough', 'costUsd', 'fundingUsd', 'realizedUsd'].every((k) => Number.isFinite(p[k])));

  const isValidCooldown = (c) => c === undefined || Boolean(c && typeof c === 'object' && !Array.isArray(c) && Object.values(c).every(Number.isFinite));

  function isValidState(s) {
    return Boolean(s && typeof s === 'object' && s.version === 'LC_V1' && Array.isArray(s.positions) && s.positions.every(isValidPosition) && Number.isFinite(s.cash) && isValidCooldown(s.cooldown) && s.sleeves && s.sleeves.TREND && s.sleeves.SEPET);
  }

  /** Kayıtta olmayan alanlar (sonradan eklenen bölümler dahil) boş hâliyle tamamlanır */
  function restore(s) {
    const fresh = freshState(cfg.initialBalance);
    watchSince = clock();
    return { ...fresh, ...s, sleeves: { ...fresh.sleeves, ...s.sleeves } };
  }

  function init() {
    if (!fs.existsSync(STATE_FILE)) return false;
    try {
      const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (!isValidState(s)) throw new Error('alanları eksik ya da bozuk');
      state = restore(s);
      return true;
    } catch (e) {
      log(`${path.basename(STATE_FILE)} okunamadı, .bozuk adıyla saklandı: ${e.message}`, 'WARN');
      try { fs.renameSync(STATE_FILE, STATE_FILE + '.bozuk'); } catch (x) {}
      return false;
    }
  }

  /** Motoru verilen kasayla baştan başlatır; açık pozisyon ve kayıtları siler */
  function start(balance) {
    epoch++;
    state = freshState(num(balance));
    watchSince = clock();
    persist();
  }

  const exportState = () => ({ ...state, snapshots: state.snapshots.slice(0, 400), closedTrades: state.closedTrades.slice(0, 400), decisions: state.decisions.slice(0, 120), logs: state.logs.slice(0, 20) });

  function importState(incoming) {
    if (!isValidState(incoming)) return false;
    epoch++;
    state = restore(incoming);
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(state), 'utf8'); } catch (e) {}
    return true;
  }

  // ---- Muhasebe ----
  const grossOf = (ps) => ps.reduce((a, p) => a + Math.abs(p.qty) * p.currentPrice, 0);
  const openPnl = (ps) => ps.reduce((a, p) => a + p.qty * (p.currentPrice - p.entryPrice), 0);

  function book(p, usd) {
    state.cash += usd;
    state.sleeves[p.sleeve].cash += usd;
  }

  function charge(p, notional) {
    const c = Math.abs(notional) * (p.sleeve === 'SEPET' ? cfg.basketCost : cfg.trendCost);
    book(p, -c); state.totalCostUsd += c; p.costUsd += c;
    return c;
  }

  /** Açık pozisyonun şu ana kadarki neti (kısmi kapanış, funding ve masraf dahil) */
  const netOf = (p) => p.realizedUsd + p.qty * (p.currentPrice - p.entryPrice) + p.fundingUsd - p.costUsd;
  /** Yalnızca kapanan işlemlerle oluşan kasa */
  const settled = () => state.cash - state.positions.reduce((a, p) => a + p.realizedUsd + p.fundingUsd - p.costUsd, 0);

  function markEquity() {
    state.equity = state.cash + openPnl(state.positions);
    if (state.equity > state.peakEquity) state.peakEquity = state.equity;
    state.maxDrawdownPct = Math.max(state.maxDrawdownPct, (1 - state.equity / state.peakEquity) * 100);
  }

  function closePosition(p, reason, now) {
    const cost = charge(p, p.qty * p.currentPrice);
    const net = netOf(p);
    book(p, p.qty * (p.currentPrice - p.entryPrice));
    state.positions = state.positions.filter((x) => x !== p);
    state.closedCount++;
    if (net > 0) state.wins++;
    state.closedTrades.unshift({
      id: state.closedCount, sleeve: p.sleeve, symbol: p.symbol, side: p.qty > 0 ? 'LONG' : 'SHORT', openedAt: p.openedAt, closedAt: now, reason,
      entryPrice: p.entryPrice, exitPrice: p.currentPrice, movePct: round((p.currentPrice / p.entryPrice - 1) * 100, 2),
      netUsd: round(net, 4), costUsd: round(p.costUsd, 4), fundingUsd: round(p.fundingUsd, 4)
    });
    if (state.closedTrades.length > 1000) state.closedTrades.length = 1000;
    const done = { ...p, net, reason, closedAt: now, settledAfter: settled() };
    if (typeof onTradeClosed === 'function') onTradeClosed(done);
    return { cost, done };
  }

  /** targetNotional işaretlidir. Yön değişimi çağırandan önce closePosition ile yapılır. */
  function setPosition(sleeve, sym, targetNotional, price, meta, now) {
    let p = state.positions.find((x) => x.sleeve === sleeve && x.symbol === sym);
    if (!p) {
      p = { sleeve, symbol: sym, qty: 0, firstPrice: price, entryPrice: price, currentPrice: price, openedAt: now, fundedThrough: now, costUsd: 0, fundingUsd: 0, realizedUsd: 0, mfe: 0, mae: 0 };
      state.positions.push(p);
    }
    p.firstPrice = p.firstPrice || p.entryPrice; // bu alan eklenmeden açılmış pozisyonlar
    const peak = () => { p.peakNotional = Math.max(p.peakNotional || 0, Math.abs(p.qty) * p.entryPrice); }; // ROI için: pozisyonun en büyük hâli
    peak();
    p.currentPrice = price;
    pricedAt.set(sym, now);
    const dq = targetNotional / price - p.qty;
    const cost = charge(p, dq * price);
    if (dq * Math.sign(targetNotional) > 0) p.entryPrice = (p.entryPrice * p.qty + price * dq) / (p.qty + dq);
    else { const g = -dq * (price - p.entryPrice); p.realizedUsd += g; book(p, g); }
    p.qty += dq;
    peak();
    Object.assign(p, meta);
    return cost;
  }

  function applyPrices(prices) {
    for (const p of state.positions) {
      if (!prices.has(p.symbol)) continue;
      p.currentPrice = prices.get(p.symbol);
      pricedAt.set(p.symbol, clock());
      const move = Math.sign(p.qty) * (p.currentPrice / p.entryPrice - 1) * 100;
      p.mfe = Math.max(p.mfe || 0, move); p.mae = Math.max(p.mae || 0, -move);
    }
    if (prices.has('BTCUSDT')) state.btcPrice = prices.get('BTCUSDT');
    markEquity();
    if (!state.positions.length || state.equity > cfg.liquidationBuffer * grossOf(state.positions)) return takeProfits();
    const now = clock(), closed = state.positions.length;
    for (const p of [...state.positions]) closePosition(p, 'Likidasyon', now);
    state.cash = Math.max(0, state.cash);
    state.liquidatedAt = now;
    markEquity();
    log(`Kasa pozisyonları taşıyamadı, hepsi kapatıldı. Kalan: $${state.equity.toFixed(2)}`, 'RISK');
    persist();
    if (typeof onLiquidated === 'function') onLiquidated({ equity: state.equity, closed });
  }

  /** Satış hedefi: ilk alış fiyatına göre (entryPrice günlük eklemelerle değişen ortalamadır). Hedefi olmayan için null. */
  const targetOf = (p) => (cfg.takeProfit > 0 && p.sleeve === 'SEPET' ? (p.firstPrice || p.entryPrice) * (1 + Math.sign(p.qty) * cfg.takeProfit) : null);

  const atTarget = (p, price) => targetOf(p) !== null && Math.sign(p.qty) * (price - targetOf(p)) >= 0;

  /** Hedef kâra ulaşan sepet coinlerini satar; yerleri bir sonraki sepet kararında dolar */
  function takeProfits() {
    const now = clock(), hit = state.positions.filter((p) => atTarget(p, p.currentPrice));
    if (!hit.length) return;
    for (const [s, until] of Object.entries(state.cooldown)) if (until <= now) delete state.cooldown[s];
    const done = hit.map((p) => {
      state.cooldown[p.symbol] = now + cfg.cooldownDays * DAY;
      return closePosition(p, `Kâr al +%${round(cfg.takeProfit * 100, 0)}`, now).done;
    });
    markEquity();
    log(`Kâr alındı: ${done.map((p) => `${p.symbol} +$${p.net.toFixed(2)}`).join(', ')} · ${cfg.cooldownDays} gün alınmayacak · kasa $${state.equity.toFixed(2)}`, 'TRADE');
    persist();
    if (typeof onTakeProfit === 'function') done.forEach(onTakeProfit);
  }

  /** Fiyatı uzun süredir gelmeyen açık pozisyonlar: [{ symbol, since }] */
  const stalePrices = (now) => [...new Set(state.positions.map((p) => p.symbol))].map((symbol) => ({ symbol, since: Math.max(watchSince, pricedAt.get(symbol) || 0) })).filter((x) => now - x.since > cfg.stalePriceMs);

  // ---- Veri ----
  async function fetchMany(syms, load) {
    const got = new Map(), missing = [];
    for (let i = 0; i < syms.length; i += 5) {
      await Promise.all(syms.slice(i, i + 5).map(async (s) => {
        const d = await load(s);
        if (d) got.set(s, d); else missing.push(s);
      }));
      if (i + 5 < syms.length) await pause(250); // Diğer motorların Binance limitini zorlamamak için
    }
    return { got, missing };
  }

  const daily = (today) => async (sym) => {
    const rows = await fetchBinance(`/fapi/v1/klines?symbol=${sym}&interval=1d&limit=${trend.CFG.klineLimit}&endTime=${today - 1}`);
    return Array.isArray(rows) ? trend.toDaily(rows) : null;
  };
  const bars4h = (end) => async (sym) => {
    const rows = await fetchBinance(`/fapi/v1/klines?symbol=${sym}&interval=4h&limit=${cfg.lookbackBars + 6}&endTime=${end - 1}`);
    return Array.isArray(rows) ? toBars(rows) : null;
  };

  /** İşlem gören coinler -> en küçük emir tutarı ($). Azaltan emirlerde Binance bu sınırı uygulamaz. */
  async function fetchTradable() {
    const info = await fetchBinance('/fapi/v1/exchangeInfo');
    if (!info || !Array.isArray(info.symbols) || info.symbols.length < 20) return null;
    const minOrder = (s) => num(((s.filters || []).find((f) => f.filterType === 'MIN_NOTIONAL') || {}).notional);
    const map = new Map(info.symbols
      .filter((s) => s && s.status === 'TRADING' && s.contractType === 'PERPETUAL' && s.underlyingType === 'COIN'
        && /^[A-Z0-9]{2,16}USDT$/.test(s.symbol) && !(isExcludedSymbol && isExcludedSymbol(s.symbol)))
      .map((s) => [s.symbol, minOrder(s)]));
    return map.has('BTCUSDT') ? map : null;
  }

  /** İşlem gören coinler, hacme göre sıralı. Yedek/kısa liste gelirse null (yanlış seçim yapmaktansa bekle). */
  async function fetchVolumes(tradable) {
    const rows = await fetchBinance('/fapi/v1/ticker/24hr');
    if (!Array.isArray(rows)) return null;
    const list = rows.filter((t) => t && tradable.has(t.symbol)).map((t) => ({ sym: t.symbol, vol: num(t.quoteVolume) })).sort((a, b) => b.vol - a.vol);
    return list.length >= tradable.size * 0.8 ? list : null;
  }

  async function fetchPrices() {
    const rows = await fetchBinance('/fapi/v1/ticker/price');
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const m = new Map();
    for (const r of rows) { const p = num(r && r.price); if (p > 0) m.set(r.symbol, p); }
    return m;
  }

  /** Gerçekleşmiş funding ödemelerini işler; kaçanları da yakalar. LONG öder, SHORT alır (oran artıysa). */
  async function settleFunding() {
    const mineEpoch = epoch;
    const { missing } = await fetchMany([...new Set(state.positions.map((p) => p.symbol))], async (sym) => {
      const mine = state.positions.filter((p) => p.symbol === sym);
      for (let page = 0; page < 10; page++) {
        const start = Math.min(...mine.map((p) => p.fundedThrough)) + 1;
        const rows = await fetchBinance(`/fapi/v1/fundingRate?symbol=${sym}&startTime=${start}&limit=100`);
        if (epoch !== mineEpoch) return true; // kasa bu arada değişti: eski pozisyonların ödemesi yenisine yazılmaz
        if (!Array.isArray(rows)) return null;
        for (const r of rows) {
          const t = num(r.fundingTime);
          if (r.symbol !== sym || t > clock()) continue;
          for (const p of mine) {
            if (t <= p.fundedThrough) continue;
            const usd = -p.qty * (num(r.markPrice) || p.currentPrice) * num(r.fundingRate);
            p.fundingUsd += usd; p.fundedThrough = t; state.totalFundingUsd += usd;
            book(p, usd);
          }
        }
        if (rows.length < 100) break;
      }
      return true;
    });
    if (epoch !== mineEpoch) return false;
    state.fundingMissing = missing.length > 0;
    markEquity();
    return !state.fundingMissing;
  }

  // ---- Kararlar ----
  /** İki parçanın ortak yolu: veri tamamsa hedefleri uygular, eksikse hiçbir pozisyona dokunmaz. */
  async function decide(sleeve, key, plan) {
    const sl = state.sleeves[sleeve], mineEpoch = epoch;
    if (sl.attemptKey !== key) { sl.attemptKey = key; sl.attempts = 0; } // önceki günün denemeleri bugünkü kararı gevşetmez
    const replaced = () => epoch !== mineEpoch; // karar sürerken kasa sıfırlandı ya da yedek yüklendi: kararı bırak
    const fail = (msg) => {
      if (replaced()) return;
      sl.attempts++; sl.nextAttemptAt = clock() + 5 * 60000; sl.error = msg;
      log(`${NAMES[sleeve]}: ${msg} — 5 dk sonra tekrar denenecek (${sl.attempts}. deneme)`, sl.attempts === 1 ? 'WARN' : 'INFO');
    };
    try {
      const lenient = sl.attempts >= cfg.maxAttempts;
      const tradable = await fetchTradable();
      if (!tradable) return fail('Kontrat listesi alınamadı');
      const p = await plan(tradable, lenient);
      if (p.error) return fail(p.error);
      const prices = await fetchPrices();
      if (!prices) return fail('Fiyat listesi alınamadı');
      const funded = await settleFunding();
      if (replaced()) return;
      if (!funded && !lenient) { persist(); return fail('Funding kayıtları eksik'); }

      // ---- Buradan sonrası eşzamanlı (await yok): karar ya tamamen uygulanır ya hiç ----
      const now = clock();
      applyPrices(prices);
      if (state.liquidatedAt) return;
      const targets = p.targets(prices);
      if (!targets) return fail('Yeterli puanlanan coin yok');
      apply(sleeve, key, targets, p, tradable, prices, now);
    } catch (e) {
      fail(`Beklenmeyen hata: ${e && e.message ? e.message : e}`);
    }
  }

  function apply(sleeve, key, targets, p, tradable, prices, now) {
    const eq = state.equity, opened = [], closed = [], resized = [], tooSmall = [];
    let cost = 0;
    const want = new Map(targets.filter((t) => tradable.has(t.sym) && prices.has(t.sym)).map((t) => [t.sym, t]));
    for (const x of state.positions.filter((y) => y.sleeve === sleeve)) {
      const t = want.get(x.symbol);
      if (t && t.side === Math.sign(x.qty)) continue;
      if (tradable.has(x.symbol) && !prices.has(x.symbol)) continue; // fiyatı gelmeyen coin eski fiyattan kapatılmaz
      if (!t && p.keep && p.keep.has(x.symbol) && tradable.has(x.symbol)) continue; // verisi gelmeyen trend coini olduğu gibi kalsın
      cost += closePosition(x, !tradable.has(x.symbol) ? 'İşleme kapandı' : t ? 'Yön değişti' : p.why(x.symbol), now).cost;
      closed.push(x.symbol);
    }
    for (const t of want.values()) {
      const x = state.positions.find((y) => y.sleeve === sleeve && y.symbol === t.sym), price = prices.get(t.sym);
      const w = t.w * cfg.sizes[sleeve], cur = x ? Math.abs(x.qty * price) / eq : 0;
      const meta = { targetPct: round(w * 100, 2), signalPct: round(t.signalPct, 1) };
      if (x && Math.abs(w - cur) <= p.band * w) { Object.assign(x, meta); continue; }
      const add = (w - cur) * eq, min = tradable.get(t.sym);
      if (add > 0 && add < min) { // Binance bu kadar küçük alımı kabul etmez
        if (x) Object.assign(x, meta);
        else tooSmall.push({ symbol: t.sym, usd: round(add, 2), min });
        continue;
      }
      cost += setPosition(sleeve, t.sym, t.side * w * eq, price, meta, now);
      (x ? resized : opened).push(t.sym);
    }
    markEquity();
    if (p.commit) p.commit();
    if (!state.btcStartPrice) state.btcStartPrice = prices.get('BTCUSDT') || 0;
    Object.assign(state.sleeves[sleeve], { key, attempts: 0, nextAttemptAt: 0, error: null, tooSmall });
    const gross = round(grossOf(state.positions) / state.equity, 2);
    state.decisions.unshift({ sleeve, time: trDateTime(now), delayMin: Math.round((now - key) / 60000), opened, closed, resized: resized.length, costUsd: round(cost, 4), equity: round(state.equity, 3), gross });
    if (state.decisions.length > 400) state.decisions.length = 400;
    if (typeof onDecision === 'function') onDecision(state.decisions[0]);
    if (sleeve === 'TREND') {
      state.snapshots.unshift({ day: new Date(key).toISOString().slice(0, 10), equity: round(state.equity, 3), btc: prices.get('BTCUSDT') });
      if (state.snapshots.length > 800) state.snapshots.length = 800;
    }
    log(`${NAMES[sleeve]} kararı: ${opened.length} açıldı, ${closed.length} kapandı, ${resized.length} ayarlandı${tooSmall.length ? `, ${tooSmall.map((x) => x.symbol).join(', ')} en küçük emrin altında kaldığı için açılmadı` : ''} · büyüklük ${gross}x · kasa $${state.equity.toFixed(2)}`, 'TRADE');
    persist();
  }

  const planTrend = (today) => async (tradable, lenient) => {
    const last = today - DAY, month = monthStart(today), load = daily(today);
    let universe = state.universe, r;
    const fresh = state.universeMonth !== month || universe.length === 0;
    if (fresh) {
      const vols = await fetchVolumes(tradable);
      if (!vols) return { error: 'Hacim listesi eksik' };
      r = await fetchMany(vols.slice(0, trend.CFG.prefilterCount).map((x) => x.sym), load);
    } else r = await fetchMany(universe.filter((s) => tradable.has(s)), load);
    if (r.missing.length && !lenient) return { error: `${r.missing.length} coinin günlük mumu alınamadı` };
    // Liste bütün ay kullanılır: uzun kesintide bile yarım veriyle kurulmaz
    const absent = r.missing.length + [...r.got.values()].filter((d) => !d.has(last)).length;
    if (fresh && absent > (r.got.size + r.missing.length) * cfg.maxMissing) return { error: `Ay listesi için ${absent} coinin günlük mumu eksik` };
    if (fresh) universe = trend.pickUniverse(r.got, month);
    if (!universe.length) return { error: 'Evren oluşturulamadı' };
    const btcDaily = r.got.get('BTCUSDT') || await load('BTCUSDT');
    const btc = btcDaily && trend.btcFilter(btcDaily, last);
    if (!btc) return { error: 'BTC günlük mumları eksik' }; // Filtre bilinmeden asla işlem yapılmaz
    const stale = universe.filter((s) => r.got.has(s) && !r.got.get(s).has(last));
    if (stale.length && !lenient) return { error: `${stale.length} coinde dünün mumu henüz yok` };
    return {
      band: trend.CFG.rebalanceBand,
      keep: btc.ok ? new Set([...r.missing, ...stale]) : null,
      why: (s) => (!btc.ok ? 'BTC 100 gün ort. altında' : !universe.includes(s) ? 'Evrenden çıktı' : '30 günlük getiri eksiye döndü'),
      targets: () => {
        const t = trend.computeTargets(r.got, universe, last, btc.ok), gross = t.reduce((a, x) => a + x.w, 0);
        return t.map((x) => ({ sym: x.sym, side: 1, w: x.w / Math.max(1, gross), signalPct: x.mom * 100 }));
      },
      commit: () => { state.universe = universe; state.universeMonth = month; state.btc = btc; }
    };
  };

  const planDirection = (today) => async (tradable) => {
    const syms = direction.SYMS.filter((s) => tradable.has(s)), { got, missing } = await fetchMany(syms, daily(today));
    const targets = missing.length || syms.length < direction.SYMS.length ? null : direction.directionTargets(got, today - DAY);
    if (!targets) return { error: 'BTC/ETH günlük mumları eksik' };
    return { band: trend.CFG.rebalanceBand, why: () => 'Yön belirsizleşti', targets: () => targets };
  };

  /** Long hesapların short hesaplara oranı; veri yoksa ya da eskiyse null */
  const crowdRatio = async (sym) => {
    const rows = await fetchBinance(`/futures/data/globalLongShortAccountRatio?symbol=${sym}&period=5m&limit=1`), r = Array.isArray(rows) ? rows[rows.length - 1] : null;
    return r && num(r.longShortRatio) > 0 && clock() - num(r.timestamp) <= cfg.crowdMaxAgeH * 3600000 ? num(r.longShortRatio) : null;
  };

  const planBasket = async (tradable, lenient) => {
    const end = Math.floor(clock() / H4) * H4; // kapanmış son 4s mumun bitişi
    const vols = await fetchVolumes(tradable);
    if (!vols) return { error: 'Hacim listesi eksik' };
    const prev = new Map(state.positions.filter((p) => p.sleeve === 'SEPET').map((p) => [p.symbol, Math.sign(p.qty)]));
    // Kesin hacim şartı 4s mumlardan hesaplanır; burada yalnızca açıkça küçük coinler elenir
    const cands = vols.filter((x) => x.vol >= cfg.minVolUsd * 0.7 && !cfg.majors.includes(x.sym)).slice(0, cfg.candidatePool).map((x) => x.sym);
    const syms = [...new Set([...cands, ...[...prev.keys()].filter((s) => tradable.has(s))])];
    const prem = await fetchBinance('/fapi/v1/premiumIndex');
    if (!Array.isArray(prem) && !lenient) return { error: 'Funding oranları alınamadı' };
    // Oran tek ödeme içindir; 4 saatten sık ödeyen coinde 4 saatlik tutara çevrilir (geçmiş test de 4 saatlik toplama bakar)
    const info = await fetchBinance('/fapi/v1/fundingInfo'), hours = new Map((Array.isArray(info) ? info : []).map((x) => [x.symbol, num(x.fundingIntervalHours)]));
    if (!hours.size) log('Sepet: funding aralıkları alınamadı; saatte bir ödeyen coinler ayırt edilemiyor', 'WARN');
    const rates = new Map((Array.isArray(prem) ? prem : []).map((x) => [x.symbol, num(x.lastFundingRate) * Math.max(1, 4 / (hours.get(x.symbol) || 8))]));
    const { got, missing } = await fetchMany(syms, bars4h(end));
    const absent = missing.length + [...got.values()].filter((b) => !b.has(end - H4)).length;
    // Yarım listeyle sepet kurulmaz
    if (absent > (lenient ? syms.length * cfg.maxMissing : 0)) return { error: `${absent} coinin 4 saatlik mumu eksik` };
    let crowd = new Map();
    if (cfg.crowdWeight > 0) {
      // Kesin liste karar anındaki fiyatla belirlenir; sınırdakiler de kapsansın diye biraz geniş tutulur
      const near = [...got].map(([sym, bars]) => ({ sym, bars, price: (bars.get(end - H4) || { c: 0 }).c * 1.1 }));
      const ask = eligible(near, prev, end, { ...cfg, maxCandidates: cfg.maxCandidates + 10 }).map((x) => x.sym);
      crowd = (await fetchMany(ask, crowdRatio)).got;
      if (crowd.size < ask.length * 0.7) {
        if (!lenient) return { error: `${ask.length - crowd.size} coinin long/short oranı alınamadı` };
        log(`Sepet: ${ask.length - crowd.size} coinde long/short oranı yok; karar kalabalık verisi olmadan veriliyor`, 'WARN');
        crowd = new Map();
      }
    }
    return {
      band: 0,
      why: () => 'Sıralamadan çıktı',
      targets: (prices) => {
        const picked = pickBasket([...got].map(([sym, bars]) => ({ sym, bars, price: prices.get(sym) || 0, funding: rates.get(sym) || 0, crowd: crowd.get(sym) })), prev, end, cfg, new Set(Object.keys(state.cooldown).filter((s) => state.cooldown[s] > clock())));
        return picked && picked.map((x) => ({ ...x, signalPct: x.ret14 }));
      }
    };
  };

  /** server.js bunu 30 sn'de bir çağırır */
  async function tick() {
    if (busy || state.liquidatedAt || !(state.startBalance > 0)) return;
    busy = true;
    try {
      const due = (sleeve, key, waitMs) => { const now = clock(), s = state.sleeves[sleeve]; return s.key !== key && now - key >= waitMs && now >= s.nextAttemptAt; };
      // Trend, diğer trend sekmesiyle aynı anda Binance'e yüklenmesin diye 3 dk bekler
      const today = dayStart(clock());
      if (due('TREND', today, 180000)) await decide('TREND', today, planTrend(today));
      if (cfg.sizes.YON > 0 && !state.liquidatedAt && due('YON', today, 180000)) await decide('YON', today, planDirection(today));
      const slot = basketSlot(clock());
      if (!state.liquidatedAt && due('SEPET', slot, 60000)) await decide('SEPET', slot, planBasket);

      if (!state.positions.length && !state.btcStartPrice) return;
      const prices = await fetchPrices();
      // Satılacak coin varsa birikmiş funding önce yazılır; kapandıktan sonra yazılamaz
      if (prices && state.positions.some((p) => prices.has(p.symbol) && atTarget(p, prices.get(p.symbol)))) await settleFunding();
      if (prices) applyPrices(prices);
      if (state.positions.length && clock() >= state.nextFundingCheckAt) {
        state.nextFundingCheckAt = clock() + 30 * 60000;
        await settleFunding();
        persist(); // funding'in yanında MFE/MAE ve zirve de yeniden başlatmada kaybolmasın
      }
    } catch (e) {
      log(`Beklenmeyen hata: ${e && e.message ? e.message : e}`, 'WARN');
    } finally {
      busy = false;
    }
  }

  /** Salt okunur: durumu değiştirmez */
  function getPublicStatus() {
    const now = clock(), eq = state.equity, ps = state.positions;
    const legPnl = (k) => round(state.sleeves[k].cash + openPnl(ps.filter((p) => p.sleeve === k)), 2);
    const next = (k, key, waitMs) => (state.sleeves[k].key === key ? key + DAY + waitMs : Math.max(now, state.sleeves[k].nextAttemptAt));
    const nextTrendAt = next('TREND', dayStart(now), 180000), nextBasketAt = next('SEPET', basketSlot(now), 60000);
    const errors = Object.keys(NAMES).filter((k) => state.sleeves[k].error).map((k) => `${NAMES[k]}: ${state.sleeves[k].error}`);
    const stale = stalePrices(now);
    if (stale.length) errors.push(`Fiyat alınamıyor (${stale.length === new Set(ps.map((p) => p.symbol)).size ? 'hiçbir coin' : stale.map((x) => x.symbol).join(', ')}), son fiyat ${trDateTime(Math.min(...stale.map((x) => x.since)))}; kasa eski fiyatla görünüyor, kâr al bakılamıyor`);
    if (state.fundingMissing) errors.push('Funding kayıtları alınamıyor; kasa henüz funding düşülmemiş hâliyle görünüyor');
    if (state.liquidatedAt) errors.unshift(`Kasa battı (${trDateTime(state.liquidatedAt)}); sistem durdu`);
    const long = grossOf(ps.filter((p) => p.qty > 0)), short = grossOf(ps.filter((p) => p.qty < 0)), ratio = (v) => (eq > 0 ? round(v / eq, 2) : 0);
    return {
      ok: true, config: cfg, startedStr: trDateTime(state.startedAt), daysRunning: Math.floor((now - state.startedAt) / DAY),
      nextTrendAt, nextBasketAt, nextTrendStr: trDateTime(nextTrendAt), nextBasketStr: trDateTime(nextBasketAt),
      lastError: errors.length ? errors.join(' · ') : null, btc: state.btc, universe: state.universe,
      tooSmall: Object.keys(NAMES).flatMap((k) => (state.sleeves[k].tooSmall || []).map((x) => ({ sleeve: k, ...x }))),
      stats: {
        equity: round(eq, 2), pnlUsd: round(eq - state.startBalance, 2), roiPct: round((eq / state.startBalance - 1) * 100, 2),
        peakEquity: round(state.peakEquity, 2), currentDdPct: round((1 - eq / state.peakEquity) * 100, 2), maxDdPct: round(state.maxDrawdownPct, 2),
        btcHoldPct: state.btcStartPrice > 0 ? round((state.btcPrice / state.btcStartPrice - 1) * 100, 2) : 0,
        trendUsd: legPnl('TREND'), basketUsd: legPnl('SEPET'),
        grossX: ratio(long + short), longX: ratio(long), shortX: ratio(short),
        totalCostUsd: round(state.totalCostUsd, 3), totalFundingUsd: round(state.totalFundingUsd, 3),
        openCount: ps.length, closedCount: state.closedCount, wins: state.wins
      },
      positions: ps.map((p) => ({
        sleeve: p.sleeve, symbol: p.symbol, side: p.qty > 0 ? 'LONG' : 'SHORT', entryPrice: p.entryPrice, currentPrice: p.currentPrice, openedAt: trDateTime(p.openedAt),
        notional: round(Math.abs(p.qty) * p.currentPrice, 2), signalPct: p.signalPct, movePct: round((p.currentPrice / p.entryPrice - 1) * 100, 2),
        netUsd: round(netOf(p), 3), fundingUsd: round(p.fundingUsd, 4)
      })).sort((a, b) => a.sleeve.localeCompare(b.sleeve) || a.side.localeCompare(b.side) || b.notional - a.notional),
      closedTrades: state.closedTrades.slice(0, 60).map((t) => ({ ...t, closedAt: trDateTime(t.closedAt) })),
      decisions: state.decisions.slice(0, 40), logs: state.logs.slice(0, 20)
    };
  }

  /** Yuvarlanmamış hesap: ana kasa ve pozisyon tablosu için */
  const account = () => ({ started: state.startBalance > 0, liquidated: Boolean(state.liquidatedAt), settled: settled(), equity: state.equity, positions: state.positions.map((p) => ({ ...p, net: netOf(p), targetPrice: targetOf(p) })) });

  return { init, start, exportState, importState, isValidState, tick, account, getPublicStatus };
}

module.exports = { createLeveragedComboLab, pickBasket, CFG };
