# BTC-5m Optimization Report — current snapshot (47/288 markets, OVERLAP-CLOSED data only)

> Auto-refreshes at 288 markets (with overlap chop) via `btc-optimize.timer`. This is the preliminary
> snapshot on the data collected so far — **all of it from overlap-CLOSED periods (thin edges).**

## All strategies backtested + optimized (realistic ~5% fill model, walk-forward train/test, your taker rule)
Taker rule implemented exactly: **first leg MAKER-only; second leg may be TAKER to complete the pair iff
`maker_cost + taker_ask + taker_fee < taker_thr` (< 1, still profitable).** Optimizer free to pick taker_thr per strategy.

| rank | strategy | TEST net | sharpe | win% | maker% | verdict |
|------|----------|----------|--------|------|--------|---------|
| 1 | **B — maker ladder** (pair 0.98, 2-level, clip 5, **taker off**) | −$7.35 | −0.10 | 37% | 100% | NO-GO |
| 2 | A — conservative one-sided (taker off) | −$20.90 | −0.91 | 0% | 100% | NO-GO |
| 3 | C — world-class: AS + microprice/OFI + queue-aware (taker off) | −$22.65 | −0.58 | 32% | 100% | NO-GO |
| 4 | D — aggressive taker | −$25.60 | −0.52 | 47% | 61% | NO-GO |

## Findings (consistent across all tests)
1. **Best strategy = pure-maker B.** The optimizer chose `taker_thr=0` (no taker) for A, B, and C — given the free choice, taker is rejected.
2. **Taker ranks LAST (D).** On this **complementary order book** (up_bid + down_ask = 1 exactly), taking the second leg pays the spread back → `maker + taker ≈ 1.00` → no profit. Pure taker-arb (both asks < 0.96) is +$1.95/42mkts but race-fragile. Taker cannot rescue the edge here.
3. **All strategies are NO-GO** (lose out-of-sample) on the current data — **but every window is overlap-CLOSED** (efficient, thin edges). The bot was profitable live *during* the prime overlap (+$2.30).
4. **The binding constraint is the maker fill rate (~5% live)** + the thin pair spread; no strategy or taker variant overcomes it on this regime.

## The decision (at 288, with overlap)
The recorder collects through tomorrow's 13:30–16:00 UTC overlap. At 288 this report auto-refreshes on data
that **contains the edge**. Then:
- **Robust GO** → redeploy that config live (measure fund balance before/after).
- **Still NO-GO** → the strategy isn't viable as a maker on these markets → **stop, don't burn the fund.**

Trust the verdict only at ≥~100 windows. Current sample (47) = preliminary; verdicts are unstable run-to-run.

## UPDATE — Strategy E added (directional fair-value maker, structurally different)
Walk-forward ranking (47 overlap-closed windows, realistic ~5% fill):
| rank | strategy | TEST net | sharpe | win% | maker% | verdict |
|------|----------|----------|--------|------|--------|---------|
| 1 | B maker-ladder | +$1.05 | +0.01 | 37% | 100% | GO |
| 2 | E directional-FV (NEW) | -$3.10 | -0.04 | 37% | 100% | NO-GO |
| 3 | C world-class | -$14.75 | -0.38 | 42% | 100% | NO-GO |
| 4 | A conservative | -$22.70 | -0.57 | 21% | 100% | NO-GO |
| 5 | D taker | -$31.90 | -0.61 | 42% | 64% | NO-GO (worst) |
- At DEFAULT params E was the standout (-$22.65, 53% win, 100% maker vs others -$43..-50). Two contenders: B (maker spread) + E (directional value). Taker (D) consistently last.
- Selfcheck: 500 configs × 47 windows all bust-safe. All 5 wired into auto-optimize@288.
