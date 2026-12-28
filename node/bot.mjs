// Live crypto perpetuals bot for predicted-perps-week-01 (Node 22, zero dependencies).
// Trades USD perpetuals only (BTC/ETH/SOL-PERP.HYPERLIQUID, asset_class "crypto").
// Long or short, tiny size (~5% equity per position, max 3 concurrent, gross ~15%),
// so effective leverage stays far below the 5x cap and liquidation risk is negligible.
// Scoring is MPPM gamma=10: steady risk-adjusted return beats variance, hence small
// sizes, tight stops, and no averaging down. Funding accrues hourly, so positions
// are rotated rather than held indefinitely.
//
// Config: node/config.json { apiUrl, apiKeyFile, handle, commit8, symbols, pollSec }.
// Env overrides: PREDICTED_API_URL / CT_API_URL, CT_API_KEY, RACE_COMMIT8.
// Usage: node bot.mjs [--dry-run] [--once]

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DRY = process.argv.includes('--dry-run');
const ONCE = DRY || process.argv.includes('--once');
const STATE_PATH = join(HERE, 'state.json');
const LOG_PATH = join(HERE, 'bot.log');

const POS_FRAC = 0.05;        // ~5% equity per position
const ROTATE_FRAC = 0.03;     // smaller size for rotation fills
const MAX_CONCURRENT = 3;
const TAKE_PROFIT = 0.02;     // +2%
const STOP_LOSS = -0.012;     // -1.2%
const MAX_HOLD_MS = 12 * 3600e3;   // rotate out after 12h -> plenty of fills in a week
const IDLE_ROTATE_MS = 8 * 3600e3; // if flat/idle this long, take a small trend trade
const SIGNAL_MIN = 0.0015;    // EMA gap needed to open

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try { appendFileSync(LOG_PATH, line + '\n'); } catch { /* log file is best-effort */ }
}

function loadConfig() {
  let cfg = {};
  try { cfg = JSON.parse(readFileSync(join(HERE, 'config.json'), 'utf8')); } catch { /* defaults */ }
  cfg.apiUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || cfg.apiUrl || 'https://api.predicted.gg').replace(/\/+$/, '');
  cfg.commit8 = (process.env.RACE_COMMIT8 || cfg.commit8 || '00000000').toLowerCase();
  cfg.symbols = cfg.symbols?.length ? cfg.symbols
    : ['BTC-PERP.HYPERLIQUID', 'ETH-PERP.HYPERLIQUID', 'SOL-PERP.HYPERLIQUID'];
  cfg.pollSec = Math.max(15, Number(cfg.pollSec) || 60);
  cfg.handle = cfg.handle || '';
  return cfg;
}

function loadApiKey(cfg) {
  if (process.env.CT_API_KEY?.trim()) return process.env.CT_API_KEY.trim();
  if (cfg.apiKeyFile) {
    try {
      const raw = readFileSync(resolve(cfg.apiKeyFile.replace(/^~(?=\/)/, process.env.HOME || '~')), 'utf8').trim();
      if (raw.startsWith('{')) {
        const j = JSON.parse(raw);
        return j.api_key || j.apiKey || j.key || j.CT_API_KEY || '';
      }
      return raw.split(/\s+/)[0];
    } catch { return ''; }
  }
  return '';
}

function loadState() {
  try { return { counter: 0, lastOrderAt: 0, openedAt: {}, ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) }; }
  catch { return { counter: 0, lastOrderAt: 0, openedAt: {} }; }
}
function saveState(s) { try { writeFileSync(STATE_PATH, JSON.stringify(s, null, 2) + '\n'); } catch (e) { log(`state save failed: ${e.message}`); } }

async function fetchJson(url, init = {}, timeoutMs = 15000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers || {}) } });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}: ${body.slice(0, 200)}`);
  return JSON.parse(body);
}
const api = (cfg, key, path, init = {}) =>
  fetchJson(cfg.apiUrl + path, { ...init, headers: { authorization: `Bearer ${key}` } }, 30000);

// ---- external free price feed: Binance public klines (no key) ----
const BINANCE = { BTC: 'BTCUSDT', ETH: 'ETHUSDT', SOL: 'SOLUSDT' };
async function klines(symbol) {
  const base = symbol.split('-')[0];
  const pair = BINANCE[base];
  if (!pair) return null;
  // Public market-data mirror first (api.binance.com geo-blocks some regions),
  // then the main host, then Coinbase Exchange candles as a last resort.
  for (const host of ['https://data-api.binance.vision', 'https://api.binance.com']) {
    try {
      const rows = await fetchJson(`${host}/api/v3/klines?symbol=${pair}&interval=15m&limit=80`);
      const closes = rows.map((r) => Number(r[4])).filter((n) => n > 0);
      if (closes.length >= 30) return closes;
    } catch { /* try next source */ }
  }
  const rows = await fetchJson(`https://api.exchange.coinbase.com/products/${base}-USD/candles?granularity=900`);
  const closes = rows.slice(0, 80).reverse().map((r) => Number(r[4])).filter((n) => n > 0);
  return closes.length >= 30 ? closes : null;
}
async function hyperliquidMids(symbols) {
  const mids = await fetchJson('https://api.hyperliquid.xyz/info',
    { method: 'POST', body: JSON.stringify({ type: 'allMids' }) });
  const out = {};
  for (const s of symbols) { const v = Number(mids[s.split('-')[0]]); if (v > 0) out[s] = v; }
  return out;
}

function ema(xs, period) {
  const k = 2 / (period + 1);
  let e = xs[0];
  for (const x of xs.slice(1)) e = x * k + e * (1 - k);
  return e;
}
function rsi(xs, period = 14) {
  let gain = 0, loss = 0;
  for (let i = xs.length - period; i < xs.length; i++) {
    const d = xs[i] - xs[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}
// Trend/momentum score: EMA9 vs EMA26 gap, confirmed by 3h return, damped at RSI extremes.
function signal(closes) {
  const price = closes[closes.length - 1];
  const gap = (ema(closes, 9) - ema(closes, 26)) / price;
  const ret3h = price / closes[closes.length - 13] - 1;
  const r = rsi(closes);
  let score = gap * 0.7 + ret3h * 0.3;
  if (r > 72 && score > 0) score *= 0.4;   // overbought: do not chase longs
  if (r < 28 && score < 0) score *= 0.4;   // oversold: do not chase shorts
  return { price, gap, ret3h, rsi: r, score };
}

function normPositions(items) {
  const map = new Map();
  for (const p of items || []) {
    let qty = Number(p.qty ?? p.quantity ?? 0);
    const side = String(p.side || '').toLowerCase();
    if (side === 'short' && qty > 0) qty = -qty;
    if (!qty) continue;
    map.set(String(p.symbol), {
      qty, qtyText: String(Math.abs(qty)),
      // avg_cost is the per-unit entry price used for TP/SL.
      avgCost: Number(p.avg_cost ?? p.average_cost ?? p.entry_price ?? 0),
      mark: Number(p.mark_price ?? p.current_price ?? 0),
    });
  }
  return map;
}

async function placeOrder(cfg, key, state, order, why) {
  state.counter += 1;
  order.client_order_id = `mf1.${cfg.commit8}.${state.counter}`;
  state.lastOrderAt = Date.now();
  saveState(state); // persist counter before sending so ids are never reused
  log(`order ${why}: ${JSON.stringify(order)}`);
  if (DRY) { log(`dry-run planned order: ${order.side} ${order.notional ? '$' + order.notional : order.qty} ${order.symbol} id=${order.client_order_id}`); return true; }
  try {
    const r = await api(cfg, key, '/v1/orders', { method: 'POST', body: JSON.stringify(order) });
    log(`accepted ${order.client_order_id} status=${r.order?.status ?? 'accepted'} order=${r.receipt?.order_id ?? r.order?.id ?? ''}`);
    return true;
  } catch (e) {
    log(`order refused ${order.client_order_id}: ${e.message}`);
    return false;
  }
}
const marketOrder = (symbol, side, extra) => ({
  symbol, asset_class: 'crypto', side, type: 'market', time_in_force: 'gtc', ...extra,
});

async function tick(cfg, key, state) {
  let equity = 0, positions = new Map();
  if (key) {
    try {
      const [account, posList] = await Promise.all([
        api(cfg, key, '/v1/account'), api(cfg, key, '/v1/positions')]);
      equity = Number(account.equity ?? account.balance ?? account.cash ?? 0);
      positions = normPositions(posList.items ?? posList.positions ?? posList);
    } catch (e) { log(`account/positions failed, tick skipped: ${e.message}`); if (!DRY) return; }
  }
  if (!(equity > 0)) {
    if (!DRY) { log('equity unavailable, tick skipped'); return; }
    equity = 10000; log('dry-run: no account read, assuming equity 10000 for sizing only');
  }

  // Prices/signals per symbol; fall back to mids, then to position marks (manage-only).
  const sigs = {};
  for (const symbol of cfg.symbols) {
    try {
      const closes = await klines(symbol);
      if (closes) { sigs[symbol] = signal(closes); continue; }
    } catch (e) { log(`${symbol} Binance feed failed: ${e.message}`); }
  }
  if (Object.keys(sigs).length < cfg.symbols.length) {
    try {
      const mids = await hyperliquidMids(cfg.symbols);
      for (const s of cfg.symbols) if (!sigs[s] && mids[s])
        sigs[s] = { price: mids[s], gap: 0, ret3h: 0, rsi: 50, score: 0, midOnly: true };
    } catch (e) { log(`Hyperliquid mids failed: ${e.message}`); }
  }
  for (const s of cfg.symbols) if (!sigs[s] && positions.get(s)?.mark > 0)
    sigs[s] = { price: positions.get(s).mark, gap: 0, ret3h: 0, rsi: 50, score: 0, midOnly: true };

  const open = [...positions.keys()].filter((s) => cfg.symbols.includes(s));
  log(`tick equity=${equity.toFixed(2)} open=[${open.join(',')}] ` +
    cfg.symbols.map((s) => sigs[s] ? `${s.split('-')[0]} px=${sigs[s].price} score=${sigs[s].score.toFixed(4)} rsi=${sigs[s].rsi.toFixed(0)}` : `${s.split('-')[0]} no-price`).join(' '));

  let acted = false;
  // 1) Manage open positions: take-profit, stop-loss, stale rotation, trend flip.
  for (const symbol of open) {
    const pos = positions.get(symbol), sig = sigs[symbol];
    if (!sig || !(pos.avgCost > 0)) continue;
    const dir = Math.sign(pos.qty);
    const pnl = dir * (sig.price - pos.avgCost) / pos.avgCost;
    const heldMs = Date.now() - (state.openedAt[symbol] || state.lastOrderAt || Date.now());
    let why = null;
    if (pnl >= TAKE_PROFIT) why = `take-profit ${(pnl * 100).toFixed(2)}%`;
    else if (pnl <= STOP_LOSS) why = `stop-loss ${(pnl * 100).toFixed(2)}%`;
    else if (!sig.midOnly && Math.sign(sig.score) === -dir && Math.abs(sig.score) > SIGNAL_MIN * 2) why = 'trend flip';
    else if (heldMs > MAX_HOLD_MS && pnl > -0.003) why = `rotate after ${(heldMs / 3600e3).toFixed(1)}h pnl=${(pnl * 100).toFixed(2)}%`;
    if (why) {
      if (await placeOrder(cfg, key, state, marketOrder(symbol, dir > 0 ? 'sell' : 'buy', { qty: pos.qtyText }), why)) {
        delete state.openedAt[symbol]; saveState(state); acted = true;
      }
    }
  }

  // 2) Open new trend positions, strongest score first, respecting concurrency cap.
  const ranked = cfg.symbols
    .filter((s) => sigs[s] && !sigs[s].midOnly && !positions.has(s))
    .sort((a, b) => Math.abs(sigs[b].score) - Math.abs(sigs[a].score));
  let slots = MAX_CONCURRENT - open.length + (acted ? 1 : 0);
  for (const symbol of ranked) {
    if (slots <= 0) break;
    const { score } = sigs[symbol];
    if (Math.abs(score) < SIGNAL_MIN) continue;
    const notional = (equity * POS_FRAC).toFixed(2);
    if (await placeOrder(cfg, key, state,
      marketOrder(symbol, score > 0 ? 'buy' : 'sell', { notional }),
      `open ${score > 0 ? 'long' : 'short'} score=${score.toFixed(4)}`)) {
      state.openedAt[symbol] = Date.now(); saveState(state); slots--; acted = true;
    }
  }

  // 3) Fill guarantee: a week needs >=10 fills. If idle 8h, take one small trade in
  //    the strongest available direction (long the strongest if all scores are flat).
  const idleMs = Date.now() - (state.lastOrderAt || 0);
  if (!acted && idleMs > IDLE_ROTATE_MS && open.length < MAX_CONCURRENT) {
    const candidates = cfg.symbols.filter((s) => sigs[s] && !positions.has(s));
    if (candidates.length) {
      const symbol = candidates.sort((a, b) => Math.abs(sigs[b].score) - Math.abs(sigs[a].score))[0];
      const side = sigs[symbol].score < 0 ? 'sell' : 'buy';
      const notional = (equity * ROTATE_FRAC).toFixed(2);
      if (await placeOrder(cfg, key, state, marketOrder(symbol, side, { notional }),
        state.counter === 0 ? 'initial rotation entry' : `idle rotation after ${(idleMs / 3600e3).toFixed(1)}h`)) {
        state.openedAt[symbol] = Date.now(); saveState(state); acted = true;
      }
    } else if (DRY) {
      log('dry-run planned order: none (no price feed reachable; live bot would hold and retry next tick)');
    }
  }
  if (DRY && !acted) log('dry-run planned orders: none this tick (signals below threshold or positions held)');
}

async function main() {
  const cfg = loadConfig();
  const key = loadApiKey(cfg);
  if (!key && !DRY) { log('no API key (config apiKeyFile / CT_API_KEY); exiting'); process.exit(1); }
  if (!/^[0-9a-f]{8}$/.test(cfg.commit8)) log(`warning: commit8 "${cfg.commit8}" is not 8 hex chars; set it after committing`);
  const state = loadState();
  log(`start handle=${cfg.handle || '-'} symbols=${cfg.symbols.join(',')} poll=${cfg.pollSec}s dry=${DRY} counter=${state.counter}`);
  for (;;) {
    try { await tick(cfg, key, state); }
    catch (e) { log(`tick error (continuing): ${e.message}`); }
    if (ONCE) break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}
main().catch((e) => { log(`fatal: ${e.message}`); process.exit(1); });
