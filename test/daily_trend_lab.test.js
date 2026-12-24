const test = require('node:test');
const assert = require('node:assert');
const { computeTargets, toDaily } = require('../daily_trend_lab');
const { DAY, D0 } = require('./fake_market');

const near = (a, b, eps) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);

test('ağırlık sınırları: coin başı %25, toplam 2x', () => {
  const rows = (k) => Array.from({ length: 60 }, (_, i) => [D0 - (59 - i) * DAY, 0, 0, 0, 100 * Math.exp(0.001 * i + 0.0001 * Math.sin(i * k)), 0, 0, 1e8]);
  const m = new Map(Array.from({ length: 20 }, (_, i) => [`C${i}`, toDaily(rows(i + 1))]));
  const t = computeTargets(m, [...m.keys()], D0, true); near(t.reduce((a, x) => a + x.w, 0), 2, 1e-9); assert.ok(t.every((x) => x.w <= 0.25));
  assert.deepEqual(computeTargets(m, [...m.keys()], D0, false), []);
});
