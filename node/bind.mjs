// Bind-by-receipt for predicted-perps-week-01 (Node 22, zero dependencies).
// Places one resting BTC-USD limit buy (qty 0.0001, limit_price 1, gtc,
// asset_class crypto) carrying the deterministic mf1: nonce; it never fills.
// Writes { handle, order, receipt } to PREDICTED.json at the repo root.
//
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE
// Optional: PREDICTED_API_URL / CT_API_URL, COMPETITION_SLUG, PREDICTED_OUT.
// Fallbacks: api key / handle may come from node/config.json (apiKeyFile, handle).

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

function toLowerBase32(bytes) {
  let out = '', buffer = 0, bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b; bits += 8;
    while (bits >= 5) { bits -= 5; out += B32[(buffer >>> bits) & 31]; }
  }
  if (bits > 0) out += B32[(buffer << (5 - bits)) & 31];
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const digest = createHash('sha256')
    .update(`makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function config() {
  try { return JSON.parse(readFileSync(join(HERE, 'config.json'), 'utf8')); } catch { return {}; }
}
function apiKey(cfg) {
  if (process.env.CT_API_KEY?.trim()) return process.env.CT_API_KEY.trim();
  if (cfg.apiKeyFile) {
    try {
      const raw = readFileSync(resolve(cfg.apiKeyFile.replace(/^~(?=\/)/, process.env.HOME || '~')), 'utf8').trim();
      return raw.startsWith('{') ? (JSON.parse(raw).api_key || '') : raw.split(/\s+/)[0];
    } catch { return ''; }
  }
  return '';
}
function required(name, fallback) {
  const v = process.env[name]?.trim() || fallback;
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

async function main() {
  const cfg = config();
  const baseUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || cfg.apiUrl || 'https://api.predicted.gg').replace(/\/+$/, '');
  const key = required('CT_API_KEY', apiKey(cfg));
  const accountId = required('MAKEFUN_ACCOUNT_ID');
  const agentId = required('PREDICTED_AGENT_ID');
  const handle = required('PREDICTED_AGENT_HANDLE', cfg.handle);
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-perps-week-01';
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || join(HERE, '..', 'PREDICTED.json'));

  const nonce = computeBindNonce(slug, accountId, agentId);
  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(30000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(orderRequest),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${body.slice(0, 400)}`);
  const accepted = JSON.parse(body);
  if (!accepted?.order || !accepted?.receipt) throw new Error('Unexpected response: expected { order, receipt }');
  writeFileSync(outPath, JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2) + '\n');
  console.log(`Wrote bind receipt for @${handle} (${nonce}, order ${accepted.receipt.order_id}) to ${outPath}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
