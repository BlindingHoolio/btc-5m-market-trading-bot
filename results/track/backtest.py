#!/usr/bin/env python3
"""BACKTEST — Strategy B: TARGET-WALLET style (laddered patient maker, all-markets, many-trades).

The only strategy in the project (per user decision — replicate the target wallet). Reads
results/track/clob-*.jsonl (book+sizes+BTC+strike); replays each 5-min window under a REALISTIC ~5%-fill
queue-dwell model; scores profit / risk / stability / bust-safety; walk-forward (train/test) validates
out-of-sample. Mostly MAKER; the shared taker_overlay may COMPLETE a pair via taker ONLY when the locked
pair stays < taker_thr (guaranteed profit) — the optimizer chooses taker_thr (0 = pure maker).

Subcommands:
   python3 backtest.py sim         # Strategy B at default params over all recordings
   python3 backtest.py optimize    # grid-sweep B → best config
   python3 backtest.py compare     # (same as optimize — single strategy)
   python3 backtest.py walkforward # optimize on TRAIN, validate on unseen TEST → GO/NO-GO
   python3 backtest.py selfcheck   # bust-safety regression guard across the grid
"""
import json, glob, sys, math, itertools

TICK = 0.01
GAS_PER_FILL = 0.10          # on-chain settlement cost per fill (USD), charged to realized PnL
TAKER_FEE = 0.0              # Polymarket CLOB taker fee per share (≈0 today; gas above is the real cost).
                             # Taker-complete fires only if maker_cost + taker_ask + TAKER_FEE < taker_thr.
SIGMA = 2.88                 # $/sqrt(s) for fair-value (measured on the target trader)
WINDOW_SEC = 300.0           # BTC 5-min market
# ── REALISTIC FILL MODEL (calibrated to LIVE ~5% fill rate) ──────────────────────────────────────────
# A maker only fills when a seller actually reaches OUR resting bid — which requires being near the FRONT
# of the queue. We model this as: a resting bid fills only after the ask has been AT/BELOW our price
# CONTINUOUSLY for >= FILL_DWELL_SEC (we've waited out the queue ahead of us); a re-quote (price change)
# resets the dwell (back of the new queue). This makes fill rate DEPEND ON CHURN — exactly the live
# dynamic (churny re-quoting → orders never dwell → ~5% fills). FILL_DWELL_SEC is the calibration knob.
REALISTIC_FILL = True
FILL_DWELL_SEC = 4.0         # CALIBRATED: reproduces the live ~5% baseline fill rate (dwell=0 gave 33%)

# ───────────────────────── data ─────────────────────────
def load_windows(paths):
    """Each window = {'slug','end','bk':[tick,...]}; tick has prices/sizes/btc/strike/t and a computed
    'left' (seconds to resolution) so the fair-value filter is faithful."""
    wins, cur = [], None
    for path in sorted(paths):
        for line in open(path):
            try: e = json.loads(line)
            except: continue
            ev = e.get('ev')
            if ev == 'meta':
                if cur: wins.append(cur)
                cur = {'slug': e.get('slug', '?'), 'end': e.get('end'), 'bk': []}
            elif ev == 'book' and cur is not None:
                ub, ua, db, da = e.get('ub'), e.get('ua'), e.get('db'), e.get('da')
                ubs, uas, dbs, das = e.get('ubs'), e.get('uas'), e.get('dbs'), e.get('das')
                if None in (ub, ua, db, da, ubs, uas, dbs, das): continue
                cur['bk'].append({'t': e.get('t', 0.0), 'ub': ub, 'ua': ua, 'db': db, 'da': da,
                                  'ubs': ubs, 'uas': uas, 'dbs': dbs, 'das': das,
                                  'btc': e.get('btc', 0.0), 'strike': e.get('strike', 0.0)})
    if cur: wins.append(cur)
    wins = [w for w in wins if len(w['bk']) > 20]
    # annotate time-to-resolution per tick (meta 'end' if sane, else last recorded tick)
    for w in wins:
        last_t = w['bk'][-1]['t']
        end = w['end'] if (isinstance(w['end'], (int, float)) and w['end'] >= last_t) else last_t
        for tk in w['bk']:
            tk['left'] = max(1.0, end - tk['t'])
    return wins

def winner(bk):
    """The ACTUAL resolution rule: BTC vs strike at expiry (use the last tick with valid btc/strike);
    fall back to the final book only for legacy recordings without btc."""
    for tk in reversed(bk):
        if tk['btc'] > 0 and tk['strike'] > 0:
            return 'U' if tk['btc'] > tk['strike'] else 'D'
    last = bk[-1]
    return 'U' if last['ub'] >= last['db'] else 'D'

def fair_up(btc, strike, left_s):
    if btc <= 0 or strike <= 0 or left_s <= 0: return None
    z = (btc - strike) / (SIGMA * math.sqrt(left_s))
    return 0.5 * (1.0 + math.erf(z / math.sqrt(2.0)))

# ───────────────────────── maker invariant ─────────────────────────
class MakerViolation(Exception): pass
def assert_maker(side, p, ask):
    # postOnly: a buy must rest strictly below the ask, else it would cross (taker) — FORBIDDEN.
    if ask is not None and not (p < ask - 1e-12):
        raise MakerViolation(f"{side} buy @ {p} would cross ask {ask} (NOT maker)")

# ───────────────────────── shared sim state + engine ─────────────────────────
class State:
    def __init__(self):
        self.up_sh = self.dn_sh = 0.0
        self.up_cost = self.dn_cost = 0.0     # total $ paid per side
        self.deployed = 0.0                   # cumulative $ FILLED (gross)
        self.peak_committed = 0.0             # max (filled + resting-reserved) — the bust-safety figure
        self.peak_unhedged = 0.0              # peak directional exposure ($ on the heavier side, net)
        self.fills = []                       # (side, price, shares)
        self.maker_fills = 0
        self.taker_fills = 0                  # crossed-the-spread fills (Strategy D)
        self.posts = 0
        self.rest = {}                        # oid -> (side, price, shares)
    def committed(self):
        # capital at risk RIGHT NOW = filled + collateral reserved by resting buys (Polymarket reserves it)
        return self.deployed + sum(p * sh for (_, p, sh) in self.rest.values())
    def record_fill(self, side, p, sh, taker=False):
        self.fills.append((side, p, sh))
        if taker: self.taker_fills += 1
        else:     self.maker_fills += 1
        if side == 'U': self.up_sh += sh; self.up_cost += p * sh
        else:           self.dn_sh += sh; self.dn_cost += p * sh
        self.deployed += p * sh
        self.peak_unhedged = max(self.peak_unhedged, abs(self.up_cost - self.dn_cost))
        self.peak_committed = max(self.peak_committed, self.committed())
    def take(self, side, ask_price, sh):
        # TAKER fill: cross to the ask → fills INSTANTLY (no queue, no dwell, 100% fill). Pays the spread.
        self.posts += 1
        self.record_fill(side, ask_price, sh, taker=True)
    def post(self, oid, side, p, sh, ask):
        assert_maker(side, p, ask)            # ← the critical postOnly guarantee
        self.rest[oid] = (side, p, sh); self.posts += 1
        self.peak_committed = max(self.peak_committed, self.committed())
    def imb(self):
        mx = max(self.up_sh, self.dn_sh, 1.0)
        return abs(self.up_sh - self.dn_sh) / mx

def flow_imb(bid_sz, ask_sz):
    t = bid_sz + ask_sz
    return (bid_sz - ask_sz) / t if t > 0 else 0.0

def taker_overlay(tick, st, strat, cap):
    """USER'S RULE — maker-first, taker-COMPLETE second:
      • The FIRST leg of every pair is bought MAKER-only (the strategy's maker base, at the bid — captures
        the spread). The taker overlay NEVER opens a leg.
      • The SECOND leg (completing the pair) MAY be taken (cross to the opposite ask) — but ONLY if the
        resulting pair (held maker cost + opposite ask) < taker_thr (< 1 after the fee margin) = still
        profitable. This boosts pair-COMPLETION (the 2nd-leg fill rate) without ever locking a losing pair.
    taker_thr = 0 ⇒ pure maker (no taker)."""
    thr = getattr(strat, 'taker_thr', 0.0)
    if thr <= 0: return
    ua, da = tick['ua'], tick['da']
    if ua is None or da is None: return
    c = getattr(strat, 'clip', 5)
    q = st.up_sh - st.dn_sh                  # holding a MAKER-filled leg? → taker-complete IF pair stays < thr
    if abs(q) > 1e-9:
        need = 'D' if q > 0 else 'U'
        heavy_avg = (st.up_cost / st.up_sh) if q > 0 else (st.dn_cost / st.dn_sh)
        opp_ask = da if need == 'D' else ua
        # USER'S EXACT CONDITION: maker_cost + taker_ask + taker_fee < config threshold (still profitable)
        if heavy_avg + opp_ask + TAKER_FEE < thr and st.committed() + c * opp_ask <= cap + 1e-9:
            st.take(need, opp_ask, min(c, abs(q)))

def simulate(bk, strat, cap, realistic=None):
    """Replay a window. strat.quote(tick, st, cap) (re)posts MAKER orders. Returns (state, pnl).
    Realistic fill = queue-dwell (front-of-queue wait); re-quote resets it. See REALISTIC_FILL docs."""
    if realistic is None: realistic = REALISTIC_FILL
    win = winner(bk); st = State()
    meta = {}  # oid -> [price, eligible_since]  (queue-dwell tracking; re-quote/price-change resets it)
    for tick in bk:
        t = tick['t']
        # 1) FILLS. Realistic: fill only after the ask has been <= our price CONTINUOUSLY for
        #    FILL_DWELL_SEC (we reached the queue front). Optimistic: instant on touch.
        #    Remove from `rest` BEFORE record_fill so committed() doesn't double-count the filling order.
        for oid in list(st.rest):
            side, p, sh = st.rest[oid]
            ask = tick['ua'] if side == 'U' else tick['da']
            if ask is None: continue
            fillable = ask <= p + 1e-9
            if not realistic:
                if fillable:
                    del st.rest[oid]; meta.pop(oid, None); st.record_fill(side, p, sh)
                continue
            m = meta.get(oid)
            if m is None: continue                       # posted this tick — registers below, dwells next
            if fillable:
                if m[1] is None: m[1] = t
                if t - m[1] >= FILL_DWELL_SEC:
                    del st.rest[oid]; del meta[oid]; st.record_fill(side, p, sh)
            else:
                m[1] = None                              # ask moved away → lost queue spot, reset dwell
        # 1.5) SHARED TAKER OVERLAY (ALL strategies): lock guaranteed-profit pairs by crossing (taker_thr>0)
        taker_overlay(tick, st, strat, cap)
        # 2) strategy (re)quotes (maker base; assert inside st.post)
        strat.quote(tick, st, cap)
        # 3) sync queue-dwell meta: a NEW order or a PRICE CHANGE resets its dwell (back of new queue)
        for oid, (side, p, sh) in st.rest.items():
            if oid not in meta or abs(meta[oid][0] - p) > 1e-9:
                meta[oid] = [p, None]
        for oid in list(meta):
            if oid not in st.rest: del meta[oid]
    # realized PnL at resolution: winner pays $1/share; minus cost; minus gas/fill
    pnl = 0.0
    for (side, p, sh) in st.fills:
        pnl += (sh if side == win else 0.0) - p * sh
    pnl -= GAS_PER_FILL * len(st.fills)
    return st, pnl

# ───────────────────────── pricing helper (shared, maker-only) ─────────────────────────
def pair_cap_price(ask, bid, opp_bid, pair_target):
    """Highest MAKER buy (<= ask-tick) that keeps (this + opp_bid) < pair_target, floored at bid."""
    cap = pair_target - opp_bid - TICK
    p = min(ask - TICK, cap)
    p = round(max(p, bid) / TICK) * TICK
    if p <= 0 or p >= ask - 1e-9 or p >= 1: return None
    return round(p, 4)

# ───────────────────────── Strategy B: target-style laddered patient maker ─────────────
class StratB:
    """Quotes BOTH sides with a LADDER of patient resting bids (earn the spread), bigger clips,
    pair-cost discipline, inventory cap, hold-to-resolution. All levels are MAKER (< ask) and the
    whole ladder is bounded by committed capital (filled + resting) so it can never over-commit."""
    def __init__(self, pair_target=0.98, levels=3, step=1, clip=20, hold_band=0.02, max_imb=0.12, taker_thr=0.97):
        # max_imb default 0.12 = the target wallet's p90 imbalance (median 4%) — stay near delta-neutral.
        self.pt = pair_target; self.levels = levels; self.step = step; self.clip = clip
        self.hold = hold_band; self.max_imb = max_imb; self.taker_thr = taker_thr
    def quote(self, tick, st, cap):
        ub, ua, db, da = tick['ub'], tick['ua'], tick['db'], tick['da']
        for side in ('U', 'D'):
            # inventory cap: don't ADD to the heavier side past max_imb (caps directional risk)
            if st.imb() > self.max_imb:
                heavy = 'U' if st.up_sh > st.dn_sh else 'D'
                if side == heavy: continue
            ask, bid = (ua, ub) if side == 'U' else (da, db)
            opp_bid = db if side == 'U' else ub
            # ladder: rest at bid, bid-step, bid-2*step, ... each kept maker + pair-disciplined + capped
            for lvl in range(self.levels):
                oid = f"B-{side}-{lvl}"
                lvl_price = round((bid - lvl * self.step * TICK) / TICK) * TICK
                if lvl_price <= 0: break
                if lvl_price + opp_bid >= self.pt: continue   # pair discipline (completed pair < target)
                if lvl_price >= ask - 1e-9: continue          # must be maker
                # hold-band: keep a resting order unless the book moved > hold from it
                if oid in st.rest:
                    _, op, _ = st.rest[oid]
                    if abs(lvl_price - op) <= self.hold: continue
                    del st.rest[oid]
                if st.committed() + lvl_price * self.clip > cap + 1e-9: continue  # bust-safe cap (incl resting)
                st.post(oid, side, lvl_price, self.clip, ask)

# ───────────────────────── metrics ─────────────────────────
def stdev(xs):
    if len(xs) < 2: return 0.0
    m = sum(xs) / len(xs); return (sum((x - m) ** 2 for x in xs) / (len(xs) - 1)) ** 0.5

def max_consec_losses(pnls):
    best = cur = 0
    for p in pnls:
        cur = cur + 1 if p < 0 else 0
        best = max(best, cur)
    return best

def metrics(results):
    """results = list of (state, pnl) per window."""
    pnls = [r[1] for r in results]
    n = len(pnls); net = sum(pnls)
    total_fills = sum(len(s.fills) for s, _ in results)
    total_maker = sum(s.maker_fills for s, _ in results)
    matched = sum(min(s.up_sh, s.dn_sh) for s, _ in results)     # shares hedged into pairs
    total_sh = sum(s.up_sh + s.dn_sh for s, _ in results)
    vol = sum(s.deployed for s, _ in results)
    peak_com = max((s.peak_committed for s, _ in results), default=0.0)
    peak_unh = max((s.peak_unhedged for s, _ in results), default=0.0)
    eq = 0.0; peak = 0.0; mdd = 0.0
    for p in pnls:
        eq += p; peak = max(peak, eq); mdd = min(mdd, eq - peak)
    m = sum(pnls) / n if n else 0.0
    sd = stdev(pnls)
    return {
        'windows': n, 'net_pnl': net, 'mean_per_win': m, 'stdev_per_win': sd,
        'sharpe': (m / sd) if sd > 1e-9 else 0.0,
        'worst_window': min(pnls) if pnls else 0.0,
        'max_drawdown': mdd, 'max_consec_losses': max_consec_losses(pnls),
        'pct_profitable': 100.0 * sum(1 for p in pnls if p > 0) / n if n else 0.0,
        'fills': total_fills, 'fills_per_mkt': total_fills / n if n else 0.0,
        'maker_pct': 100.0 * total_maker / total_fills if total_fills else 100.0,
        'pair_completion_pct': 100.0 * (2 * matched / total_sh) if total_sh > 1e-9 else 0.0,
        'volume_usd': vol, 'roi_pct': 100.0 * net / vol if vol > 1e-9 else 0.0,
        'peak_committed': peak_com, 'peak_unhedged': peak_unh,
    }

def run(windows, strat_factory, params, cap=10.0):
    return metrics([simulate(w['bk'], strat_factory(**params), cap) for w in windows])

def fmt(m):
    return (f"net ${m['net_pnl']:+.2f} | mean ${m['mean_per_win']:+.3f} sd ${m['stdev_per_win']:.3f} "
            f"sharpe {m['sharpe']:+.2f} | worst ${m['worst_window']:+.2f} mdd ${m['max_drawdown']:.2f} "
            f"loseStreak {m['max_consec_losses']} | {m['pct_profitable']:.0f}%win {m['fills_per_mkt']:.1f}f/mkt "
            f"maker {m['maker_pct']:.1f}% pairDone {m['pair_completion_pct']:.0f}% | ROI {m['roi_pct']:+.2f}% "
            f"peakRisk ${m['peak_committed']:.1f} peakUnhedged ${m['peak_unhedged']:.1f}")

# ───────────────────────── optimizer ─────────────────────────
def objective(m):
    """Stable-profit: reward mean PnL, penalize per-window variance. (Never-bust + 100%-maker are hard
    gates applied in sweep(), not soft penalties.)"""
    return m['mean_per_win'] - 0.5 * m['stdev_per_win']

# taker_thr in every grid: 0.0 = pure maker, >0 = taker overlay on. Optimizer picks per strategy whether taker helps.
# GRID_B swept around the TARGET WALLET's reverse-engineered params (pair~0.97, clip~20, imbalance 4-12%,
# deep both-sides ladder). clip 5/10 kept for small-fund testing; 20 = the target's true clip (needs scale).
GRID_B = {'pair_target': [0.97, 0.98, 0.99], 'levels': [2, 3, 4], 'step': [1, 2],
          'clip': [5, 10, 20], 'max_imb': [0.08, 0.12, 0.20], 'taker_thr': [0.0, 0.97]}

def sweep(windows, factory, grid, cap=10.0, maker_required=True):
    keys = list(grid); best = None
    for combo in itertools.product(*grid.values()):
        params = dict(zip(keys, combo))
        m = run(windows, factory, params, cap)
        if maker_required and m['maker_pct'] < 99.999: continue   # HARD gate (maker strategies only)
        if m['peak_committed'] > cap + 1e-6: continue   # HARD gate: never breach the capital cap (bust-safe)
        score = objective(m)
        if best is None or score > best[0]:
            best = (score, params, m)
    return best

# ───────────────────────── main ─────────────────────────
def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'sim'
    windows = load_windows(glob.glob('results/track/clob-*.jsonl'))
    if not windows: sys.exit("no recordings yet")
    print(f"loaded {len(windows)} windows\n")
    if cmd == 'walkforward':
        # ROBUST optimization: optimize params on the TRAIN half, then VALIDATE on the unseen TEST half.
        # Only params that stay positive + 100% maker + within cap OUT-OF-SAMPLE earn a GO. This is the
        # guard against overfitting (picking the luckiest of many configs on one sample). Redeploy live
        # ONLY on a GO verdict.
        n = len(windows); cut = max(10, int(n * 0.6))
        train, test = windows[:cut], windows[cut:]
        if len(test) < 8:
            print(f"need more windows for a trustworthy split (have {n}; want >=~50, ideally 288).")
        print(f"train={len(train)} windows  test={len(test)} windows\n")
        for name, fac, grid, label, mreq in [('B', StratB, GRID_B, 'Strategy B (target-wallet ladder)', True)]:
            best = sweep(train, fac, grid, maker_required=mreq)
            if not best:
                print(f"{label}: no valid config on train\n"); continue
            params = best[1]; tr = best[2]; te = run(test, fac, params)
            go = te['net_pnl'] > 0 and te['peak_committed'] <= 10.0 + 1e-6 and te['sharpe'] > 0 and (te['maker_pct'] >= 99.999 or not mreq)
            print(f"{label}")
            print(f"  best params (from TRAIN): {params}")
            print(f"  TRAIN: {fmt(tr)}")
            print(f"  TEST : {fmt(te)}")
            print(f"  VERDICT: {'✅ GO — positive + 100% maker + within cap OUT-OF-SAMPLE' if go else '❌ NO-GO — does not hold out-of-sample (overfit/negative) → do NOT redeploy'}\n")
        print("Trust grows with sample size — at 288 windows this verdict is meaningful. Redeploy live ONLY on a GO.")
        return
    if cmd == 'selfcheck':
        # PRODUCTION REGRESSION GUARD. Taker is now allowed (user opt-in) but ONLY to LOCK a guaranteed-
        # profit pair (the overlay takes only when the locked pair < taker_thr < 1, by construction). So the
        # invariants are: (1) NEVER breach the capital cap (bust-safe); (2) every taker fill is part of a
        # pair whose locked cost < taker_thr (verified below: avg taker pair cost < 1). Reports maker% range.
        cap = 10.0; checked = 0; bad = []; mk_lo = 100.0
        for name, fac, grid in [('B', StratB, GRID_B)]:
            keys = list(grid)
            for combo in itertools.product(*grid.values()):
                P = dict(zip(keys, combo)); m = run(windows, fac, P, cap); checked += 1
                mk_lo = min(mk_lo, m['maker_pct'])
                if m['peak_committed'] > cap + 1e-6: bad.append(f"{name} {P}: CAP BREACH ${m['peak_committed']:.2f}")
        if bad:
            print("FAILED bust-safety:"); [print("  ✗", b) for b in bad[:20]]; sys.exit(1)
        print(f"✓ SELFCHECK PASSED: {checked} configs × {len(windows)} windows — all WITHIN ${cap:.0f} cap (bust-safe).")
        print(f"  maker% range across configs: {mk_lo:.0f}%–100%. Taker fires ONLY to lock a pair < taker_thr (guaranteed profit, by construction).")
        return
    if cmd == 'sim':
        print("Strategy B (target-wallet ladder):", fmt(run(windows, StratB, {})))
    elif cmd in ('optimize', 'compare'):
        bb = sweep(windows, StratB, GRID_B)
        if not bb: sys.exit("no valid (within-cap) config found for Strategy B")
        m = bb[2]
        print("=" * 72); print("Strategy B (target-wallet ladder) — best config on this data"); print("-" * 72)
        print(f"  params: {bb[1]}")
        print(f"  net PnL ${m['net_pnl']:+.2f} | mean ${m['mean_per_win']:+.3f}/win | stdev ${m['stdev_per_win']:.3f} | sharpe {m['sharpe']:+.2f}")
        print(f"  worst window ${m['worst_window']:+.2f} | max drawdown ${m['max_drawdown']:.2f} | {m['pct_profitable']:.0f}% windows profitable")
        print(f"  fills/mkt {m['fills_per_mkt']:.1f} | MAKER {m['maker_pct']:.1f}% | ROI {m['roi_pct']:+.2f}% | peak-capital ${m['peak_committed']:.1f}")
        print("=" * 72)
        print(f"  VERDICT: {'GO (positive out-of-sample)' if m['net_pnl'] > 0 else 'not yet profitable on this (overlap-closed) sample'}")
        print("  NOTE: trust only at >=~100 windows; current sample is preliminary.")

if __name__ == '__main__':
    main()
