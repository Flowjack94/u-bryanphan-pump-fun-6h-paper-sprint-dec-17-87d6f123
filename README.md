# Pump.fun 6H Paper Sprint bot

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Flowjack94/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Flowjack94/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)

Entry for the make.fun bounty
[Pump.fun 6H Paper Sprint (Dec 17)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123):
a deterministic paper-trading bot for the `pumpfun-replay` template
(`agent-fun/replay/v2`), ranked by net PnL over a 6-hour pump.fun replay.
Paper money only; no real funds are traded.

## Strategy

Broad-holder dip buying, written from scratch in `main.ts` and iterated
against the kit's local grader (momentum-chasing variants graded far worse:
with 2-slot latency, buying strength pays the pump top):

- **Entry** — a bonding curve at least 20% below its observed peak, with a
  deep real SOL reserve (at least 15 SOL), at least 2 SOL of observed buys
  and at least 20 distinct buyers, bought only in the batch where that first
  becomes true. Stake is capped by the harness max-buy (1% of real reserve)
  and buy slippage is tight, so a dip that already bounced is not chased.
- **Exits** — take-profit +25%, stop-loss -7%, a trailing stop once a
  position has run +12%, and a hard maximum hold. Sell slippage is very
  loose so exits always fill.
- **Guardrails** — a late-window pace filler relaxes entries with tiny stakes
  if distinct-mint round trips are behind the 20-coin minimum, and an equity
  circuit breaker stops new risk well before the 50% drawdown limit.
- **Determinism** — no clock, no `Math.random`, no environment reads; all
  price math is bigint arithmetic on virtual reserves, so two executions
  produce byte-identical action logs.

## Run

Node 22.18+ runs the TypeScript directly; the bot speaks
`agent-fun/replay/v2` on stdin/stdout via the vendored shim in
`vendor/makefun-bot.ts` (copied from the competition kit SDK):

```sh
node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
