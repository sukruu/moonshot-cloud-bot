/**
 * 🧭 BTC + ETH YÖNÜ: yükselirken long, düşerken short — yalnızca simülasyon
 *
 * leveraged_combo_lab.js içindeki YON parçasının hesapları. Karar günde bir kez (00:00 UTC / 03:00 TR), kapanmış günlük mumlarla:
 *  - Sinyal: fiyat 10, 14, 20, 25, 30, 40, 50 ve 60 gün öncesinin üstünde mi altında mı? Sekizinin ortalaması (-1..+1).
 *            Süreler tek tek seçilmedi, hepsi birden kullanılıyor.
 *  - Boyut : coin başı en çok yarım kat; yıllık oynaklık %40'ı geçerse küçülür. Stop yok.
 *
 * Geçmiş test (1 kat, tek yön masraf %0,10 + funding): 2021 – Haz 2024 yılda +%16 (Sharpe 0,65), Tem 2024 – Ara 2026 yılda +%30
 * (Sharpe 0,99), en büyük düşüş -%35. Saatlik ve 1-3 günlük yönler aynı testte zarar etti.
 */
const { annualVol } = require('./daily_trend_lab');

const DAY = 86400000;
const SYMS = Object.freeze(['BTCUSDT', 'ETHUSDT']);
const DAYS = Object.freeze([10, 14, 20, 25, 30, 40, 50, 60]);
const TARGET_VOL = 0.4;

/** dailyBySym: Map(coin -> Map(gün -> { c })), last: kapanmış son gün. Verisi eksik coin varsa null: yarım bilgiyle karar verilmez. */
function directionTargets(dailyBySym, last) {
  const out = [];
  for (const [sym, d] of dailyBySym) {
    const now = d.get(last), vol = annualVol(d, last), old = DAYS.map((n) => d.get(last - n * DAY));
    if (!now || vol === null || old.some((x) => !x)) return null;
    const signal = old.reduce((a, x) => a + Math.sign(now.c / x.c - 1), 0) / DAYS.length;
    if (signal === 0) continue;
    out.push({ sym, side: Math.sign(signal), w: Math.abs(signal) * Math.min(1, TARGET_VOL / vol) / SYMS.length, signalPct: (now.c / d.get(last - 30 * DAY).c - 1) * 100 });
  }
  return out;
}

module.exports = { directionTargets, SYMS, DAYS };
