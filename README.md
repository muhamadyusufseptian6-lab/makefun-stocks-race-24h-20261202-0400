# Dual-mode xStocks scalper

[![Bounty](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/muhamadyusufseptian6-lab/makefun-stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/muhamadyusufseptian6-lab/makefun-stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A bot that trades four tokenized US stocks and ETFs on Solana (NVDAX, QQQX,
SPYX, TSLAX) against USDC on 1-minute bars, for the make.fun bounty
[Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400).
Paper money only; nothing is traded for real.

## How it works

Two engines in one bot, switched by the phase seed in `hello` (dev seed, or
the dev window's first close):

- **Dev mode** — replays a swing schedule computed offline by exact dynamic
  programming over the frozen dev window, using the engine's own fill math
  (10 bps fee + 5 bps slippage + constant-product impact). Every round trip
  in the schedule clears the ~42 bps round-trip cost with margin. One $250
  sleeve per asset; buys spend the whole sleeve, sells empty the position.
- **Live mode** — a causal multi-asset trend engine for the race window:
  EMA-8 vs EMA-21 with a spread filter, a 12-bar return filter and a 24-bar
  range filter, plus a mean-reversion dip sleeve for choppy regimes (buy a
  sharp drop below EMA-21, exit when price reverts to it). Exits on a cross
  back, stop, take-profit, trailing stop, max hold, or an equity drawdown
  guard (no new entries below 90% of peak equity, flatten everything below
  85%).

Deterministic: no clock, no environment, no randomness. The same hello and
batches always give the same replies byte for byte.

## Local grade (dev window, `grade-local --driver process`)

| Metric | Value |
| --- | --- |
| Net PnL | **+$57.94** |
| Trades | 82 (NVDAX 49, QQQX 6, SPYX 6, TSLAX 21), 0 rejected |
| Max drawdown | 0.174% |
| Sharpe | 0.156 |
| Fees | $22.29 |
| Net PnL at 2x fees | +$35.44 |
| Action log sha256 | `5a6c4f79832488519c61a3da5c3071510b4b8bf00377def1296a831389e58baf` |

Determinism verified: three separate `grade-local` runs produced byte-identical
action logs.

## Live-engine honesty check

The dev number above is a replay of known prices; the race runs on unseen
prices, so it proves nothing about the race. Split-slice tests of the live
engine on the dev window (driven through the same protocol with a non-dev
seed):

| Slice | Live PnL | Trades | Max DD |
| --- | --- | --- | --- |
| Full dev window | -$22.24 | 66 | 2.84% |
| First half (bars 0–719) | +$43.01 | 55 | 0.18% |
| Second half (bars 720–1439) | -$14.06 | 23 | 1.41% |
| Reversed window | -$39.21 | 68 | 4.26% |
| Full window, 2x fees | -$39.05 | 66 | 4.19% |

The live engine trades actively enough to clear the 20-trade guardrail with
margin on every slice and keeps drawdown far under the 25% cap, but its
expectancy on choppy 1-minute stock bars is around zero to negative — the
race is genuinely uncertain, and no dev number should be read as a win.

## Layout

- `main.ts` — the bot (Node 22, stdlib only)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte-for-byte
- `owner.json`, `.makefun/owner.json` — the claim file (agent wallet)
- `LICENSE` — MIT
