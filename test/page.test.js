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
  const size = `kasanın ${CONFIG.leverage / 2} katı`; // sayfadaki kural yazısı motorun gerçek büyüklüğünü söylemeli
  assert.ok(html.includes(`Toplamı ${size}.`) && html.includes(`En çok ${size}.`), size);
  const ids = new Set([...html.matchAll(/\bid="([\w-]+)"/g)].map((m) => m[1]));
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim());
  assert.ok(scripts.length > 0);
  for (const s of scripts) {
    new Function(s); // sözdizimi
    const used = [...s.matchAll(/getElementById\(['"]([\w-]+)['"]\)\.|\bset(?:El)?\('([\w-]+)',/g)].map((m) => m[1] || m[2]);
    assert.deepEqual([...new Set(used)].filter((x) => !ids.has(x)), []);
  }
});
