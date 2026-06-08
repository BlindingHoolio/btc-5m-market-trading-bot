# BTC-5m — Two-Strategy Backtest & Decision System

Goal: run **two strategies**, record a large market sample, **optimize both offline**, **compare** on
profit/risk/stability, and **decide the winner** — then implement that winner as a live Rust mode.

## ★ Non-negotiable invariant
**100% MAKER (postOnly), both strategies, every condition.** Enforced in code (`assert_maker`), gated in
the optimizer, and guarded by `backtest.py selfcheck`. A run that ever crosses the spread cannot score.

## The two strategies
| | **Strategy A — conservative** | **Strategy B — target-style** |
|---|---|---|
| Shape | one resting order at a time | laddered resting bids on BOTH sides |
| Pricing | aggressive (just under ask), pair-capped, fair-capped | patient (rest at/below bid → earn spread), pair-disciplined |
| Clips | small (5) | bigger (up to 20) |
| Risk control | chop-open guard + fair +EV filter | inventory-imbalance cap + per-level pair discipline |
| Both | hold to resolution, never sell, **100% maker**, bounded by committed-capital cap | same |

## The pipeline
1. **Record** — `btc-recorder.service` (systemd, **paper = $0 risk**, auto-restart, survives reboot) writes
   the live CLOB (book + sizes + BTC + strike) to `clob-<unix>.jsonl`. Target sample: **288 markets (=24h)**.
   - progress: `grep -c '"ev":"meta"' clob-*.jsonl` · log: `/var/log/btc-recorder.log` · stop: `systemctl stop btc-recorder`
2. **Backtest / optimize / compare** — `backtest.py`:
   ```
   python3 results/track/backtest.py selfcheck   # regression guard: 100% maker + within-cap (run after any edit)
   python3 results/track/backtest.py sim         # both strategies at default params
   python3 results/track/backtest.py optimize    # grid-sweep each → best params (100%-maker, within-cap gated)
   python3 results/track/backtest.py compare     # optimized A vs B table + winner recommendation
   ```
3. **Decide** — winner = best **Sharpe** (stable profit) with **positive net**, **100% maker**, **within cap**.
4. **Go live** — implement the winning strategy as a gated Rust mode (LOCKED config untouched), validate
   small on the real fund, then scale by breadth.

## Metrics reported (compare)
net PnL · mean/window · **stdev (risk)** · **Sharpe (stability)** · worst-window (tail) · max-drawdown ·
max-consecutive-losses · % windows profitable · fills/market · **pair-completion %** (hedged ratio) ·
**MAKER %** · ROI-on-capital · **peak capital (bust-safety)** · peak-unhedged (directional risk).

## Faithfulness check (TODO / next)
Pull the target trader's (`0xbd05…`) on-chain fills per recorded market and benchmark our Strategy B's
fills/pair-cost against theirs on the same markets — the definitive test that our clone behaves like the
original. (Tooling stub to be added: `target_bench.py`.)

## Trust
Numbers are noise below ~100 windows. Decide only once the recorder has ~288 markets. `selfcheck` must stay
green at all times — it's the production guard that the maker + bust-safety invariants never regress.
