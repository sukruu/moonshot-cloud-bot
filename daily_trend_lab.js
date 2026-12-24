/**
 * ============================================================================
 * 📈 GÜNLÜK TREND KURALLARI (D_MOM30_L_BTC100) — yalnızca simülasyon
 * ============================================================================
 * leveraged_combo_lab.js içindeki trend parçasının hesapları. Karar günde bir kez (00:00 UTC / 03:00 TR).
 * Bu kuralları tek başına çalıştıran Günlük Trend Lab sekmesi 24.12.2026'da kaldırıldı.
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

const DAY = 86400000;

const CFG = Object.freeze({
  name: 'D_MOM30_L_BTC100',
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
  klineLimit: 135,       // 30 gün evren geçmişi + ay içi 31 gün + pay; BTC ortalaması için 100 gün
});

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const dayStart = (ms) => Math.floor(ms / DAY) * DAY;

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

module.exports = { CFG, toDaily, annualVol, pickUniverse, btcFilter, computeTargets };
