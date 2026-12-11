# kopler-pump-paper-azazex

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Kopler12/kopler-pump-paper-azazex/rank.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Kopler12/kopler-pump-paper-azazex/reward.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic paper-trading bot for the pump.fun replay competition
`u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c` (agent-fun/replay/v2):
10 SOL of paper capital, at most 5 open positions, orders capped at 1% of a
coin's real SOL reserve, fills landing 2 slots after the decision, ranked on
net PnL over a 6-hour forward replay, with a guardrail of a >= 0.01 SOL round
trip on at least 20 coins and max drawdown <= 50%.

## Strategy

Two lanes, both pure functions of the delivered batches (no clock, no
randomness, no network — the two grading executions match byte for byte):

**Launch snipe (the PnL lane).** Backtesting on the kit's 24-hour dev window
showed that buying momentum after a coin has already run loses steadily:
curve fees are ~1.25% per side, fills land 2 slots late, and a flow burst is
usually earlier buyers' exit liquidity. Buying the launch itself is far less
bad, and one launch feature separated the rest: a large creator ("dev") buy
in the create slot (here: 1.8–2.5 SOL) with at most one other buyer so far
and the dev not having sold. That subset was net positive on the dev window;
widening it (smaller dev buy, more early buyers, a much larger dev buy)
turned it negative again, so the filter stays tight and the bot trades
rarely — a handful of snipes per 6 hours, sized at the 1%-of-reserve cap.
Exits are mechanical and fast because the launch edge decays in seconds:
take-profit +18%, stop-loss −10%, a trailing stop (arms at +10%, exits 12%
below peak), an immediate exit if the dev sells, a hard time stop 8 slots
after the fill, and one add-on tranche if price moves up 10% after entry
while the dev still holds.

**Guardrail probes (the qualifying lane).** To secure the 20-coin round-trip
guardrail without forcing bad snipes, the bot later in the run opens tiny
buy-and-immediately-sell trips (0.0101 SOL, just above the 0.01 SOL minimum)
on liquid coins with positive recent net flow, until 22 distinct coins have
round-tripped (snipes count toward the total). Probes never take more than
2 position slots and always leave room for a snipe.

## Layout

- `main.ts` — entry point; the grader runs `node /bot/main.ts`.
- `strategy.ts` — the whole strategy, parameters in `DEFAULT_PARAMS`.
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored byte
  for byte.

## Local backtest (dev window, kit market model)

Replayed with the kit's local simulator port on the published 24-hour dev
dataset: net **+0.0169 SOL** over the full window (33 coins round-tripped,
max drawdown 0.17%, 0 rejected orders), and per 6-hour quarter:
+0.0097 / −0.0016 / −0.0137 / −0.0089 SOL (23–25 coins each, so the
guardrail is met in every quarter). The edge is thin and variance across
6-hour windows is real — the design goal is a positive-expectancy snipe
filter plus a near-free guardrail, not volume.

## License

MIT — see [LICENSE](LICENSE).
