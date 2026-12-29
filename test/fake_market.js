const H4 = 4 * 3600000, DAY = 86400000;
const D0 = Date.UTC(2026, 5, 10); // 10 Haziran 2026 00:00 UTC
const T_TREND = D0 + 4 * 60000, T_BASKET = D0 + 16 * 3600000 + 2 * 60000;

/** Sahte Binance: BTC, ETH + 24 yükselen (UP) + 24 düşen (DN) coin. Numara büyüdükçe hareket yavaşlar. */
function market({ btcUp = true } = {}) {
  const syms = ['BTCUSDT', 'ETHUSDT', ...Array.from({ length: 24 }, (_, i) => `UP${i}USDT`), ...Array.from({ length: 24 }, (_, i) => `DN${i}USDT`)];
  const m = { btcUp, syms, down: new Set(), delisted: new Set(), noPrice: new Set(), minNotional: {}, funding: [], premium: {}, jump: {}, volume: {}, calls: [] };
  m.price = (s, t) => {
    const n = (t - D0) / DAY, k = Number((s.match(/\d+/) || [0])[0]);
    const drift = s === 'BTCUSDT' ? (m.btcUp ? 0.004 : -0.004) : s === 'ETHUSDT' ? 0.002 : (s.startsWith('UP') ? 1 : -1) * (0.012 - k * 0.0004);
    return 100 * Math.exp(drift * n + 0.02 * Math.sin(n * 5.3 + k)) * (m.jump[s] || 1);
  };
  m.fetch = (clock) => async (url) => {
    m.calls.push(url);
    const q = new URLSearchParams(url.split('?')[1] || ''), s = q.get('symbol');
    if ([...m.down].some((k) => url.includes(k))) return null;
    if (url.includes('exchangeInfo')) return { symbols: [...syms.map((x) => ({ symbol: x, status: m.delisted.has(x) ? 'SETTLING' : 'TRADING', contractType: 'PERPETUAL', underlyingType: 'COIN', filters: m.minNotional[x] ? [{ filterType: 'MIN_NOTIONAL', notional: String(m.minNotional[x]) }] : [] })), { symbol: 'TSLAUSDT', status: 'TRADING', contractType: 'PERPETUAL', underlyingType: 'EQUITY' }] };
    if (url.includes('ticker/24hr')) return [...syms, 'TSLAUSDT'].map((x) => ({ symbol: x, quoteVolume: String(m.volume[x] || 9e7) }));
    if (url.includes('ticker/price')) return syms.filter((x) => !m.noPrice.has(x)).map((x) => ({ symbol: x, price: String(m.price(x, clock())) }));
    if (url.includes('premiumIndex')) return syms.map((x) => ({ symbol: x, lastFundingRate: String(m.premium[x] || 0.0001) }));
    if (url.includes('fundingInfo')) return syms.map((x) => ({ symbol: x, fundingIntervalHours: (m.interval && m.interval[x]) || 8 }));
    if (url.includes('fundingRate')) return m.funding.filter((f) => f.symbol === s && f.fundingTime >= Number(q.get('startTime')));
    if (url.includes('globalLongShortAccountRatio')) return [{ symbol: s, longShortRatio: String((m.crowd && m.crowd[s]) || 1.5), timestamp: clock() - (m.crowdOld && m.crowdOld.has(s) ? 26 : 0) * 3600000 - 120000 }];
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

module.exports = { H4, DAY, D0, T_TREND, T_BASKET, market };
