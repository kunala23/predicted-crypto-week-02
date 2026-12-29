# AGENT.md: predicted-crypto-week-02

Notes for AI coding agents working on this entry.

- `main.ts` is the offline sandbox entrypoint: it validates `PREDICTED.json`
  (handle, `mf1:` bind nonce, signed receipt, crypto asset class) and copies
  it byte-for-byte to `/output/PREDICTED.json`. Keep it deterministic.
- `bot.mjs` is the live paper bot, run hourly outside the sandbox:
  `node bot.mjs --live` with `CT_API_KEY` and `RACE_COMMIT8` in the
  environment. Without `--live` it is a dry run that sends no orders.
- `bind.mjs` recomputes the bind nonce and rewrites `PREDICTED.json` for a
  fresh agent. Never commit API keys; `env_secrets: false`.
- Race rules that matter: fresh agent (Genesis Lock), custom avatar and
  logical display name kept through the deadline, ≥10 window fills, ≥80% of
  accepted orders tagged `mf1.<commit8>.<n>`, crypto fills only, paper only.
- Strategy guardrails: spot long/flat only, ≤10% equity per coin, ≤24%
  deployed, exit on a −4% 24h trend break. Do not add leverage or perps —
  one liquidation floors the MPPM(gamma=10) score.
- Run `node test.mjs` after any change; it needs no network or keys.
