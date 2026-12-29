// Local checks: nonce shape, signal behaviour, bind file shape.
// Run: node test.mjs   (no network, no keys)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { computeBindNonce, toLowerBase32 } from './bind.mjs';
import { targetWeight } from './bot.mjs';

// Nonce: deterministic, 44 chars, mf1: + 40 lowercase base32 chars.
const nonce = computeBindNonce('predicted-crypto-week-02', 'acct-1', 'agt_example');
assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
assert.equal(nonce, computeBindNonce('predicted-crypto-week-02', 'acct-1', 'agt_example'));
assert.notEqual(nonce, computeBindNonce('predicted-crypto-week-02', 'acct-2', 'agt_example'));
assert.equal(toLowerBase32(Buffer.from('f')), 'my');
assert.equal(toLowerBase32(Buffer.from('fo')), 'mzxq');

// Signal: a steady uptrend earns a positive, capped weight.
const up = Array.from({ length: 60 }, (_, i) => 100 * (1.002 ** i));
const upSignal = targetWeight(up);
assert.ok(upSignal.weight > 0 && upSignal.weight <= 0.10, `uptrend weight ${upSignal.weight}`);

// A steady downtrend and a flat series both stay in cash.
const down = Array.from({ length: 60 }, (_, i) => 100 * (0.998 ** i));
assert.equal(targetWeight(down).weight, 0);
assert.equal(targetWeight(Array(60).fill(100)).weight, 0);

// A sharp 24h drop trips the trend break even after a long rise.
const crash = [...Array.from({ length: 40 }, (_, i) => 100 * (1.003 ** i))];
for (let i = 0; i < 20; i += 1) crash.push(crash[crash.length - 1] * 0.996);
assert.equal(targetWeight(crash).weight, 0);

// Wilder noise at the same drift gets a smaller weight than a calm climb.
const noisy = Array.from({ length: 60 }, (_, i) => 100 * (1.002 ** i) * (i % 2 ? 1.02 : 0.98));
assert.ok(targetWeight(noisy).weight <= upSignal.weight);

// Bind file committed in the repo is well-formed.
const bind = JSON.parse(readFileSync(new URL('./PREDICTED.json', import.meta.url), 'utf8'));
assert.equal(typeof bind.handle, 'string');
assert.match(bind.order.client_order_id, /^mf1:[a-z2-7]{40}$/);
assert.equal(bind.receipt.client_order_id, bind.order.client_order_id);
assert.ok(bind.receipt.signature.length > 0);
assert.equal(bind.order.asset_class, 'crypto');

console.log('all local checks passed');
