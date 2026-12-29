// Steady Crypto Momentum — live paper bot for predicted-crypto-week-02.
//
// Strategy (built for MPPM gamma=10, which punishes variance hard):
//   * Spot only (BTC-USD, ETH-USD, SOL-USD), long or flat. No perps, so no
//     funding bleed and no liquidation floor risk.
//   * Signal per coin from Kraken hourly closes: EMA(8) vs EMA(24) spread,
//     confirmed by the trailing 24h return. Both must agree before capital
//     is committed; disagreement means flat.
//   * Sizing is volatility-scaled: each coin's target weight shrinks as its
//     hourly realised volatility rises, hard-capped per coin and in total,
//     far below the venue's 25%-of-equity single-order limit.
//   * A coin whose 24h return drops under -4% is exited outright (trend
//     break), whatever the EMAs say.
//   * Rebalance only when the gap to target exceeds 0.8% of equity, so an
//     hourly tick produces fills when the signal genuinely moves instead of
//     churning on noise. Over a week that clears the 10-fill gate with room.
//
// Every race order is tagged client_order_id "mf1.<commit8>.<n>" with a
// monotonic counter persisted in STATE_FILE (and seeded from the clock so a
// lost state file can never reuse an id the venue already accepted).
//
// Usage:  node bot.mjs --live     (places paper orders on predicted.gg)
//         node bot.mjs            (dry run: prints the plan, sends nothing)
// Env:    CT_API_KEY (required), RACE_COMMIT8 (required for --live),
//         STATE_FILE (optional), PREDICTED_API_URL / CT_API_URL (optional),
//         TRADE_SYMBOLS (optional, default BTC-USD,ETH-USD,SOL-USD)

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ASSET_CLASS = 'crypto';
const PER_COIN_CAP = 0.10; // max 10% of equity in one coin
const TOTAL_CAP = 0.24; // max 24% of equity deployed across all coins
const REBALANCE_BAND = 0.008; // ignore gaps under 0.8% of equity
const TREND_BREAK_24H = -0.04; // exit a coin down more than 4% in 24h
const TARGET_HOURLY_VOL = 0.006; // vol budget the sizing scales against
const COMMIT8_RE = /^[0-9a-f]{8}$/i;

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

/** Hourly closes for one coin from Kraken's public OHLC endpoint (no key). */
async function hourlyCloses(symbol) {
  const pair = symbol.replace('-', '/');
  const url = `https://api.kraken.com/0/public/OHLC?assetVersion=1&pair=${encodeURIComponent(pair)}&interval=60`;
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Kraken OHLC HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const rows = doc?.result?.[pair];
  if (!Array.isArray(rows) || rows.length < 30) {
    throw new Error(`Kraken OHLC for ${symbol}: ${(doc?.error ?? []).join(', ') || 'too few candles'}`);
  }
  // Row shape: [time, open, high, low, close, vwap, volume, count]
  return rows.map((r) => Number(r[4])).filter((n) => Number.isFinite(n) && n > 0);
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let acc = values[0];
  for (let i = 1; i < values.length; i += 1) acc = values[i] * k + acc * (1 - k);
  return acc;
}

function hourlyVolatility(closes) {
  const rets = [];
  for (let i = Math.max(1, closes.length - 48); i < closes.length; i += 1) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

/**
 * Target weight (fraction of equity) for one coin.
 * Zero unless EMA spread and 24h return both point up; scaled down by vol.
 */
export function targetWeight(closes) {
  const last = closes[closes.length - 1];
  const dayAgo = closes[closes.length - 25];
  const ret24 = last / dayAgo - 1;
  if (ret24 < TREND_BREAK_24H) return { weight: 0, ret24, spread: 0, vol: hourlyVolatility(closes) };
  const spread = ema(closes.slice(-40), 8) / ema(closes.slice(-40), 24) - 1;
  const vol = hourlyVolatility(closes);
  if (spread <= 0.001 || ret24 <= 0) return { weight: 0, ret24, spread, vol };
  // Conviction grows with the spread but saturates; vol scaling keeps the
  // gamma=10 variance penalty in check when the market gets jumpy.
  const conviction = Math.min(1, spread / 0.01);
  const volScale = Math.min(1, TARGET_HOURLY_VOL / Math.max(vol, 1e-6));
  const weight = Math.min(PER_COIN_CAP, PER_COIN_CAP * conviction * volScale);
  return { weight, ret24, spread, vol };
}

function loadState(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (Number.isFinite(parsed.seq)) return parsed;
  } catch { /* first run: fall through to a fresh state */ }
  return { seq: Math.floor(Date.now() / 1000), ticks: 0 };
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function floorQty(qty) {
  const scale = 10 ** 6;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(6);
}

async function main() {
  const live = process.argv.includes('--live');
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (live && !COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the entered commit for --live');
  }
  const symbols = (process.env.TRADE_SYMBOLS ?? 'BTC-USD,ETH-USD,SOL-USD')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const statePath = process.env.STATE_FILE?.trim()
    || resolve(dirname(new URL(import.meta.url).pathname), '.bot-state.json');
  const state = loadState(statePath);
  state.ticks = (state.ticks ?? 0) + 1;

  const [account, posList] = await Promise.all([
    apiJson(baseUrl, apiKey, '/v1/account'),
    apiJson(baseUrl, apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable');
  const positions = new Map((posList.items ?? []).map((p) => [
    String(p.symbol),
    { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') },
  ]));
  console.log(`[${new Date().toISOString()}] tick #${state.ticks} ${live ? 'LIVE' : 'DRY'} equity=$${equity.toFixed(2)} cash=$${Number(account.cash ?? 0).toFixed(2)}`);

  // First pass: signals and raw targets, then scale to the total cap.
  const plans = [];
  for (const symbol of symbols) {
    let closes;
    try {
      closes = await hourlyCloses(symbol);
    } catch (err) {
      console.error(`  ${symbol}: price fetch failed (${err.message}); holding current position`);
      continue;
    }
    const price = closes[closes.length - 1];
    const signal = targetWeight(closes);
    plans.push({ symbol, price, ...signal });
  }
  const rawTotal = plans.reduce((a, p) => a + p.weight, 0);
  const capScale = rawTotal > TOTAL_CAP ? TOTAL_CAP / rawTotal : 1;

  for (const plan of plans) {
    const targetNotional = equity * plan.weight * capScale;
    const pos = positions.get(plan.symbol) ?? { qty: 0, qtyText: '0' };
    const currentNotional = pos.qty * plan.price;
    const delta = targetNotional - currentNotional;
    console.log(
      `  ${plan.symbol} px=${plan.price} ret24=${(plan.ret24 * 100).toFixed(2)}% `
      + `emaSpread=${(plan.spread * 100).toFixed(3)}% vol1h=${(plan.vol * 100).toFixed(3)}% `
      + `target=$${targetNotional.toFixed(2)} held=$${currentNotional.toFixed(2)} delta=$${delta.toFixed(2)}`,
    );
    if (Math.abs(delta) < equity * REBALANCE_BAND) continue;
    if (!live) {
      console.log(`    DRY would ${delta > 0 ? 'buy' : 'sell'} $${Math.abs(delta).toFixed(2)} of ${plan.symbol}`);
      continue;
    }
    state.seq += 1;
    const clientOrderId = `mf1.${commit8}.${state.seq}`;
    const orderRequest = delta > 0
      ? {
        client_order_id: clientOrderId, symbol: plan.symbol, asset_class: ASSET_CLASS,
        side: 'buy', type: 'market', notional: delta.toFixed(2), time_in_force: 'gtc',
      }
      : {
        client_order_id: clientOrderId, symbol: plan.symbol, asset_class: ASSET_CLASS,
        side: 'sell', type: 'market',
        qty: targetNotional === 0 ? pos.qtyText : floorQty(Math.min(pos.qty, Math.abs(delta) / plan.price)),
        time_in_force: 'gtc',
      };
    if (orderRequest.side === 'sell' && !(Number(orderRequest.qty) > 0)) continue;
    try {
      const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', {
        method: 'POST', body: JSON.stringify(orderRequest),
      });
      const size = orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty;
      console.log(`    ${orderRequest.side} ${size} ${plan.symbol} id=${clientOrderId} `
        + `order=${accepted.receipt?.order_id ?? accepted.order?.id ?? ''} status=${accepted.order?.status ?? 'accepted'} `
        + `filled_qty=${accepted.order?.filled_qty ?? '?'}`);
    } catch (err) {
      console.error(`    ${plan.symbol} order refused: ${err.message}`);
    }
  }

  saveState(statePath, state);
  const after = await apiJson(baseUrl, apiKey, '/v1/account');
  console.log(`  equity after tick: $${Number(after.equity ?? 0).toFixed(2)} (fees_total=${after.fees_total ?? '?'})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
