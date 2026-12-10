/**
 * 🏛️ Aslan11 Architecture: LLM as Judge & MCP Audit Trail
 * (Based on Aslan11/crypto-trading-agents)
 *
 * 1. Bağımsız Adli Yargıç (Judge Agent): Tüm işlemleri tarafsız bir mahkeme gibi denetler.
 * 2. Her işleme 0-100 arası Disiplin & Hukuk Puanı (Judicial Score) verir.
 * 3. Suç Unsurlarını Tespit Eder:
 *    - Taker < %51 iken girmek (Yetersiz Delil / Hacimsiz Giriş Suçu)
 *    - Günlük trende ters işlem açmak (Piyasa Nizamına Karşı Gelme Suçu)
 *    - 15m kırmızı iken Long açmak (Düşen Bıçağa Atlama Suçu)
 * 4. Sabıka Kaydı & Mahkeme Tedbiri (Judicial Injunction / Blacklist):
 *    - 2 kez ağır kusur işleyen koinlere 24 saatlik kesin işlem yasağı uygular.
 * 5. MCP Uyumlu Denetim Kayıt Defteri (judge_audit_trail.json).
 */

const fs = require('fs');
const path = require('path');

const AUDIT_FILE = path.join(__dirname, 'judge_audit_trail.json');
const HISTORY_FILE = path.join(__dirname, '..', 'trades_history.json');

class JudicialAuditCourt {
  constructor() {
    this.auditTrail = [];
    this.probationList = {}; // { 'CHIPUSDT': { bannedUntil: timestamp, offense: '...' } }
    this.stats = {
      totalTrials: 0,
      convictions: 0,
      acquittals: 0,
      averageJudicialScore: 78,
      lastAuditAt: null
    };
    this.loadAuditTrail();
    this.runCourtSession();
  }

  loadAuditTrail() {
    try {
      if (fs.existsSync(AUDIT_FILE)) {
        const data = JSON.parse(fs.readFileSync(AUDIT_FILE, 'utf8'));
        this.auditTrail = data.trials || [];
        this.probationList = data.probationList || {};
        this.stats = data.stats || this.stats;
      }
    } catch (e) {
      this.auditTrail = [];
      this.probationList = {};
    }
  }

  saveAuditTrail() {
    try {
      fs.writeFileSync(AUDIT_FILE, JSON.stringify({
        updatedAt: new Date().toISOString(),
        stats: this.stats,
        probationList: this.probationList,
        trials: this.auditTrail.slice(-60) // son 60 duruşma kaydı
      }, null, 2), 'utf8');
    } catch (e) {}
  }

  /**
   * ⚖️ Mahkeme Oturumu: Geçmiş İşlemleri Denetle ve Sabıka Kaydı Oluştur
   */
  runCourtSession() {
    const emptyStats = {
      totalTrials: 0,
      convictions: 0,
      acquittals: 0,
      averageJudicialScore: null,
      lastAuditAt: new Date().toISOString()
    };
    try {
      if (!fs.existsSync(HISTORY_FILE)) {
        this.auditTrail = [];
        this.probationList = {};
        this.stats = emptyStats;
        this.saveAuditTrail();
        return;
      }
      const history = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
      if (!Array.isArray(history) || history.length === 0) {
        this.auditTrail = [];
        this.probationList = {};
        this.stats = emptyStats;
        this.saveAuditTrail();
        return;
      }

      const now = Date.now();
      const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
      const parseTradeMs = (tr) => {
        if (tr && Number.isFinite(Number(tr.closeTimeMs)) && Number(tr.closeTimeMs) > 0) return Number(tr.closeTimeMs);
        if (tr && Number.isFinite(Number(tr.entryTimeMs)) && Number(tr.entryTimeMs) > 0) return Number(tr.entryTimeMs);
        const ds = tr && typeof tr.dateFullStr === 'string' ? tr.dateFullStr.trim() : '';
        const m = ds.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})\s+(\d{1,2}):(\d{1,2}):(\d{1,2})/);
        if (m) {
          const utcMs = Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[4]) - 3, Number(m[5]), Number(m[6]));
          if (Number.isFinite(utcMs)) return utcMs;
        }
        return 0;
      };

      const coinOffenses = {};
      const coinLastOffenseMs = {};
      let totalScores = 0;
      let trialsCount = 0;
      let convictions = 0;
      let acquittals = 0;

      for (const t of history) {
        trialsCount++;
        const pnl = typeof t.pnl === 'number' ? t.pnl : 0;
        const sym = t.symbol || 'UNKNOWN';
        const side = t.side || 'LONG';
        const taker = t.takerBuyRatio || 50;
        const chg24 = t.chg24h || 0;
        const tradeMs = parseTradeMs(t);

        let score = 80;
        const offenses = [];

        // Kusur Değerlendirmeleri
        if (pnl > 0.05) {
          score += 15;
        } else if (pnl < -0.50) {
          score -= 25;
          offenses.push("Ağır Sermaye Kaybı");
        }

        // Taker Kusuru
        if (side === 'LONG' && taker < 52.0) {
          score -= 20;
          offenses.push(`Yetersiz Alıcı Baskısı (%${taker.toFixed(1)})`);
        } else if (side === 'SHORT' && taker > 48.0) {
          score -= 20;
          offenses.push(`Yetersiz Satıcı Baskısı (%${(100 - taker).toFixed(1)})`);
        }

        // Trend Kusuru (BB_MR / EMA_REJ / SCOUT_S / HDIST kısa stratejileri ralli sonrası dönüş/kırılım aradığı için muaf tutulur!)
        const isBbStrategy = String(t.strategy || '').includes('BB_MR') || String(t.strategy || '').includes('EMA_REJ') || String(t.strategy || '').includes('SCOUT_S') || String(t.strategy || '').includes('HDIST') || String(t.radarTag || '').includes('BB DÖNÜŞ') || String(t.radarTag || '').includes('EMA20 REDDİ') || String(t.radarTag || '').includes('TREND SCOUT');
        if (side === 'LONG' && chg24 < -8.0) {
          score -= 20;
          offenses.push(`Piyasa Nizamına Aykırı (Günlük Çöküşte Long: %${chg24})`);
        } else if (!isBbStrategy && side === 'SHORT' && chg24 > 15.0) {
          score -= 20;
          offenses.push(`Piyasa Nizamına Aykırı (Aşırı Rallide Erken Short: +%${chg24})`);
        }

        score = Math.max(10, Math.min(100, score));
        totalScores += score;

        let verdict = 'BERAAT (Kusursuz İşlem)';
        if (score < 55) {
          verdict = 'MAHKUMİYET (Ağır Kural İhlali)';
          convictions++;
          if (tradeMs === 0 || (now - tradeMs) <= sevenDaysMs) {
            coinOffenses[sym] = (coinOffenses[sym] || 0) + 1;
            if (tradeMs > (coinLastOffenseMs[sym] || 0)) coinLastOffenseMs[sym] = tradeMs;
          }
        } else {
          acquittals++;
        }
      }

      // Sabıka Kaydı: Son 7 günde 2 kez mahkum olan koinlere son mahkumiyetten itibaren 24 saat infaz (restart'ta süresi dolmuş cezaları yeniden başlatmaz!)
      for (const [sym, count] of Object.entries(coinOffenses)) {
        if (count >= 2) {
          const lastOffMs = coinLastOffenseMs[sym] || 0;
          const banUntil = lastOffMs > 0 ? (lastOffMs + 24 * 60 * 60 * 1000) : (now + 24 * 60 * 60 * 1000);
          if (banUntil <= now) continue;
          const existing = this.probationList[sym];
          if (existing && existing.bannedUntil > now && existing.offenseCount >= count) {
            continue;
          }
          if (existing && existing.bannedUntil <= now && existing.offenseCount >= count) {
            continue;
          }
          this.probationList[sym] = {
            bannedUntil: banUntil,
            offenseCount: count,
            reason: `Tekrarlayan Ağır Kusur (${count} mahkumiyet) — Mahkeme Tedbiriyle Yasaklandı`
          };
        }
      }

      this.stats = {
        totalTrials: trialsCount,
        convictions,
        acquittals,
        averageJudicialScore: trialsCount > 0 ? Math.round(totalScores / trialsCount) : 78,
        lastAuditAt: new Date().toISOString()
      };

      this.saveAuditTrail();
    } catch (e) {
      console.error("[JudgeCourt] Mahkeme hatası:", e.message);
    }
  }

  /**
   * 🏛️ Ön Yargılama İzni: İşlem Açılmadan Önce Mahkeme Onayı
   * @returns { approved: boolean, verdict: string, judicialScore: number, probationActive: boolean, reason: string }
   */
  evaluatePreTradeClearance(symbol, side, candidateInfo = {}) {
    const now = Date.now();

    // 1. Sabıka / İnfaz Kontrolü
    const prob = this.probationList[symbol];
    if (prob && prob.bannedUntil > now) {
      const remainingHours = Math.ceil((prob.bannedUntil - now) / 3600000);
      return {
        approved: false,
        judicialScore: 25,
        verdict: 'MAHKEME TEDBİRİ DEVREDE (HÜKÜMLÜ)',
        probationActive: true,
        reason: `[YARGIÇ İNFAZ KARARI]: ${symbol} sabıkalı koin (${prob.reason}). Kalan yasak: ${remainingHours} saat!`
      };
    }

    // 2. Anlık İddianame ve Kural Uyumu
    let judicialScore = 85;
    const accusations = [];

    const takerRaw = Number(candidateInfo.takerBuyRatio);
    const chg15raw = Number(candidateInfo.chg15m);
    const chg24raw = Number(candidateInfo.chg24h);
    if (!Number.isFinite(takerRaw) || !Number.isFinite(chg15raw) || !Number.isFinite(chg24raw)) {
      return {
        approved: false,
        judicialScore: 0,
        verdict: 'DELİL YOK',
        probationActive: false,
        reason: 'Taker, 15m veya 24s verisi yok. Eksik veriyle işlem açılmaz.'
      };
    }
    const taker = takerRaw;
    const chg24 = chg24raw;
    const chg15 = chg15raw;
    const strat = String(candidateInfo.strategy || 'WHALE_15M');

    if (strat === 'BB_MR') {
      if (taker > 47.5) {
        judicialScore -= 35;
        accusations.push(`BB Dönüş satıcı yetersiz (alıcı %${taker.toFixed(1)})`);
      }
      if (chg15 >= 0) {
        judicialScore -= 35;
        accusations.push(`BB Dönüş kırmızı teyit yok (%${chg15.toFixed(2)})`);
      }
    } else if (strat === 'EMA_REJ') {
      if (taker > 44.0) {
        judicialScore -= 35;
        accusations.push(`EMA20 Reddi satıcı yetersiz (alıcı %${taker.toFixed(1)})`);
      }
      if (chg15 >= 0) {
        judicialScore -= 35;
        accusations.push(`EMA20 Reddi kırmızı teyit yok (%${chg15.toFixed(2)})`);
      }
    } else if (strat === 'SCOUT_S') {
      if (taker > 46.0) {
        judicialScore -= 35;
        accusations.push(`Trend Scout satıcı yetersiz (alıcı %${taker.toFixed(1)})`);
      }
      if (chg15 >= 0) {
        judicialScore -= 35;
        accusations.push(`Trend Scout kırmızı teyit yok (%${chg15.toFixed(2)})`);
      }
    } else if (strat === 'SCOUT_L') {
      if (taker < 55.0) {
        judicialScore -= 35;
        accusations.push(`Bull Scout alıcı yetersiz (alıcı %${taker.toFixed(1)})`);
      }
      if (chg15 <= 0) {
        judicialScore -= 35;
        accusations.push(`Bull Scout yeşil teyit yok (%${chg15.toFixed(2)})`);
      }
    } else if (strat === 'DON_S') {
      if (taker > 39.0) {
        judicialScore -= 35;
        accusations.push(`Donchian kırılım satıcı yetersiz (alıcı %${taker.toFixed(1)})`);
      }
      if (chg15 >= 0) {
        judicialScore -= 35;
        accusations.push(`Donchian kırmızı teyit yok (%${chg15.toFixed(2)})`);
      }
    } else if (strat === 'HDIST') {
      if (taker > 42.5) {
        judicialScore -= 35;
        accusations.push(`Gizli Dağıtım satıcı yetersiz (alıcı %${taker.toFixed(1)})`);
      }
    } else if (side === 'LONG') {
      if (taker < 55.0) {
        judicialScore -= 35;
        accusations.push(`Alıcı yetersiz (%${taker.toFixed(1)})`);
      }
      if (chg15 < 0.30) {
        judicialScore -= 35;
        accusations.push(`15dk balina ivmesi yetersiz (%${chg15.toFixed(2)})`);
      }
    } else {
      if (taker > 41.0) {
        judicialScore -= 35;
        accusations.push(`Satıcı yetersiz (alıcı %${taker.toFixed(1)})`);
      }
      if (chg15 > -0.25) {
        judicialScore -= 35;
        accusations.push(`15dk balina düşüşü yetersiz (%${chg15.toFixed(2)})`);
      }
    }

    const approved = judicialScore >= 70;
    const verdict = approved ? 'BERAAT (İntizamlı Giriş İzni)' : 'MAHKEME VETOSU (Kural İhlali)';
    const reason = approved
      ? `Disiplin Puanı: ${judicialScore}/100 — Kurallara uygun`
      : accusations.join(', ');

    return {
      approved,
      judicialScore,
      verdict,
      probationActive: false,
      reason
    };
  }

  resetCourtSession() {
    this.auditTrail = [];
    this.probationList = {};
    this.stats = {
      totalTrials: 0,
      convictions: 0,
      acquittals: 0,
      averageJudicialScore: null,
      lastAuditAt: new Date().toISOString()
    };
    this.saveAuditTrail();
  }

  getJudgeDossier() {
    const activeBans = Object.keys(this.probationList).filter(s => this.probationList[s].bannedUntil > Date.now());
    return {
      stats: this.stats,
      activeBannedCount: activeBans.length,
      bannedSymbols: activeBans,
      courtSummary: this.stats.totalTrials
        ? `Mahkeme Denetimi: ${this.stats.totalTrials} duruşma (${this.stats.convictions} mahkumiyet, ${this.stats.acquittals} beraat). Ortalama İntizam Skoru: ${this.stats.averageJudicialScore}/100. Aktif Tedbirli Koinler: ${activeBans.join(', ') || 'Yok'}.`
        : 'Mahkeme: bu seans henüz duruşma yok. Eski kayıt kullanılmıyor.'
    };
  }
}

const courtInstance = new JudicialAuditCourt();

module.exports = {
  evaluatePreTradeClearance: (sym, side, info) => courtInstance.evaluatePreTradeClearance(sym, side, info),
  runCourtSession: () => courtInstance.runCourtSession(),
  resetCourtSession: () => courtInstance.resetCourtSession(),
  getJudgeDossier: () => courtInstance.getJudgeDossier()
};

if (require.main === module) {
  console.log("=== 🏛️ ASLAN11 YARGIÇ VE MAHKEME DOSYASI ===");
  console.log(courtInstance.getJudgeDossier());

  console.log("\n🧪 Duruşma Testi 1 (CHIP - Sabıkalı):");
  console.log(courtInstance.evaluatePreTradeClearance('CHIPUSDT', 'LONG', { takerBuyRatio: 45, chg24h: -5, chg15m: -0.5 }));

  console.log("\n🧪 Duruşma Testi 2 (CKB - Disiplinli):");
  console.log(courtInstance.evaluatePreTradeClearance('CKBUSDT', 'LONG', { takerBuyRatio: 58, chg24h: 7, chg15m: 1.0 }));
}
