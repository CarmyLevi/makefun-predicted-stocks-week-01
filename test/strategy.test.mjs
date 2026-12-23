// Offline unit tests for the pure strategy + bind nonce. No network, no
// keys, deterministic output: `node test/strategy.test.mjs` prints one
// PASS/FAIL line per check and exits non-zero on any failure.

import assert from 'node:assert/strict';
import {
  GROSS_CAP,
  PER_SYMBOL_CAP,
  dailyVolatility,
  ema,
  fillKeeperOrder,
  flattenOrders,
  grossWeight,
  orderTag,
  planOrders,
  rsi,
  sessionInfo,
  targetWeights,
} from '../bot/strategy.mjs';
import { computeBindNonce, toLowerBase32 } from '../bot/bind.mjs';

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name}: ${err.message}`);
  }
}

const rising = Array.from({ length: 80 }, (_, i) => 100 * (1 + i * 0.001));
const falling = Array.from({ length: 80 }, (_, i) => 100 * (1 - i * 0.001));
const flat = Array.from({ length: 80 }, () => 100);
const choppy = Array.from({ length: 80 }, (_, i) => 100 + (i % 2 === 0 ? 2 : -2) + i * 0.05);

// --- indicators -----------------------------------------------------------
check('ema tracks a rising series above its start', () => {
  assert.ok(ema(rising, 8) > ema(rising, 21));
  assert.ok(ema(falling, 8) < ema(falling, 21));
  assert.equal(ema([], 8), null);
});

check('rsi is high on gains, low on losses, 50 when flat/short', () => {
  assert.ok(rsi(rising) > 90);
  assert.ok(rsi(falling) < 10);
  assert.equal(rsi(flat), 50);
  assert.equal(rsi([100, 101]), 50);
});

check('dailyVolatility is ~0 flat and positive when choppy', () => {
  assert.ok(dailyVolatility(flat) < 1e-9);
  assert.ok(dailyVolatility(choppy) > dailyVolatility(rising));
  assert.equal(dailyVolatility([100, 101]), null);
});

// --- target weights -------------------------------------------------------
check('uptrend gets long weight within caps', () => {
  const { weights, halt } = targetWeights({
    closesBySymbol: { SPY: rising, AAPL: rising, NVDA: rising },
  });
  assert.equal(halt, false);
  for (const s of ['SPY', 'AAPL', 'NVDA']) {
    assert.ok(weights[s] > 0, `${s} should be long`);
    assert.ok(weights[s] <= PER_SYMBOL_CAP + 1e-9, `${s} over per-symbol cap`);
  }
  const gross = weights.SPY + weights.AAPL + weights.NVDA;
  assert.ok(gross <= GROSS_CAP + 1e-9, `gross ${gross} over cap`);
});

check('downtrend and missing data stay flat (long-only)', () => {
  const { weights } = targetWeights({ closesBySymbol: { SPY: falling, AAPL: [], NVDA: falling } });
  assert.deepEqual(weights, { SPY: 0, AAPL: 0, NVDA: 0 });
});

check('SPY floor applies in a mild uptrend', () => {
  const mild = Array.from({ length: 80 }, (_, i) => 100 * (1 + i * 0.00005));
  const { weights } = targetWeights({ closesBySymbol: { SPY: mild } });
  assert.ok(weights.SPY >= 0.05 - 1e-9);
});

check('drawdown brake halves at -1.5% and halts at -3%', () => {
  const closes = { SPY: rising, AAPL: rising, NVDA: rising };
  const normal = targetWeights({ closesBySymbol: closes, dayReturn: 0 });
  const halved = targetWeights({ closesBySymbol: closes, dayReturn: -0.02 });
  const halted = targetWeights({ closesBySymbol: closes, dayReturn: -0.035 });
  assert.equal(halved.brake, 'halve');
  assert.ok(Math.abs(halved.weights.SPY - normal.weights.SPY / 2) < 1e-9);
  assert.equal(halted.halt, true);
  assert.deepEqual(halted.weights, { SPY: 0, AAPL: 0, NVDA: 0 });
});

check('higher volatility earns a smaller weight', () => {
  const calm = targetWeights({ closesBySymbol: { NVDA: rising } });
  const wild = targetWeights({ closesBySymbol: { NVDA: choppy } });
  assert.ok(wild.weights.NVDA < calm.weights.NVDA);
});

// --- order planning -------------------------------------------------------
check('planOrders buys the delta by notional', () => {
  const orders = planOrders({
    equity: 100000,
    positions: {},
    prices: { SPY: 500, AAPL: 200, NVDA: 100 },
    weights: { SPY: 0.1, AAPL: 0, NVDA: 0 },
  });
  assert.deepEqual(orders, [{ symbol: 'SPY', side: 'buy', notional: 10000, reason: 'rebalance' }]);
});

check('planOrders skips churn-sized deltas', () => {
  const orders = planOrders({
    equity: 100000,
    positions: { SPY: { qty: 20 } },
    prices: { SPY: 500 },
    weights: { SPY: 0.105 },
  });
  assert.deepEqual(orders, []);
});

check('planOrders exits fully on zero target, sells by qty, never oversells', () => {
  const orders = planOrders({
    equity: 100000,
    positions: { SPY: { qty: 20 }, AAPL: { qty: 5 } },
    prices: { SPY: 500, AAPL: 200 },
    weights: { SPY: 0, AAPL: 0 },
  });
  assert.deepEqual(orders, [
    { symbol: 'SPY', side: 'sell', qty: 20, reason: 'exit' },
    { symbol: 'AAPL', side: 'sell', qty: 5, reason: 'exit' },
  ]);
});

check('flattenOrders sells every held symbol above dust', () => {
  const orders = flattenOrders({
    positions: { SPY: { qty: 10 }, AAPL: { qty: 0 }, NVDA: { qty: 0.001 } },
    prices: { SPY: 500, AAPL: 200, NVDA: 100 },
  });
  assert.deepEqual(orders, [{ symbol: 'SPY', side: 'sell', qty: 10, reason: 'flatten' }]);
});

// --- fill keeper ----------------------------------------------------------
check('fill keeper alternates small SPY round-trips only when short and late', () => {
  const buy = fillKeeperOrder({ fills: 3, minutesToClose: 60, equity: 100000, spyQty: 0, spyPrice: 500 });
  assert.equal(buy.side, 'buy');
  assert.equal(buy.reason, 'fill-keeper');
  const sell = fillKeeperOrder({ fills: 3, minutesToClose: 60, equity: 100000, spyQty: 2, spyPrice: 500 });
  assert.equal(sell.side, 'sell');
  assert.equal(fillKeeperOrder({ fills: 12, minutesToClose: 60, equity: 100000, spyPrice: 500 }), null);
  assert.equal(fillKeeperOrder({ fills: 3, minutesToClose: 200, equity: 100000, spyPrice: 500 }), null);
  assert.equal(fillKeeperOrder({ fills: 3, minutesToClose: 5, equity: 100000, spyPrice: 500 }), null);
});

// --- session guard --------------------------------------------------------
check('session guard: regular day open/flatten/after', () => {
  assert.equal(sessionInfo(new Date('2026-12-23T14:29:00Z')).phase, 'pre');
  assert.equal(sessionInfo(new Date('2026-12-23T14:30:00Z')).phase, 'open');
  assert.equal(sessionInfo(new Date('2026-12-23T20:49:00Z')).phase, 'open');
  assert.equal(sessionInfo(new Date('2026-12-23T20:50:00Z')).phase, 'flatten');
  assert.equal(sessionInfo(new Date('2026-12-23T21:00:00Z')).phase, 'after');
});

check('session guard: Dec 24 early close flattens 17:50Z', () => {
  assert.equal(sessionInfo(new Date('2026-12-24T17:49:00Z')).phase, 'open');
  assert.equal(sessionInfo(new Date('2026-12-24T17:50:00Z')).phase, 'flatten');
  assert.equal(sessionInfo(new Date('2026-12-24T18:00:00Z')).phase, 'after');
});

check('session guard: Dec 25, weekend and post-race are closed', () => {
  assert.equal(sessionInfo(new Date('2026-12-25T16:00:00Z')).phase, 'closed');
  assert.equal(sessionInfo(new Date('2026-12-26T16:00:00Z')).phase, 'closed');
  assert.equal(sessionInfo(new Date('2026-12-27T16:00:00Z')).phase, 'closed');
  assert.equal(sessionInfo(new Date('2026-12-31T16:00:00Z')).phase, 'closed');
  assert.equal(sessionInfo(new Date('2026-12-28T16:00:00Z')).phase, 'open');
  assert.equal(sessionInfo(new Date('2026-12-30T16:00:00Z')).phase, 'open');
});

// --- tagging + bind nonce -------------------------------------------------
check('orderTag formats mf1.<commit8>.<n> and rejects bad input', () => {
  assert.equal(orderTag('ABCDEF12', 7), 'mf1.abcdef12.7');
  assert.throws(() => orderTag('xyz', 1));
  assert.throws(() => orderTag('abcdef12', 0));
  assert.throws(() => orderTag('abcdef12', 1.5));
});

check('bind nonce matches ^mf1:[a-z2-7]{40}$ and is deterministic', () => {
  const a = computeBindNonce('predicted-stocks-week-01', 'acct_1', 'agt_1');
  const b = computeBindNonce('predicted-stocks-week-01', 'acct_1', 'agt_1');
  const c = computeBindNonce('predicted-stocks-week-01', 'acct_1', 'agt_2');
  assert.match(a, /^mf1:[a-z2-7]{40}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
});

check('base32 encoder matches RFC 4648 vectors (lowercase, unpadded)', () => {
  assert.equal(toLowerBase32(Buffer.from('f')), 'my');
  assert.equal(toLowerBase32(Buffer.from('fo')), 'mzxq');
  assert.equal(toLowerBase32(Buffer.from('foo')), 'mzxw6');
  assert.equal(toLowerBase32(Buffer.from('foob')), 'mzxw6yq');
  assert.equal(toLowerBase32(Buffer.from('fooba')), 'mzxw6ytb');
  assert.equal(toLowerBase32(Buffer.from('foobar')), 'mzxw6ytboi');
});

check('grossWeight sums long weights and ignores negatives/missing', () => {
  assert.ok(Math.abs(grossWeight({ SPY: 0.15, AAPL: 0.13, NVDA: 0.12 }) - 0.4) < 1e-9);
  assert.equal(grossWeight({ SPY: -0.1 }), 0);
  assert.equal(grossWeight(), 0);
});

check('fill keeper notional is clamped to $50..$500', () => {
  const small = fillKeeperOrder({ fills: 0, minutesToClose: 30, equity: 1000, spyQty: 0, spyPrice: 500 });
  const large = fillKeeperOrder({ fills: 0, minutesToClose: 30, equity: 1000000, spyQty: 0, spyPrice: 500 });
  assert.equal(small.notional, 50);
  assert.equal(large.notional, 500);
});

console.log(`RESULT ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
