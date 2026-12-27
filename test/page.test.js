const test = require('node:test');
const assert = require('node:assert');
const { runServer } = require('./run_server');
const { CONFIG } = require('../main_engine');

const RETIRED = ['neutral_basket', 'daily_trend', 'leveraged_combo'];

test('ana sayfa açılır; betiği geçerlidir ve kullandığı her öğe sayfada vardır', async (t) => {
  const { url, status: getStatus } = await runServer(t, { files: Object.fromEntries(RETIRED.map((f) => [f + '_state.json', { positions: [], kaynak: f }])) });
  const status = await getStatus();
  assert.equal(status.engine.positions.length, 0);
  const backup = await (await fetch(`${url}/api/backup-json`)).json();
  assert.deepEqual([backup.neutralBasket, backup.trendLab, backup.comboLab].map((x) => x && x.kaynak), RETIRED, 'kaldırılan kasaların kayıtları yedekte durur');
  // Kaldırılan sekmeler ve günlük özet tablosu geri gelmemeli
  for (const u of ['combo/status', 'trend/status']) assert.equal((await fetch(`${url}/api/${u}`)).status, 404);
  assert.equal((await fetch(`${url}/api/download-daily-csv`)).status, 200);
  const r = await fetch(`${url}/`, { signal: AbortSignal.timeout(5000) });
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /AÇIK POZİSYONLAR/);
  assert.doesNotMatch(html, /TREND LAB|KOMBİ|tab-btn|TÜM ZAMANLAR|dailySummary/);
  // sayfadaki kural yazısı motorun gerçek ayarlarını söylemeli
  const rule = (name) => (html.match(new RegExp(`<b>${name}</b> <span class="rule-when">[\\s\\S]*?</div>`)) || [''])[0], { TREND, SEPET, YON } = CONFIG.sizes;
  assert.ok(rule('Sepet').includes(`Toplamı kasanın ${SEPET} katı.`), 'sepet'); assert.ok(rule('Trend').includes(`En çok kasanın ${TREND} katı.`), 'trend');
  assert.ok(rule('BTC/ETH yönü').includes(`En çok kasanın ${YON} katı.`), 'yön'); assert.match(rule('BTC/ETH yönü'), /düşerken short/);
  assert.equal(CONFIG.equalWeight === true, /Her coine eşit pay/.test(rule('Sepet')), 'eşit pay kuralı');
  assert.equal(CONFIG.crowdWeight > 0, /Çoğunluğun long olduğu/.test(rule('Sepet')), 'kalabalık kuralı');
  assert.equal(TREND + SEPET + YON, CONFIG.leverage);
  assert.match(html, /Zirveden düşüş[\s\S]{0,80}id="enDd"/, 'motorun kendi düşüşü');
  const ids = new Set([...html.matchAll(/\bid="([\w-]+)"/g)].map((m) => m[1]));
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim());
  assert.ok(scripts.length > 0);
  for (const s of scripts) {
    new Function(s); // sözdizimi
    const used = [...s.matchAll(/getElementById\(['"]([\w-]+)['"]\)\.|\bset(?:El)?\('([\w-]+)',/g)].map((m) => m[1] || m[2]);
    assert.deepEqual([...new Set(used)].filter((x) => !ids.has(x)), []);
  }
});
