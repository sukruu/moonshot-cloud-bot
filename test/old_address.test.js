const test = require('node:test');
const assert = require('node:assert');
const { runServer, wait } = require('./run_server');

const OLD = 'moonshot-cloud-bot-cx9l.onrender.com', MAIN = 'moonshot-cloud-bot.onrender.com';
const gist = () => ({ version: 'V12.0', balance: 132.38, initialBalance: 100, activePositions: [], dailyArchive: {}, history: [] });

for (const env of [{ RENDER_EXTERNAL_HOSTNAME: OLD }, { RENDER_EXTERNAL_URL: `https://${OLD}` }]) {
  test(`eski adreste (${Object.keys(env)[0]}) motor çalışmaz, yedeğe dokunulmaz, ziyaretçi asıl siteye gider`, async (t) => {
    const s = await runServer(t, { gist: gist(), env });
    await wait(3000); // 50 kat hızda 2,5 dakika
    assert.deepEqual(s.gist(), gist(), 'yedek değişmez');
    assert.throws(() => s.sent(), /ENOENT/, 'bildirim gitmez');
    const page = await fetch(s.url + '/', { redirect: 'manual' });
    assert.equal(page.status, 302); assert.equal(page.headers.get('location'), `https://${MAIN}/`);
    const api = await fetch(s.url + '/api/status');
    assert.equal(api.status, 410); assert.deepEqual(await api.json(), { ok: false, stopped: true, url: `https://${MAIN}/` });
    assert.equal((await s.post('/api/reset-balance?amount=100')).status, 410);
    assert.equal((await fetch(s.url + '/ping')).status, 200);
  });
}

test('asıl adreste motor her zamanki gibi çalışır ve yedek alır', async (t) => {
  const s = await runServer(t, { gist: gist(), env: { RENDER_EXTERNAL_HOSTNAME: MAIN, RENDER_EXTERNAL_URL: `https://${MAIN}` } });
  await s.until((x) => x.engine.positions.length === 18, 'motorun çalışması');
  await s.until(() => s.gist().mainEngine?.positions.length === 18, 'yedeğin yazılması');
});
