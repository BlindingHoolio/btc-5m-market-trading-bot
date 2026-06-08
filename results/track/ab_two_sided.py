#!/usr/bin/env python3
"""Offline A/B: ONE-SIDED (current bot) vs TWO-SIDED quoting, replayed over recorded CLOB book streams.

Reads results/track/clob-*.jsonl (book events). For each 5-min window it replays the real top-of-book
and simulates each strategy's maker fills + realized PnL against the window's actual winner (inferred
from the final book). SAME fill model for both → a fair comparison.

Fill model (consistent for both): a resting BUY on side S at price p fills the first time the side-S
ASK trades down to <= p (a trade-through to our level). Aggressive maker price = ask-tick, capped so the
pair stays < target. Re-quote when the best bid moves > 1 tick (mirrors the bot's hold-band).

PnL per window: sum over fills  (1 if fill.side==winner else 0) - fill.price , per share x shares.
Delta-neutral pairs net to ~ (1 - pair_cost); unhedged legs are directional (win/lose the stake).
"""
import json, glob, sys

TICK = 0.01
TARGET = 0.98      # pair-cost target
CLIP = 5           # shares per fill
CAP = 10.0         # $ deployed cap (net)
HOLD = 0.02        # re-quote only if best bid moved > this (hold-band, 2 ticks)

def load_windows(path):
    wins, cur = [], None
    for line in open(path):
        try: e = json.loads(line)
        except: continue
        ev = e.get('ev')
        if ev == 'meta':
            if cur: wins.append(cur)
            cur = {'slug': e.get('slug', '?'), 'books': []}
        elif ev == 'book' and cur is not None:
            ub, ua, db, da = e.get('ub'), e.get('ua'), e.get('db'), e.get('da')
            if None not in (ub, ua, db, da):
                cur['books'].append((e.get('t', 0.0), ub, ua, db, da))
    if cur: wins.append(cur)
    return [w for w in wins if len(w['books']) > 20]

def winner(books):
    # final book: the side whose bid is highest (~1.0) won
    _, ub, ua, db, da = books[-1]
    return 'U' if ub >= db else 'D'

def aggressive(side_ask, side_bid, opp_bid):
    """highest maker price < ask that keeps (this + opp_bid) < target, >= bid."""
    cap = TARGET - opp_bid - TICK
    p = min(side_ask - TICK, cap)
    p = round(max(p, side_bid) / TICK) * TICK
    if p <= 0 or p >= side_ask - 1e-9 or p >= 1: return None
    return round(p, 4)

def sim_window(books, two_sided):
    """Returns (fills:list[(side,price)], pnl). One resting order/side; two_sided keeps both."""
    win = winner(books)
    deployed = 0.0
    fills = []
    rest = {}            # side -> resting price (None = not resting)
    def try_post(side, ub, ua, db, da):
        nonlocal deployed
        if deployed + CLIP * 0.5 > CAP: return     # cap (approx, at mid)
        ask, bid = (ua, ub) if side == 'U' else (da, db)
        opp_bid = db if side == 'U' else ub
        p = aggressive(ask, bid, opp_bid)
        if p is not None: rest[side] = p
    for (t, ub, ua, db, da) in books:
        # 1) check fills on resting orders (ask traded to <= our price)
        for side in list(rest.keys()):
            p = rest[side]
            ask = ua if side == 'U' else da
            if ask <= p + 1e-9:
                fills.append((side, p)); deployed += CLIP * p; del rest[side]
        # 2) (re)post
        if two_sided:
            # keep a resting bid on BOTH sides whenever a profitable pair is postable
            for side in ('U', 'D'):
                if side not in rest:
                    try_post(side, ub, ua, db, da)
                else:  # re-quote if best bid moved > hold band
                    bid = ub if side == 'U' else db
                    if abs(bid - rest[side]) > HOLD: del rest[side]; try_post(side, ub, ua, db, da)
        else:
            # ONE order at a time: prefer the LIGHTER side (rebalance), else the cheaper side
            nu = sum(1 for s, _ in fills if s == 'U'); nd = sum(1 for s, _ in fills if s == 'D')
            want = ('D' if nu > nd else 'U') if nu != nd else ('U' if ub <= db else 'D')
            if not rest:
                try_post(want, ub, ua, db, da)
            else:
                only = next(iter(rest)); bid = ub if only == 'U' else db
                if only != want or abs(bid - rest[only]) > HOLD:
                    del rest[only]; try_post(want, ub, ua, db, da)
    # PnL: winner pays $1/share
    pnl = sum((1.0 if s == win else 0.0) - p for (s, p) in fills) * CLIP
    nu = sum(1 for s, _ in fills if s == 'U'); nd = sum(1 for s, _ in fills if s == 'D')
    pairs = min(nu, nd)
    return fills, pnl, pairs, win

def run(paths):
    tot = {'one': [0, 0.0, 0], 'two': [0, 0.0, 0]}  # fills, pnl, pairs
    nwin = 0
    print(f"{'window':>10} {'winner':>6} | {'1-sided f/pr/pnl':>22} | {'2-sided f/pr/pnl':>22}")
    for path in sorted(paths):
        for w in load_windows(path):
            nwin += 1
            f1, p1, pr1, win = sim_window(w['books'], two_sided=False)
            f2, p2, pr2, _ = sim_window(w['books'], two_sided=True)
            tot['one'][0] += len(f1); tot['one'][1] += p1; tot['one'][2] += pr1
            tot['two'][0] += len(f2); tot['two'][1] += p2; tot['two'][2] += pr2
            print(f"  ...{w['slug'][-4:]:>6} {win:>6} | {len(f1):>3}f {pr1:>2}pr ${p1:>+7.2f}    | {len(f2):>3}f {pr2:>2}pr ${p2:>+7.2f}")
    print(f"\n=== TOTALS over {nwin} windows ===")
    print(f"  ONE-SIDED: {tot['one'][0]} fills, {tot['one'][2]} pairs, PnL ${tot['one'][1]:+.2f}")
    print(f"  TWO-SIDED: {tot['two'][0]} fills, {tot['two'][2]} pairs, PnL ${tot['two'][1]:+.2f}")
    d = tot['two'][1] - tot['one'][1]
    print(f"  => TWO-SIDED is ${d:+.2f} {'BETTER' if d>0 else 'WORSE'} (gross, ex-gas). Gas ~$0.10/fill:")
    n1 = tot['one'][1] - 0.10*tot['one'][0]; n2 = tot['two'][1] - 0.10*tot['two'][0]
    print(f"     net-of-gas: ONE ${n1:+.2f}  TWO ${n2:+.2f}  => TWO {'BETTER' if n2>n1 else 'WORSE'} by ${n2-n1:+.2f}")

if __name__ == '__main__':
    paths = glob.glob('results/track/clob-*.jsonl')
    if not paths: sys.exit("no recordings in results/track/")
    run(paths)
