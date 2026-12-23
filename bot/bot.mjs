// Live bot for predicted-stocks-week-01 (Node 22+, standard library only).
//
// Runs on the entrant's own machine against predicted.gg paper markets.
// One cycle: read account + positions, fetch intraday closes from Yahoo
// (query1, falling back to query2), compute target weights with the pure
// strategy in strategy.mjs, and place tagged market orders for the deltas.
//
// Reliability rules learned the hard way in earlier predicted races:
//   - every HTTP call retries with backoff and a timeout; one failed fetch
//     never kills the cycle, and a failed symbol never blocks the others;
//   - a browser-like User-Agent goes on every request (the API 403s without);
//   - the order sequence number is persisted to the state file BEFORE each
//     POST, so a crash can never cause a client_order_id to be reused;
//   - a successful cycle always logs "cycle equity=..." so an operator (or a
//     cron log) can tell a live bot from a silently dead one.
//
// Environment:
//   CT_API_KEY          predicted.gg agent key (required unless DRY_RUN=1)
//   PREDICTED_API_URL   API base (default https://api.predicted.gg;
//                       CT_API_URL also accepted)
//   RACE_COMMIT8        first 8 hex chars of the submitted commit SHA
//                       (required unless DRY_RUN=1)
//   BOT_STATE_FILE      state JSON path (default ./bot-state.json)
//   DRY_RUN=1           compute and log orders, place none
//   ONCE=1              run one cycle and exit (cron-friendly)
//   POLL_INTERVAL_SEC   loop interval when not ONCE (default 600)
//   BOT_NOW_ISO         test-only clock override for the session guard;
//                       never set it for live trading

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SYMBOLS,
  fillKeeperOrder,
  flattenOrders,
  grossWeight,
  orderTag,
  planOrders,
  sessionInfo,
  targetWeights,
} from './strategy.mjs';

const USER_AGENT = 'makefun-predicted-stocks-week-01/1.0 (node)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

/**
 * fetch + JSON with retries. Retries network errors, timeouts, 429 and 5xx
 * with exponential backoff; other 4xx are returned as errors immediately
 * (retrying a malformed order only burns the tagged-order ratio).
 */
async function fetchJsonRetry(url, init = {}, { attempts = 5, timeoutMs = 15000, label = url } = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          accept: 'application/json',
          'user-agent': USER_AGENT,
          ...(init.headers ?? {}),
        },
      });
      const text = await res.text();
      if (res.ok) {
        return text ? JSON.parse(text) : {};
      }
      const err = new Error(`HTTP ${res.status} ${label}: ${text.slice(0, 300)}`);
      if (res.status !== 429 && res.status < 500) throw err;
      lastError = err;
    } catch (err) {
      if (/^HTTP 4/.test(err.message) && !err.message.startsWith('HTTP 429')) throw err;
      lastError = err;
    }
    if (attempt < attempts) {
      const backoff = Math.min(8000, 500 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
      log(`retry ${attempt}/${attempts - 1} ${label} after ${backoff}ms (${lastError.message})`);
      await sleep(backoff);
    }
  }
  throw lastError ?? new Error(`fetch failed: ${label}`);
}

function predictedApi(cfg) {
  const base = cfg.baseUrl.replace(/\/+$/, '');
  const headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${cfg.apiKey}`,
  };
  return {
    account: () => fetchJsonRetry(`${base}/v1/account`, { headers }, { label: 'GET /v1/account' }),
    positions: () => fetchJsonRetry(`${base}/v1/positions`, { headers }, { label: 'GET /v1/positions' }),
    orders: () => fetchJsonRetry(`${base}/v1/orders`, { headers }, { label: 'GET /v1/orders', attempts: 2 }),
    placeOrder: (body) =>
      fetchJsonRetry(
        `${base}/v1/orders`,
        { method: 'POST', headers, body: JSON.stringify(body) },
        { label: 'POST /v1/orders', attempts: 3 },
      ),
  };
}

/** Intraday closes from Yahoo Finance chart API; query1 then query2. */
async function fetchCloses(symbol) {
  const path = `/v8/finance/chart/${encodeURIComponent(symbol)}?interval=5m&range=5d`;
  let lastError = null;
  for (const host of ['query1.finance.yahoo.com', 'query2.finance.yahoo.com']) {
    try {
      const doc = await fetchJsonRetry(`https://${host}${path}`, {}, {
        attempts: 3,
        label: `yahoo ${host} ${symbol}`,
      });
      const result = doc?.chart?.result?.[0];
      const closes = (result?.indicators?.quote?.[0]?.close ?? []).filter(
        (v) => Number.isFinite(v) && v > 0,
      );
      const last = result?.meta?.regularMarketPrice;
      if (Number.isFinite(last) && last > 0 && closes[closes.length - 1] !== last) {
        closes.push(last);
      }
      if (closes.length >= 24) return closes;
      lastError = new Error(`yahoo ${symbol}: only ${closes.length} usable closes`);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error(`yahoo ${symbol}: no data`);
}

function loadState(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return {
      seq: Number.isInteger(parsed.seq) ? parsed.seq : 0,
      accepted: Number.isInteger(parsed.accepted) ? parsed.accepted : 0,
      dayKey: typeof parsed.dayKey === 'string' ? parsed.dayKey : null,
      dayStartEquity: Number.isFinite(parsed.dayStartEquity) ? parsed.dayStartEquity : null,
    };
  } catch {
    return { seq: 0, accepted: 0, dayKey: null, dayStartEquity: null };
  }
}

function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

/** Count filled orders if the API lists them; fall back to accepted count. */
async function countFills(api, state) {
  try {
    const doc = await api.orders();
    const items = doc?.items ?? doc?.orders ?? (Array.isArray(doc) ? doc : null);
    if (Array.isArray(items)) {
      return items.filter(
        (o) =>
          String(o?.status ?? '').toLowerCase() === 'filled' ||
          Number(o?.filled_qty ?? o?.filledQty ?? 0) > 0,
      ).length;
    }
  } catch (err) {
    log(`fill count unavailable (${err.message}); using accepted=${state.accepted}`);
  }
  return state.accepted;
}

async function placeOrders(cfg, api, state, orders) {
  let placed = 0;
  for (const order of orders) {
    const body = {
      symbol: order.symbol,
      asset_class: 'stock',
      side: order.side,
      type: 'market',
      time_in_force: 'day',
    };
    if (order.side === 'buy') body.notional = Number(order.notional).toFixed(2);
    else body.qty = Number(order.qty).toFixed(6);

    if (cfg.dryRun) {
      log(`dry-run would place ${order.side} ${order.symbol} ` +
        `${body.notional ? `$${body.notional}` : body.qty} (${order.reason})`);
      continue;
    }

    // Persist the sequence number BEFORE posting: if the process dies after
    // the POST lands, the next run still moves on to a fresh tag.
    state.seq += 1;
    saveState(cfg.stateFile, state);
    body.client_order_id = orderTag(cfg.commit8, state.seq);
    try {
      const accepted = await api.placeOrder(body);
      state.accepted += 1;
      saveState(cfg.stateFile, state);
      placed += 1;
      const status = accepted?.order?.status ?? 'accepted';
      const orderId = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
      log(`placed ${order.side} ${order.symbol} ` +
        `${body.notional ? `$${body.notional}` : body.qty} tag=${body.client_order_id} ` +
        `order=${orderId} status=${status} (${order.reason})`);
    } catch (err) {
      // The tag is burned either way; never reuse it.
      log(`order failed ${order.side} ${order.symbol} tag=${body.client_order_id}: ${err.message}`);
    }
  }
  return placed;
}

async function runCycle(cfg, api, state) {
  const session = sessionInfo(cfg.nowOverride ? new Date(cfg.nowOverride) : new Date());

  let equity = 100000;
  let positions = {};
  if (cfg.apiKey) {
    const [account, posDoc] = await Promise.all([api.account(), api.positions()]);
    equity = Number(
      account?.equity ?? account?.account?.equity ?? account?.cash ?? account?.account?.cash ?? NaN,
    );
    if (!Number.isFinite(equity) || equity <= 0) {
      throw new Error('account equity unavailable or non-positive');
    }
    for (const p of posDoc?.items ?? []) {
      positions[String(p.symbol)] = {
        qty: Number(p.qty ?? 0),
        markPrice: p.mark_price != null ? Number(p.mark_price) : null,
      };
    }
  } else {
    log('dry-run without CT_API_KEY: synthetic equity=100000, flat book');
  }

  if (state.dayKey !== session.day) {
    state.dayKey = session.day;
    state.dayStartEquity = equity;
    saveState(cfg.stateFile, state);
  }
  const dayReturn = state.dayStartEquity > 0 ? equity / state.dayStartEquity - 1 : 0;

  if (session.phase !== 'open' && session.phase !== 'flatten') {
    log(`cycle equity=${equity.toFixed(2)} phase=${session.phase} day=${session.day} orders=0 (outside session)`);
    return;
  }

  // Prices per symbol; one symbol failing must not block the rest.
  const closesBySymbol = {};
  const prices = {};
  await Promise.all(
    SYMBOLS.map(async (symbol) => {
      try {
        const closes = await fetchCloses(symbol);
        closesBySymbol[symbol] = closes;
        prices[symbol] = closes[closes.length - 1];
      } catch (err) {
        log(`price fetch failed ${symbol}: ${err.message}`);
        const mark = positions[symbol]?.markPrice;
        if (Number.isFinite(mark) && mark > 0) prices[symbol] = mark;
      }
    }),
  );

  let orders;
  let note;
  if (session.phase === 'flatten') {
    orders = flattenOrders({ positions, prices });
    note = 'flatten-before-close';
  } else {
    const { weights, halt, brake } = targetWeights({ closesBySymbol, dayReturn });
    if (halt) {
      orders = flattenOrders({ positions, prices });
      note = `drawdown-halt dayReturn=${(dayReturn * 100).toFixed(2)}%`;
    } else {
      orders = planOrders({ equity, positions, prices, weights });
      note =
        `brake=${brake} targetGross=${(grossWeight(weights) * 100).toFixed(1)}% ` +
        `weights=${SYMBOLS.map((s) => `${s}:${(weights[s] * 100).toFixed(1)}%`).join(',')}`;
      if (orders.length === 0 && cfg.apiKey) {
        const fills = await countFills(api, state);
        const keeper = fillKeeperOrder({
          fills,
          minutesToClose: session.minutesToClose,
          equity,
          spyQty: positions.SPY?.qty ?? 0,
          spyPrice: prices.SPY,
        });
        if (keeper) {
          orders = [keeper];
          note += ` fill-keeper fills=${fills}`;
        }
      }
    }
  }

  const placed = await placeOrders(cfg, api, state, orders);
  const gross = SYMBOLS.reduce(
    (a, s) => a + Math.abs((positions[s]?.qty ?? 0) * (prices[s] ?? 0)),
    0,
  );
  log(
    `cycle equity=${equity.toFixed(2)} phase=${session.phase} day=${session.day} ` +
      `orders=${placed}/${orders.length} gross=${(gross / equity * 100).toFixed(1)}% ` +
      `dayReturn=${(dayReturn * 100).toFixed(2)}% ${note}`,
  );
}

function loadConfig() {
  const dryRun = process.env.DRY_RUN === '1';
  const apiKey = process.env.CT_API_KEY?.trim() || '';
  if (!apiKey && !dryRun) throw new Error('CT_API_KEY is required (or set DRY_RUN=1)');
  const commit8 = (process.env.RACE_COMMIT8?.trim() || (dryRun ? 'deadbeef' : '')).toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit SHA');
  }
  return {
    dryRun,
    apiKey,
    commit8,
    baseUrl:
      process.env.PREDICTED_API_URL?.trim() ||
      process.env.CT_API_URL?.trim() ||
      'https://api.predicted.gg',
    stateFile: resolve(process.env.BOT_STATE_FILE?.trim() || 'bot-state.json'),
    once: process.env.ONCE === '1',
    nowOverride: process.env.BOT_NOW_ISO?.trim() || '',
    pollSec: Math.max(60, Number(process.env.POLL_INTERVAL_SEC ?? '600') || 600),
  };
}

async function main() {
  const cfg = loadConfig();
  const api = predictedApi(cfg);
  const state = loadState(cfg.stateFile);
  log(
    `starting predicted-stocks-week-01 bot dryRun=${cfg.dryRun} once=${cfg.once} ` +
      `commit8=${cfg.commit8} seq=${state.seq} symbols=${SYMBOLS.join(',')}`,
  );
  for (;;) {
    try {
      await runCycle(cfg, api, state);
    } catch (err) {
      log(`cycle error: ${err.message}`);
      if (cfg.once) process.exitCode = 1;
    }
    if (cfg.once) break;
    await sleep(cfg.pollSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
