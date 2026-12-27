const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => r(port)); }); });

const OFFLINE = "global.fetch = async () => { throw new Error('test: ağ kapalı'); };";
// Sahte Binance + sahte GitHub Gist (gist.json). gist_kapali dosyası varken Gist 503 döner, gist_yavas varken yazma bekler,
// gist_hata varken yazma 502 alır; liste_yok varken vadeli hacim listesi alınamaz (spot listesi çalışır). Yazma tek hamledir: test yarım dosya okumaz. Bekleme süreleri 50 (HIZ verilirse o) kat kısalır.
const ONLINE = `
const fs = require('fs'), { market } = require('./fake_market');
for (const k of ['setTimeout', 'setInterval']) { const real = global[k]; global[k] = (f, ms, ...a) => real(f, ms >= 250 ? ms / (Number(process.env.HIZ) || 50) : ms, ...a); }
const binance = market({ btcUp: false }).fetch(() => Date.now());
const json = (x, status = 200) => new Response(JSON.stringify(x), { status });
global.fetch = async (url, o = {}) => {
  if (url.includes('api.github.com')) {
    if (fs.existsSync('gist_kapali')) return json({}, 503);
    if (o.method === 'PATCH') {
      if (fs.existsSync('gist_hata')) return json({}, 502);
      while (fs.existsSync('gist_yavas')) await new Promise((r) => setTimeout(r, 20));
      fs.writeFileSync('gist.yeni', JSON.parse(o.body).files['moonshot_state.json'].content); fs.renameSync('gist.yeni', 'gist.json'); return json({}); }
    return json({ files: { 'moonshot_state.json': { content: fs.readFileSync('gist.json', 'utf8') } } });
  }
  if (url.includes('ntfy')) { fs.appendFileSync('bildirim.txt', String(o.body).replace(/\\n/g, ' ') + '\\n'); return json({}); }
  fs.appendFileSync('istekler.txt', url + '\\n');
  if (fs.existsSync('liste_yok') && url.includes('/fapi/v1/ticker/24hr')) return json({}, 503);
  if (url.includes('/api/v3/ticker/24hr')) return json(await binance('/fapi/v1/ticker/24hr'));
  if (url.includes('/fapi/') || url.includes('/futures/data/')) return json(await binance(url));
  throw new Error('test: ağ kapalı');
};`;

/** Sunucuyu boş bir klasörde çalıştırır. gist verilirse sahte Binance ve sahte bulut yedeğiyle, yoksa internete kapalı. */
async function runServer(t, { files = {}, gist = null, gistDown = false, env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sunucu-')), port = await freePort();
  for (const d of ['', 'quant_lab']) {
    fs.mkdirSync(path.join(dir, d), { recursive: true });
    for (const f of fs.readdirSync(path.join(ROOT, d))) if (f.endsWith('.js')) fs.copyFileSync(path.join(ROOT, d, f), path.join(dir, d, f));
  }
  fs.copyFileSync(path.join(__dirname, 'fake_market.js'), path.join(dir, 'fake_market.js'));
  fs.writeFileSync(path.join(dir, 'ag.js'), gist ? ONLINE : OFFLINE);
  for (const [f, x] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), typeof x === 'string' ? x : JSON.stringify(x));
  const gistFile = path.join(dir, 'gist.json'), downFile = path.join(dir, 'gist_kapali');
  if (gist) fs.writeFileSync(gistFile, JSON.stringify(gist));
  const clean = { ...process.env };
  for (const k of Object.keys(clean)) if (/^(GITHUB_TOKEN|GIST_|BACKUP_GIST|ADMIN_PASSWORD|NTFY_|WHATSAPP_|RENDER)/.test(k)) delete clean[k];
  const cloud = gist ? { GITHUB_TOKEN: 'sahte', BACKUP_GIST_ID: 'sahte' } : {};
  const s = {
    url: `http://localhost:${port}`, dir,
    gist: () => JSON.parse(fs.readFileSync(gistFile, 'utf8')),
    sent: () => fs.readFileSync(path.join(dir, 'bildirim.txt'), 'utf8').trim().split('\n'),
    setGistDown: (v) => (v ? fs.writeFileSync(downFile, '') : fs.rmSync(downFile, { force: true })),
    /** Sunucunun Binance'e yaptığı istekler */
    requests: () => { try { return fs.readFileSync(path.join(dir, 'istekler.txt'), 'utf8').trim().split('\n'); } catch (e) { return []; } },
    /** Sahte Gist'i yavaşlatır ('gist_yavas') ya da yazmayı bozar ('gist_hata') */
    flag: (name, v) => (v ? fs.writeFileSync(path.join(dir, name), '') : fs.rmSync(path.join(dir, name), { force: true })),
    status: async () => (await fetch(`${s.url}/api/status`)).json(),
    post: (p, body, password) => fetch(s.url + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(password ? { 'X-Admin-Password': encodeURIComponent(password) } : {}) }, body: JSON.stringify(body || {}) }),
    /** Şart sağlanana kadar durumu okur */
    until: async (ok, what, ms = 15000) => {
      for (const end = Date.now() + ms; Date.now() < end; await wait(100)) { try { const x = await s.status(); if (ok(x)) return x; } catch (e) {} }
      throw new Error('beklenen olmadı: ' + what);
    }
  };
  s.setGistDown(gistDown);
  const p = spawn(process.execPath, ['-r', './ag.js', 'server.js'], { cwd: dir, env: { ...clean, ...cloud, ...env, PORT: String(port) }, stdio: 'ignore' });
  t.after(() => p.kill());
  await s.until(() => true, 'sunucu açılması');
  return s;
}

module.exports = { runServer, wait };
