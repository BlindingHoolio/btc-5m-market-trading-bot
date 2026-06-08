# BTC-5m Maker — Live Track Record

Goal: measure whether the proven one-sided delta-neutral maker has a **reliably positive edge** over a
real sample of sessions. Per-clean-pair edge is thin (~$0.20, gas-eroded ~$0.10–0.20/pair) + directional
variance, so one afternoon ≠ proof. Run during the **chop overlap** and log every session here.

## Standard run command (the proven bot — DO NOT change flags without noting it)
```
cd /root/projects/btc-5m-market-trading-bot
set -a; . ./.env; set +a
HEDGE_DEBUG=1 ./target/release/btc-5m-live maker-hedge --continuous --fair-value \
  --usd 2 --max-total-usd 10 --max-loss-usd 10 --hard-imbalance 0.12 \
  --reconcile-sec 35 --chop-open-theta 0.6 --windows 12
# auto-records real-time CLOB → results/track/clob-<unix>.jsonl  (the durable session record)
# CONFIG CHOICE (2026-06-03, user = "less risk + stable, WITHOUT trading less"):
#   pair-target stays 0.98 (keep volume) + chop-open-theta 0.6 (lower variance at the SAME fill/pair count).
#   Every run records the full CLOB, so we re-A/B baseline(θ=0) vs guard(θ=0.6) OFFLINE on the growing
#   sample (chop_filter_ab.py) — no need to alternate live. Confirm the guard once we have >6 windows.
```
- `$10` net cap < the ~$10–12 fund (recycling keeps net tied-up ≤ cap). 100% maker. Loss-fix on
  (opening legs can't fill un-hedgeably late). Recycling stacks pairs as windows resolve.

## When to run (UTC)
- **PRIME: 13:30–16:00** (London/NY overlap — deepest two-sided book = best fills). Start ~14:45 to skip
  the 13:30 opening drive. Avoid tier-1 data minutes.
- **BACKUP: ~22:00** (Asia handoff — smaller, more mean-reverting; **size down**, e.g. `--max-total-usd 6`).
- Outside these, books are efficient → few fills (correctly idle).

## How to score a session (authoritative = on-chain)
`curl -s "https://data-api.polymarket.com/activity?user=0xb5badc3f990E8457C79766f0E2398489e5E998Ac&limit=40"`
→ net = Σ REDEEM usdc − Σ TRADE usdc (since session start). Pairs = balanced UP/DN windows.

## Sessions log
| Date (UTC) | Window | Pairs | Fills | Net PnL | Notes |
|------------|--------|-------|-------|---------|-------|
| 2026-06-03 ~14:05 | overlap | 1 | 2 | +$0.25 | pair 0.95 (Up0.27/Dn0.68... actually Up0.47/Dn0.48), DOWN won, delta-neutral held |
| 2026-06-03 ~14:11 | overlap | 2 | 4 | +$2.05 | pairs 0.96 + **0.63** (chop let it buy both sides cheap) |
| 2026-06-03 ~16:37 | POST-overlap | 1 | 3 | −$1.85 | 1 pair +$0.25; window-3 **−$2.10 directional** (stale opening fill, couldn't hedge → loss-fix added) |
| **TODAY TOTAL** | | **4** | **9** | **+$0.45** | overlap +$2.30; post-overlap −$1.85 (the loss is now fixed) |

## Read of the record so far
3 overlap pairs were all profitable (+$2.30). The one loss (−$2.10) was post-overlap + a now-fixed bug.
Too few sessions to conclude. **Need ~10+ overlap sessions** to judge if the edge is reliably positive
(vs ~breakeven after gas + directional variance). Append each session above; recordings in `clob-*.jsonl`.
