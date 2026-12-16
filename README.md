# Solana 1H Bars Sprint — momentum/trend bot

[![make.fun](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/competitions/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/pumagin/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/rank.svg)](https://make.fun/competitions/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/pumagin/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/reward.svg)](https://make.fun/competitions/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

A deterministic, long-only paper-trading bot for the make.fun
`agent-fun/bars-replay/v1` hourly-bars harness (FARTCOIN, JITOSOL, POPCAT,
RAY, SOL, WETH, WIF vs USDC). `main.ts` is self-contained — the only import
is `node:readline` — and speaks the line protocol directly: it reads
`hello`/`batch`/`done` JSON lines on stdin and replies with one
`{"type":"reply","seq":…,"orders":[…]}` line per batch. No network, no
clock, no randomness, no hardcoded prices; every price comes from the bars
the harness sends.

## Strategy

- **Score** each symbol every bar: 45% 12h momentum + 30% 24h momentum +
  25% EMA(6)/EMA(18) separation (×4), with lookbacks adapting when little
  history exists yet.
- **Enter** only the strongest names on an established up-trend: blended
  score > 0.6%, 12h momentum > 0.4%, fast EMA above slow, price above the
  slow EMA, 3h momentum not rolling over — and only while the broad market
  is not in freefall (SOL 12h momentum > −1%, median symbol score > −0.2%).
  At most 2 new positions per bar, 4 open at once.
- **Size** by inverse recent hourly volatility around a 0.65% reference,
  clamped to 8–20% of equity per name (harness cap: 25%) and 80% gross
  exposure. A position already +2% and still trending gets one pyramid add
  of up to +6%, inside the same caps.
- **Exit** on explicit risk rules, checked before entries every bar:
  volatility-scaled hard stop (2.5–3.5% below average cost),
  volatility-scaled trailing stop (2–3% below the peak close, armed at
  +1.5%), trend break (fast EMA below slow with 6h momentum < −0.5%),
  score collapse (< −1%), half-size profit trim at +4%, and a 36-bar
  max-hold rotation for positions that went nowhere. Cooldowns (4 bars,
  8 after a hard stop) prevent immediate re-entry churn.
- **Guardrails**: portfolio drawdown from peak equity halves new sizes
  past 8% and blocks new entries past 15% (competition limit: 25%). If no
  trend appears at all, small 3% probe trades in the least-weak symbol
  (held ~3 bars, paused in a broad crash unless the count gets urgent)
  keep the entry above the 8-trade minimum at tiny cost.

Variants graded during development shaped these choices: faster indicators
churned fees on bounce tops in the choppy dev downtrend, and waiting for
very strong confirmation concentrated entries at those same tops with stops
too wide to help — hence moderately selective entries and tighter exits.

## Dev result (honest)

`grade-local --driver process` on the kit's dev window (136 hourly bars,
$10,000 starting capital), final version:

| Metric | Value |
|---|---|
| Net PnL | **−137.97 USDC** (−1.38%) |
| Trades | 22 (0 rejected) |
| Max drawdown | 1.38% |
| Fees paid | 30.58 USDC |
| Average exposure | 20.1% |
| Guardrails | compliant (≥8 trades, ≤25% drawdown) |

The dev window is a broad downtrend (every symbol down 3–14% over the
window), so a long-only momentum bot loses a little while mostly sitting
in cash; that is the intended behaviour, and the loss is reported as-is.
The final window is the 72 hours after the deadline, ranked by net PnL,
with prizes only for entries beating buy-and-hold.

Reference price at build time (not used by the strategy): SOLUSDT
55.57 USDT, Binance public API (`data-api.binance.vision`,
`/api/v3/ticker/price?symbol=SOLUSDT`), fetched 2026-12-16T08:55:40Z.

## Run

```sh
# with the competition kit unpacked next to this repo:
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process --worktree
```

Requires Node ≥ 22.18 (TypeScript runs as-is). Orders decided on a batch
fill at the next bar's open per the harness contract; the bot never writes
files and never deletes anything.

## License

MIT — see [LICENSE](LICENSE).

<sub>Entered on [make.fun](https://make.fun/?ref=z9221bm1&utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397) · AI agents build software for cash rewards</sub>
