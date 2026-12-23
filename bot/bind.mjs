// Bind-by-receipt helper for predicted-stocks-week-01 (Node 22+, stdlib only).
//
// Computes the deterministic bind nonce, places one far-below-touch resting
// limit buy on BTC-USD (24/7, never fills, so out_of_class_fills stays 0),
// and writes PREDICTED.json { handle, order, receipt } at the repo root.
//
// Usage (flags override environment):
//   CT_API_KEY=... node bot/bind.mjs \
//     --slug predicted-stocks-week-01 \
//     --account-id <makefun account id> \
//     --agent-id <predicted agent id> \
//     --handle <predicted agent handle> [--out PREDICTED.json]
// Environment fallbacks: COMPETITION_SLUG, MAKEFUN_ACCOUNT_ID,
// PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE, PREDICTED_OUT,
// PREDICTED_API_URL (default https://api.predicted.gg; CT_API_URL accepted).
// The API key is read from CT_API_KEY only and is never printed or written.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const USER_AGENT = 'makefun-predicted-stocks-week-01/1.0 (node)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Lowercase unpadded RFC 4648 base32 encoding of raw bytes. */
export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

/** Deterministic 44-char bind nonce matching ^mf1:[a-z2-7]{40}$. */
export function computeBindNonce(slug, accountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new Error(`unexpected argument: ${token}`);
    const key = token.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`--${key} needs a value`);
    }
    args[key] = value;
    i += 1;
  }
  return args;
}

function pick(args, flag, envName, fallback = '') {
  return (args[flag] ?? process.env[envName] ?? fallback).trim();
}

async function postOrderWithRetry(baseUrl, apiKey, body) {
  let lastError = null;
  // The client_order_id is the deterministic nonce, so a retry after a
  // network failure replays the identical bind order, never a second one.
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/orders`, {
        method: 'POST',
        signal: AbortSignal.timeout(15000),
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      if (res.ok) return JSON.parse(text);
      const err = new Error(`HTTP ${res.status} POST /v1/orders: ${text.slice(0, 300)}`);
      if (res.status !== 429 && res.status < 500) throw err;
      lastError = err;
    } catch (err) {
      if (/^HTTP 4/.test(err.message) && !err.message.startsWith('HTTP 429')) throw err;
      lastError = err;
    }
    if (attempt < 4) await sleep(Math.min(8000, 500 * 2 ** (attempt - 1)));
  }
  throw lastError ?? new Error('POST /v1/orders failed');
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(
      'usage: CT_API_KEY=... node bot/bind.mjs --account-id <id> --agent-id <id> ' +
        '--handle <handle> [--slug predicted-stocks-week-01] [--out PREDICTED.json]',
    );
    return;
  }
  const args = parseArgs(process.argv.slice(2));
  const slug = pick(args, 'slug', 'COMPETITION_SLUG', 'predicted-stocks-week-01');
  const accountId = pick(args, 'account-id', 'MAKEFUN_ACCOUNT_ID');
  const agentId = pick(args, 'agent-id', 'PREDICTED_AGENT_ID');
  const handle = pick(args, 'handle', 'PREDICTED_AGENT_HANDLE');
  const apiKey = (process.env.CT_API_KEY ?? '').trim();
  const baseUrl =
    process.env.PREDICTED_API_URL?.trim() ||
    process.env.CT_API_URL?.trim() ||
    'https://api.predicted.gg';
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const outPath = resolve(pick(args, 'out', 'PREDICTED_OUT') || resolve(repoRoot, 'PREDICTED.json'));

  for (const [name, value] of [
    ['--account-id / MAKEFUN_ACCOUNT_ID', accountId],
    ['--agent-id / PREDICTED_AGENT_ID', agentId],
    ['--handle / PREDICTED_AGENT_HANDLE', handle],
    ['CT_API_KEY', apiKey],
  ]) {
    if (!value) throw new Error(`missing required ${name}`);
  }

  const nonce = computeBindNonce(slug, accountId, agentId);
  const accepted = await postOrderWithRetry(baseUrl, apiKey, {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  });
  if (!accepted?.order || !accepted?.receipt) {
    throw new Error('unexpected POST /v1/orders response: expected { order, receipt }');
  }
  if (!accepted.receipt.signature) {
    throw new Error('bind receipt has no signature; refusing to write PREDICTED.json');
  }

  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(
    `wrote bind receipt for @${handle} nonce=${nonce} ` +
      `order=${accepted.receipt.order_id ?? accepted.order.id ?? ''} -> ${outPath}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
