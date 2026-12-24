/**
 * Eski Render adresi: aynı bot orada da çalışıyor ve asıl sitenin bulut yedeğine yazıyordu (25.12.2026'da durduruldu).
 * Bu adreste motor, yedek ve bildirim hiç başlamaz; açan kişi asıl siteye yönlendirilir.
 */
const http = require('http');

const OLD_HOST = 'moonshot-cloud-bot-cx9l.onrender.com';
const MAIN_URL = 'https://moonshot-cloud-bot.onrender.com/';

/** Render, sunucunun kendi adresini bu değişkenlerle verir */
function isOldAddress(env) {
  return env.RENDER_EXTERNAL_HOSTNAME === OLD_HOST || String(env.RENDER_EXTERNAL_URL || '').includes(`//${OLD_HOST}`);
}

function serveRedirect(port) {
  http.createServer((req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/ping') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
    if (path.startsWith('/api/')) { res.writeHead(410, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, stopped: true, url: MAIN_URL })); }
    res.writeHead(302, { Location: MAIN_URL }); res.end();
  }).listen(port, () => console.log(`Bu adres durduruldu; ziyaretçiler ${MAIN_URL} adresine yönlendiriliyor.`));
}

module.exports = { isOldAddress, serveRedirect };
