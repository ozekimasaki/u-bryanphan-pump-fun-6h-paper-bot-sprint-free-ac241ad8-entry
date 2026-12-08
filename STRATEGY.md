# Strategy: proven-uptrend pullback scalper

## Premise

A pump.fun round trip is expensive: about 1.25% of curve fees on each side
plus two fixed transaction fees (105,000 lamports each), and roughly 2% of
orders fail outright and still pay the tx fee. Most new coins also die within
minutes. A bot that trades often, or that buys strength after it has already
happened, pays that cost against a price that is already mean-reverting. On
the dev window, momentum-chasing entries lost money at every lookback and
holding horizon tried; long holds were far worse (dead coins decay toward
zero while occupying one of the five position slots).

## Entry

A coin becomes eligible only after it has *proven* itself, and is bought only
on a pause, never on the spike:

- **Trend proof.** Over a 600-slot trend window the price must have risen at
  least +160% from the window's first trade into the window high, on a busy
  tape (at least 26 trades in the window).
- **Flow check.** At least 55% of the window's SOL flow must be buys.
- **Pullback trigger.** The latest price sits 3–12% below the trend-window
  high, and the tape has stopped falling (the last trade is no more than 3%
  below the tape's midpoint trade).
- **Reserve band.** The curve's real SOL reserve must be between 1.5 and 60
  SOL: below that the size cap and slippage make the trade meaningless, above
  it the coin is late-stage.
- **Sizing.** A flat 0.03 SOL stake, reduced to the harness size cap
  (100 bps of the mint's real reserve) when that is smaller; a coin whose cap
  is under 0.012 SOL is skipped. One entry per coin per run, at most five
  committed positions (held + buy in flight), and cash is checked against
  `freeCashLamports` before every order.

## Exit

Positions are closed in full by whichever fires first, valued at the curve's
current exit quote net of an assumed 1.25% sale fee and one tx fee:

- take-profit at +15% over cost,
- stop-loss at −18% under cost,
- trailing exit when the value falls 10% below its post-entry peak (only
  after the position has been in profit),
- hard time stop after 900 slots.

Sells use a wide 1500 bps slippage tolerance so exits are not stranded by the
2-slot latency; a rejected sell is simply re-issued on the next batch.

## Determinism

The bot reads no clock, no environment and no randomness. All state is a pure
function of the hello and the batches received, iteration order is insertion
order, and repeated local runs produce identical results.

## Dev-window result (local replay engine, kit dev dataset)

- Net PnL: **−0.0031 SOL** (seed variant: −0.0020 SOL; without the seeded
  failed-transaction draw it is +0.0038 SOL — the ~2% failed-tx lottery is
  what tips this configuration just below zero)
- Round trips on ≥ 0.01 SOL: **77 distinct mints** (guardrail: 20)
- Maximum drawdown: **0.79%** (guardrail: 50%)
- Fills: 154 (77 buys, 77 sells), 2 failed transactions, win rate 37/77

The configuration is deliberately near break-even rather than curve-fit to a
large dev profit: stronger-looking parameter sets on this window came from
fewer and fewer trades and did not survive a seed change as cleanly.
