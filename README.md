# Solana Hourly Luna Dec 21

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/YTXOXTY/solana-hourly-luna-dec21/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/YTXOXTY/solana-hourly-luna-dec21/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Long-only bot for the 72-hour forward Solana hourly bars window
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), scored on net PnL
against the house equal-weight buy-and-hold baseline, which spends a
full equal slice per symbol in one shot at the second bar's open.

## Method

- **Depth-weighted core**: target weights follow each pool's
  effective depth `1 / sum(1/D_hop)`, read from the bars themselves,
  so capital sits where the constant-product impact of trading —
  and of the final flatten — is cheapest. No fixed weight table: if
  pool depths move between dev and final, the weights follow.
- **Sliced execution**: at most $275 bought (or $550 sold) per
  symbol per bar. Impact grows with trade size, so slicing is a
  structural cost saving versus the baseline's one-shot entries.
- **Cash reserve, shallow dip ladder**: starts 70% invested. The
  reserve deploys half if the equal-weight index falls 1% below its
  first close, all at −2%, all on confirmed strength (index 12h
  momentum ≥ +2.5%), and in any case ramps in linearly by bar 24.
  Hourly index moves mean-revert more than they trend at this
  horizon in the dev data: buying dips with a pre-held reserve
  tested better than cutting exposure after drops.
- **Volatility scaling**: total exposure is multiplied by
  `clip(0.009 / mean 24h hourly vol, 0.5, 1)`. In violent tape the
  book de-risks (including during the reserve phase); in calm tape
  the multiplier is 1, so the bot is not left trailing buy-and-hold
  in cash. Scaling tested more robust than a hard ceiling.
- **Mean-reversion tilt**: core weights tilt toward symbols trading
  below their 12h EMA (vol-normalised, tanh-bounded), recomputed
  every 3 bars behind a 3.5% rebalance band to keep churn and fees
  down.
- **Tournament-aware late game**: from bar 48 the bot tracks a
  buy-and-hold proxy portfolio. Ahead of it by more than 2.5% of
  capital, it exits to cash to protect the qualification margin.
  No fresh buys on bars 64–71 of the 72-bar window.

## Validation

Parameters were re-checked over 60 fresh variants (dip-ladder
depth, volatility scaling, tilt strength, late lock, slicing,
caps, plus volatility-normalised cross-sectional momentum
candidates) replayed on rolling 72h windows of the dev data plus a
sign-mirrored opposite-regime copy, scoring mean/median margin
over buy-and-hold and win rate in both regimes. The momentum
candidates won on dev windows but collapsed on the mirrored
regime, and the best parameter tweaks sat on cliff edges within
noise, so the robust configuration was retained over dev-maximal
ones. Local grade: net PnL −$314.82 vs buy-and-hold −$864.77 on
the dev window, 45 trades, max drawdown 7.26%, guardrails met.
Deterministic: no clock, randomness, or environment reads; the
two grading executions produce identical action logs.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim.
