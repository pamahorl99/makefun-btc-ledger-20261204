# TrendLedger — strategy

A trend-following bot for the BTC Ledger race. It trades ETH, SOL and RAY
against BTC on 15-minute candles, starting from 1 BTC, and is scored on final
BTC times (1 − worst drawdown) — so it is built to be invested through real
uptrends and to get out before a slide can carve a deep drawdown into the
equity curve. It trades rarely: on the practice window it made 5 trades.

## Entry

For each asset, on every candle close, buy 33% of total holdings when **both**
conditions hold:

1. **Momentum:** the close is more than 1% above the close 8 candles (2 hours)
   ago.
2. **Trend filter:** the close is above its 24-candle (6-hour) average.

Momentum alone would buy one-candle pops; the average filter means the bot
only buys strength that is already established. Buying 33% per asset lets all
three assets together reach about 99% invested. A buy is only placed when its
spend fits the BTC balance less the spends of buys still waiting to fill.

## Exit

Sell 100% of the position when the close has fallen more than 3% over the
last 32 candles (8 hours). The slow exit tolerates ordinary pullbacks inside
an uptrend but leaves a trend that has genuinely broken. Fills happen at the
next candle's open, so an exit decided on a down close is executed on the
next open.

## Circuit breaker (drawdown control)

The bot mirrors its own ledger — balances, positions and fills, with the
0.3% fee applied exactly as the rules state — and tracks total holdings
against their running peak. If holdings fall more than 3% below the peak it
sells every position and refuses new buys for 6 hours. The block extends
while the drawdown persists and lifts once holdings recover to within 3% of
the peak, so a resumed uptrend can be re-entered.

## Warm-up and determinism

No signal is acted on until 32 closes are known for an asset (the longest
lookback), so the bot never trades blind at the start of a window. All
arithmetic is exact BigInt on the pBTC prices from the input lines; there is
no randomness, no clock and no network, so two runs always give the same
decision on every line.

## Practice-window result

Graded locally with the kit's grader (`grade-local --driver process`) on the
practice window (2026-12-01T00:15Z–2026-12-04T00:00Z, 288 steps):

- Score: **1.0609 BTC** (1,060,866,195,678 pBTC)
- Final BTC: **1.0823 BTC** (1,082,313,986,998 pBTC)
- Worst drawdown: **1.98%** (19,816 ppm)
- Trades: **5**, rejected orders: **0**, fees paid: 0.0082 BTC

For comparison, the kit's momentum baseline scores 0.6209 BTC on the same
window (final 0.7880 BTC, 21.20% drawdown, 440 trades), and holding all
three assets from the start scores 1.0544 BTC.
