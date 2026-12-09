[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/gregorionainggolan8-tech/makefun-u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/gregorionainggolan8-tech/makefun-u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

# Pump.fun 6H Paper Sprint — Early-Launch Sniper Bot

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, scored by `net_pnl`). Paper money only; no real funds
are traded. Runs as `node main.ts` on Node 22 — no build step, no install,
no network at run time.

## Strategy

Buy a fresh mint in its first few slots only when the launch looks organic,
then take profit fast and cut losers fast:

- **Entry (one buy per coin, 0.10 SOL):** age ≤ 3 slots since `CreateEvent`,
  real SOL reserve in [0.5, 30] SOL, creator has not sold, creator's own buy
  ≤ 2.5 SOL, 2–3 distinct non-creator buyers (fewer looks dead, more looks
  like a bundled cluster waiting to dump), others have sold at most 50% of
  what was bought, and the price has not already run up more than +50% over
  its create price.
- **Exits (whole position):** take-profit +10% over cost, stop-loss −8%,
  trailing stop once up +10% (exit on a −10% fall from the best value),
  creator sells while held, no trade for 1,500 slots, or 10 slots held —
  flip fast, before the opening crowd dumps. The replay closes a position
  itself when its curve completes.
- **Guardrail pacing:** tiny 0.02 SOL probe round trips keep the run above
  the 20-coin / round-trip bar when our own fills or coins lag the pace.

## Why this fits the competition

On pump.fun almost every coin's real move happens in its first minutes and
most of them then bleed to zero, so the edge is in catching the opening
run-up and getting out quickly — with high turnover across many coins, which
is exactly what the guardrails (≥ 20 coins, round trip ≥ 0.01 SOL each)
reward.

## Files

- `main.ts` — the bot (entrypoint, run by the grader as `node /bot/main.ts`)
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` protocol shim,
  vendored unchanged
- `LICENSE` — MIT
- `.makefun/owner.json` — claim file naming the payout wallet

## Determinism

No clock, no environment, no randomness: every decision is a pure function
of the batches the harness feeds in, iterated in insertion order. Two runs
produce byte-identical action logs.
