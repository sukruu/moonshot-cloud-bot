const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3900 + (process.pid % 90);
const RETIRED = ['neutral_basket', 'daily_trend', 'leveraged_combo'];

/** Sunucuyu boş bir klasörde, internete kapalı çalıştırır */
async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sayfa-'));
  for (const f of fs.readdirSync(ROOT)) if (/\.js$|^package\.json$/.test(f)) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  fs.mkdirSync(path.join(dir, 'quant_lab'));
  for (const f of fs.readdirSync(path.join(ROOT, 'quant_lab'))) if (f.endsWith('.js')) fs.copyFileSync(path.join(ROOT, 'quant_lab', f), path.join(dir, 'quant_lab', f));
  for (const f of RETIRED) fs.writeFileSync(path.join(dir, f + '_state.json'), JSON.stringify({ positions: [], kaynak: f }));
  fs.writeFileSync(path.join(dir, 'offline.js'), "global.fetch = async () => { throw new Error('test: ağ kapalı'); };");
  const env = { ...process.env, PORT: String(PORT) };
  for (const k of ['GITHUB_TOKEN', 'GIST_TOKEN', 'BACKUP_GIST_ID', 'GIST_ID']) delete env[k];
  const p = spawn(process.execPath, ['-r', './offline.js', 'server.js'], { cwd: dir, env, stdio: 'ignore' });
  t.after(() => p.kill());
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`http://localhost:${PORT}/api/status`); if (r.ok) return await r.json(); } catch (e) {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('sunucu açılmadı');
}

test('ana sayfa açılır; betiği geçerlidir ve kullandığı her öğe sayfada vardır', async (t) => {
  const status = await startServer(t);
  assert.equal(status.engine.positions.length, 0);
  const backup = await (await fetch(`http://localhost:${PORT}/api/backup-json`)).json();
  assert.deepEqual([backup.neutralBasket, backup.trendLab, backup.comboLab].map((x) => x && x.kaynak), RETIRED, 'kaldırılan kasaların kayıtları yedekte durur');
  // Kaldırılan sekmeler ve günlük özet tablosu geri gelmemeli
  for (const u of ['combo/status', 'trend/status']) assert.equal((await fetch(`http://localhost:${PORT}/api/${u}`)).status, 404);
  assert.equal((await fetch(`http://localhost:${PORT}/api/download-daily-csv`)).status, 200);
  const r = await fetch(`http://localhost:${PORT}/`, { signal: AbortSignal.timeout(5000) });
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /AÇIK POZİSYONLAR/);
  assert.doesNotMatch(html, /TREND LAB|KOMBİ|tab-btn|TÜM ZAMANLAR|dailySummary/);
  const ids = new Set([...html.matchAll(/\bid="([\w-]+)"/g)].map((m) => m[1]));
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim());
  assert.ok(scripts.length > 0);
  for (const s of scripts) {
    new Function(s); // sözdizimi
    const used = [...s.matchAll(/getElementById\(['"]([\w-]+)['"]\)\.|\bset(?:El)?\('([\w-]+)',/g)].map((m) => m[1] || m[2]);
    assert.deepEqual([...new Set(used)].filter((x) => !ids.has(x)), []);
  }
});
