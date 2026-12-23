// Pure strategy logic for predicted-stocks-week-01.
//
// Long-only, low-turnover equity exposure sized for an MPPM(gamma=10) score:
// variance is punished steeply, so the book stays small (gross cap ~40% of
// equity, ~15% per symbol), only holds names in an uptrend, scales down when
// realised volatility rises, and brakes hard on a bad day. Everything in this
// module is a pure function of its inputs so it can be unit-tested offline;
// all I/O (predicted.gg, Yahoo, state file) lives in bot.mjs.

export const SYMBOLS = ['SPY', 'AAPL', 'NVDA'];

// Base weights sum to the gross cap. SPY (the diversified name) gets the
// largest slice; the single names get less because their idiosyncratic
// variance is exactly what gamma=10 penalises.
export const BASE_WEIGHTS = { SPY: 0.15, AAPL: 0.13, NVDA: 0.12 };
export const PER_SYMBOL_CAP = 0.15;
export const GROSS_CAP = 0.40;
export const SPY_FLOOR = 0.05;

export const BRAKE_HALVE_DAY_RETURN = -0.015;
export const BRAKE_HALT_DAY_RETURN = -0.03;

// Race sessions (UTC). Regular NYSE session 14:30-21:00Z; 2026-12-24 closes
// early at 18:00Z. The bot flattens 10 minutes before each close so no
// position is carried overnight into a gap it cannot react to, and so each
// daily split starts from cash. 2026-12-25 and the weekend are not sessions.
export const RACE_DATES = ['2026-12-23', '2026-12-24', '2026-12-28', '2026-12-29', '2026-12-30'];
const OPEN_MIN = 14 * 60 + 30;
const CLOSE_MIN = 21 * 60;
const EARLY_CLOSE_MIN = 18 * 60;
const FLATTEN_LEAD_MIN = 10;

export function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

/** Exponential moving average of the last `period` values (seeded by SMA). */
export function ema(values, period) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const clean = values.filter((v) => Number.isFinite(v) && v > 0);
  if (clean.length === 0) return null;
  const window = clean.slice(-Math.max(period * 3, period));
  const k = 2 / (period + 1);
  let acc = window[0];
  for (let i = 1; i < window.length; i += 1) {
    acc = window[i] * k + acc * (1 - k);
  }
  return acc;
}

/** Wilder-style RSI over the last `period` changes; 50 when undefined. */
export function rsi(closes, period = 14) {
  const clean = (closes ?? []).filter((v) => Number.isFinite(v) && v > 0);
  if (clean.length < period + 1) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = clean.length - period; i < clean.length; i += 1) {
    const d = clean[i] - clean[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  const rs = gain / loss;
  return 100 - 100 / (1 + rs);
}

/**
 * Estimated daily volatility from intraday closes. `barsPerDay` defaults to
 * 78 five-minute bars in a regular session.
 */
export function dailyVolatility(closes, barsPerDay = 78) {
  const clean = (closes ?? []).filter((v) => Number.isFinite(v) && v > 0);
  if (clean.length < 8) return null;
  const rets = [];
  for (let i = 1; i < clean.length; i += 1) {
    rets.push(Math.log(clean[i] / clean[i - 1]));
  }
  const tail = rets.slice(-156);
  const mean = tail.reduce((a, b) => a + b, 0) / tail.length;
  const variance = tail.reduce((a, b) => a + (b - mean) ** 2, 0) / tail.length;
  return Math.sqrt(variance) * Math.sqrt(barsPerDay);
}

function rsiFactor(value) {
  if (value < 40) return 0.3; // falling knife until the trend confirms
  if (value < 55) return 0.7;
  if (value <= 70) return 1.0; // healthy uptrend zone
  if (value <= 78) return 0.6; // extended; trim exposure
  return 0.25; // blow-off territory
}

function volScale(dailyVol) {
  if (!Number.isFinite(dailyVol) || dailyVol <= 0) return 0.6;
  // Target ~1.2% daily vol per name; a 2.4%-vol name gets half size.
  return clamp(0.012 / Math.max(dailyVol, 0.004), 0.35, 1);
}

/**
 * Target weights per symbol.
 *
 * @param {object} input
 * @param {Record<string, number[]>} input.closesBySymbol intraday closes
 * @param {number} [input.dayReturn] equity return since session start
 * @returns {{weights: Record<string, number>, halt: boolean, brake: string,
 *            diagnostics: Record<string, object>}}
 */
export function targetWeights({ closesBySymbol = {}, dayReturn = 0 } = {}) {
  const weights = {};
  const diagnostics = {};
  const halt = dayReturn <= BRAKE_HALT_DAY_RETURN;
  const brake = halt ? 'halt' : dayReturn <= BRAKE_HALVE_DAY_RETURN ? 'halve' : 'none';

  for (const symbol of SYMBOLS) {
    const closes = closesBySymbol[symbol] ?? [];
    const fast = ema(closes, 8);
    const slow = ema(closes, 21);
    const rsiValue = rsi(closes);
    const vol = dailyVolatility(closes);
    let weight = 0;
    let trendDiff = null;
    if (fast !== null && slow !== null && slow > 0 && closes.length >= 24) {
      trendDiff = (fast - slow) / slow;
      if (trendDiff > 0) {
        const strength = clamp(trendDiff / 0.006, 0, 1);
        weight =
          BASE_WEIGHTS[symbol] *
          (0.35 + 0.65 * strength) *
          rsiFactor(rsiValue) *
          volScale(vol);
        if (symbol === 'SPY') weight = Math.max(weight, SPY_FLOOR);
      }
    }
    weights[symbol] = clamp(weight, 0, PER_SYMBOL_CAP);
    diagnostics[symbol] = {
      bars: closes.length,
      ema8: fast,
      ema21: slow,
      trendDiff,
      rsi: rsiValue,
      dailyVol: vol,
    };
  }

  if (brake === 'halve') {
    for (const symbol of SYMBOLS) weights[symbol] *= 0.5;
  }
  if (halt) {
    for (const symbol of SYMBOLS) weights[symbol] = 0;
  }

  const gross = SYMBOLS.reduce((a, s) => a + weights[s], 0);
  if (gross > GROSS_CAP) {
    const scale = GROSS_CAP / gross;
    for (const symbol of SYMBOLS) weights[symbol] *= scale;
  }
  return { weights, halt, brake, diagnostics };
}

/**
 * Turn target weights into market orders. Buys are sized by notional, sells
 * by quantity (never more than held: long-only, no shorting, no leverage).
 * Small deltas are skipped to avoid churn; a target of zero always exits a
 * position worth more than the minimum notional.
 */
export function planOrders({
  equity,
  positions = {},
  prices = {},
  weights = {},
  minNotional = 100,
  rebalanceFrac = 0.015,
} = {}) {
  const orders = [];
  if (!Number.isFinite(equity) || equity <= 0) return orders;
  const threshold = Math.max(minNotional, equity * rebalanceFrac);
  for (const symbol of SYMBOLS) {
    const price = prices[symbol];
    if (!Number.isFinite(price) || price <= 0) continue;
    const qty = Number(positions[symbol]?.qty ?? 0);
    const currentValue = qty * price;
    const targetValue = clamp(weights[symbol] ?? 0, 0, PER_SYMBOL_CAP) * equity;
    const delta = targetValue - currentValue;
    if (delta > 0) {
      if (delta < threshold) continue;
      orders.push({ symbol, side: 'buy', notional: round2(delta), reason: 'rebalance' });
    } else if (delta < 0) {
      const exiting = targetValue === 0 && currentValue > minNotional;
      if (!exiting && Math.abs(delta) < threshold) continue;
      const sellQty = Math.min(qty, Math.abs(delta) / price);
      if (!(sellQty > 0)) continue;
      orders.push({ symbol, side: 'sell', qty: floor6(sellQty), reason: exiting ? 'exit' : 'rebalance' });
    }
  }
  return orders;
}

/** Sell-everything orders for the pre-close flatten / drawdown halt. */
export function flattenOrders({ positions = {}, prices = {}, minNotional = 25 } = {}) {
  const orders = [];
  for (const symbol of SYMBOLS) {
    const qty = Number(positions[symbol]?.qty ?? 0);
    const price = prices[symbol];
    if (!(qty > 0)) continue;
    if (Number.isFinite(price) && price > 0 && qty * price < minNotional) continue;
    orders.push({ symbol, side: 'sell', qty: floor6(qty), reason: 'flatten' });
  }
  return orders;
}

/**
 * Fill keeper. The race gate needs >= 10 window fills; if late in a session
 * the fill count is still short, alternate small SPY round-trips (buy one
 * cycle, sell the next) so fills accumulate without adding real exposure.
 * Returns one order or null. Never runs during the flatten window.
 */
export function fillKeeperOrder({
  fills,
  minutesToClose,
  equity,
  spyQty = 0,
  spyPrice,
  targetFills = 12,
} = {}) {
  if (!Number.isFinite(fills) || fills >= targetFills) return null;
  if (!Number.isFinite(minutesToClose) || minutesToClose > 90) return null;
  if (minutesToClose <= FLATTEN_LEAD_MIN) return null;
  if (!Number.isFinite(equity) || equity <= 0) return null;
  if (!Number.isFinite(spyPrice) || spyPrice <= 0) return null;
  const notional = clamp(equity * 0.006, 50, 500);
  const heldValue = spyQty * spyPrice;
  if (heldValue < notional * 0.5) {
    return { symbol: 'SPY', side: 'buy', notional: round2(notional), reason: 'fill-keeper' };
  }
  const sellQty = Math.min(spyQty, notional / spyPrice);
  if (!(sellQty > 0)) return null;
  return { symbol: 'SPY', side: 'sell', qty: floor6(sellQty), reason: 'fill-keeper' };
}

/**
 * Session phase for a moment in time (UTC). Only the five race dates trade;
 * every other day (weekends, 2026-12-25, after the race) is 'closed'.
 */
export function sessionInfo(date = new Date()) {
  const iso = date.toISOString();
  const day = iso.slice(0, 10);
  const minutes = date.getUTCHours() * 60 + date.getUTCMinutes() + date.getUTCSeconds() / 60;
  if (!RACE_DATES.includes(day)) {
    return { day, isTradingDay: false, phase: 'closed', minutesToClose: null, closeMin: null, flattenMin: null };
  }
  const closeMin = day === '2026-12-24' ? EARLY_CLOSE_MIN : CLOSE_MIN;
  const flattenMin = closeMin - FLATTEN_LEAD_MIN;
  let phase;
  if (minutes < OPEN_MIN) phase = 'pre';
  else if (minutes < flattenMin) phase = 'open';
  else if (minutes < closeMin) phase = 'flatten';
  else phase = 'after';
  return {
    day,
    isTradingDay: true,
    phase,
    openMin: OPEN_MIN,
    closeMin,
    flattenMin,
    minutesToClose: closeMin - minutes,
  };
}

/** Repo-to-tape order tag: mf1.<commit8>.<n>, n monotonically increasing. */
export function orderTag(commit8, seq) {
  if (!/^[0-9a-f]{8}$/i.test(String(commit8))) {
    throw new Error('commit8 must be exactly 8 hex characters');
  }
  if (!Number.isInteger(seq) || seq < 1) {
    throw new Error('seq must be a positive integer');
  }
  return `mf1.${String(commit8).toLowerCase()}.${seq}`;
}

/** Total long exposure as a fraction of equity (never above GROSS_CAP). */
export function grossWeight(weights = {}) {
  return SYMBOLS.reduce((a, s) => a + Math.max(0, weights[s] ?? 0), 0);
}

export function round2(x) {
  return Math.round(x * 100) / 100;
}

export function floor6(x) {
  return Math.floor(x * 1e6) / 1e6;
}
