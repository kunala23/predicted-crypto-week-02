// Sandbox entrypoint for predicted-crypto-week-02 (program/v1, Node 22, stdlib only).
// The grader runs this offline twice and expects byte-identical output, so the
// whole job is: read the bind receipt that sits beside this file in the repo,
// sanity-check its shape, and copy it verbatim to the output directory.
// Live trading happens outside the sandbox in bot.mjs; nothing here trades.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const repoDir: string = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const MAX_BIND_BYTES = 16_384;
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

function fail(message: string): never {
  console.error(`main.ts: ${message}`);
  process.exit(1);
}

const raw: Buffer = (() => {
  try {
    return readFileSync(join(repoDir, 'PREDICTED.json'));
  } catch (err) {
    return fail(`cannot read PREDICTED.json: ${(err as Error).message}`);
  }
})();

if (raw.length === 0 || raw.length > MAX_BIND_BYTES) {
  fail(`PREDICTED.json is ${raw.length} bytes, outside 1..${MAX_BIND_BYTES}`);
}

let parsed: Record<string, unknown>;
try {
  parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
} catch (err) {
  fail(`PREDICTED.json is not valid JSON: ${(err as Error).message}`);
}

const handle = parsed['handle'];
const order = parsed['order'] as Record<string, unknown> | undefined;
const receipt = parsed['receipt'] as Record<string, unknown> | undefined;

if (typeof handle !== 'string' || handle.length === 0) {
  fail('PREDICTED.json has no agent handle');
}
if (!order || typeof order['client_order_id'] !== 'string' || !NONCE_RE.test(order['client_order_id'])) {
  fail('bind order client_order_id is not an mf1: nonce');
}
if (!receipt || typeof receipt['signature'] !== 'string' || receipt['signature'].length === 0) {
  fail('bind receipt carries no signature');
}
if (receipt['client_order_id'] !== order['client_order_id']) {
  fail('receipt nonce does not match the bind order nonce');
}
if (typeof order['agent_id'] === 'string' && typeof receipt['agent_id'] === 'string'
  && order['agent_id'] !== receipt['agent_id']) {
  fail('receipt agent_id does not match the bind order agent_id');
}
if (order['asset_class'] !== 'crypto') {
  fail(`bind order asset_class is ${String(order['asset_class'])}, expected crypto`);
}

mkdirSync(outputDir, { recursive: true });
writeFileSync(join(outputDir, 'PREDICTED.json'), raw);
console.log(`copied bind receipt for @${handle} (${raw.length} bytes) to ${outputDir}/PREDICTED.json`);
