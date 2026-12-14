# Dip-Bounce Recycler, Five-SOL Adds

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/bexjeh/pump-fun-paper-sprint-67e30dbe-20261214-r2/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/bexjeh/pump-fun-paper-sprint-67e30dbe-20261214-r2/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A paper-trading bot for the make.fun pump.fun replay sprint
(`agent-fun/replay/v2`), written in TypeScript for Node 22 with zero
dependencies. The vendored shim in `vendor/makefun-bot.ts` owns the wire
protocol; `main.ts` holds the strategy.

## Strategy

- Watch liquid coins (real reserve at least 13 SOL) whose price has fallen
  to 50-70% of its trailing 1500-slot peak.
- Enter only on a bounce: price at least 5% above the dip low, at least
  three buys among the last six trades, non-negative net flow, and the
  latest trade a buy.
- Enter with 1 SOL, then pyramid adds toward a 5 SOL target while the
  liquidation-value gain stays above -10%.
- Exit on +25% take profit, -12% stop, a 12-point trailing giveback after
  arming at +20%, a stall harvest after 200 slots still above +10%, or a
  1200-slot maximum hold; then cool down 150 slots before re-entering.
- Gain is always measured at liquidation value (selling the whole holding
  into the curve, fee haircut applied), never at spot marks.

## Run

The grader runs `node main.ts` and speaks the replay protocol on
stdin/stdout. Locally, grade it with the competition kit:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## License

MIT, see `LICENSE`.
