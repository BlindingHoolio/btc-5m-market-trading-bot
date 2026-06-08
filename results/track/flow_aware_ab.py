#!/usr/bin/env python3
"""STEP 2 — A/B: does MICROPRICE flow-aware entry pricing beat the current aggressive posting?

Given STEP1: the imbalance signal predicts the next ~5s mid move (~2-3c) but NOT the window outcome.
So the lever microprice can pull is ENTRY PRICE, not outcome. Hypothesis: when flow says the side is
about to DROP (imb very negative), don't grab the ask now — post lower and let the dip come to us
=> cheaper fills => fatter per-pair edge. When flow is neutral/up, behave like today (grab ask-tick).

Same fill model + cap + side-selection as ab_two_sided.py so the only variable is the POST PRICE rule.
Fill: a resting BUY on side S at price p fills the first time side-S ASK <= p. PnL: winner pays $1/sh.
We report avg fill price + per-pair cost (robust, many fills) AND gross/net PnL + cross-window stdev
(noisy at 6 windows, but stdev speaks to 'stable').
"""
import json, glob, sys
TICK=0.01; TARGET=0.98; CLIP=5; CAP=10.0; HOLD=0.02
THETA=0.5   # |imbalance| beyond this = 'strong directional flow'

def load_windows(path):
    wins,cur=[],None
    for line in open(path):
        try: e=json.loads(line)
        except: continue
        if e.get('ev')=='meta':
            if cur: wins.append(cur)
            cur={'slug':e.get('slug','?'),'bk':[]}
        elif e.get('ev')=='book' and cur is not None:
            ub,ua,db,da=e.get('ub'),e.get('ua'),e.get('db'),e.get('da')
            uas,ubs,das,dbs=e.get('uas'),e.get('ubs'),e.get('das'),e.get('dbs')
            if None not in (ub,ua,db,da,uas,ubs,das,dbs):
                cur['bk'].append((e.get('t',0.0),ub,ua,db,da,ubs,uas,dbs,das))
    if cur: wins.append(cur)
    return [w for w in wins if len(w['bk'])>20]

def winner(bk):
    _,ub,ua,db,da,*_=bk[-1]; return 'U' if ub>=db else 'D'

def agg_price(ask,bid,opp_bid):
    """current bot: highest maker price < ask keeping pair<target, >=bid."""
    cap=TARGET-opp_bid-TICK; p=min(ask-TICK,cap); p=round(max(p,bid)/TICK)*TICK
    if p<=0 or p>=ask-1e-9 or p>=1: return None
    return round(p,4)

def flow_price(ask,bid,opp_bid,bid_sz,ask_sz):
    """flow-aware: if strong SELL pressure (imb<=-THETA, side about to drop) post LOW (let dip come);
    else behave like aggressive. Always postOnly, pair<target, >=bid."""
    tot=bid_sz+ask_sz
    imb=(bid_sz-ask_sz)/tot if tot>0 else 0.0
    cap=TARGET-opp_bid-TICK
    if imb<=-THETA:
        p=min(bid,cap)            # patient: rest at bid, wait for the predicted dip to fill us cheaper
    else:
        p=min(ask-TICK,cap)       # aggressive: grab it before it rises
    p=round(max(p,0.0)/TICK)*TICK
    if p<=0 or p>=ask-1e-9 or p>=1: return None
    return round(p,4)

def sim(bk, mode):
    win=winner(bk); deployed=0.0; fills=[]; rest={}
    def post(side,ub,ua,db,da,ubs,uas,dbs,das):
        nonlocal deployed
        if deployed+CLIP*0.5>CAP: return
        if side=='U': ask,bid,opp_bid,bsz,asz=ua,ub,db,ubs,uas
        else:         ask,bid,opp_bid,bsz,asz=da,db,ub,dbs,das
        p=agg_price(ask,bid,opp_bid) if mode=='base' else flow_price(ask,bid,opp_bid,bsz,asz)
        if p is not None: rest[side]=p
    for (t,ub,ua,db,da,ubs,uas,dbs,das) in bk:
        for side in list(rest.keys()):
            p=rest[side]; ask=ua if side=='U' else da
            if ask<=p+1e-9:
                fills.append((side,p)); deployed+=CLIP*p; del rest[side]
        # ONE order at a time, prefer lighter side (rebalance), else cheaper
        nu=sum(1 for s,_ in fills if s=='U'); nd=sum(1 for s,_ in fills if s=='D')
        want=('D' if nu>nd else 'U') if nu!=nd else ('U' if ub<=db else 'D')
        if not rest:
            post(want,ub,ua,db,da,ubs,uas,dbs,das)
        else:
            only=next(iter(rest)); bid=ub if only=='U' else db
            if only!=want or abs(bid-rest[only])>HOLD:
                del rest[only]; post(want,ub,ua,db,da,ubs,uas,dbs,das)
    pnl=sum((1.0 if s==win else 0.0)-p for (s,p) in fills)*CLIP
    nu=sum(1 for s,_ in fills if s=='U'); nd=sum(1 for s,_ in fills if s=='D')
    return fills,pnl,min(nu,nd),win

def run(paths):
    wins=[]
    for p in sorted(paths): wins+=load_windows(p)
    agg={'base':{'f':0,'pnl':0.0,'pr':0,'px':[],'wpnl':[]},
         'flow':{'f':0,'pnl':0.0,'pr':0,'px':[],'wpnl':[]}}
    print(f"{'window':>8} {'win':>3} | {'BASE f/pr/pnl':>20} | {'FLOW f/pr/pnl':>20}")
    for w in wins:
        fb,pb,prb,win=sim(w['bk'],'base'); ff,pf,prf,_=sim(w['bk'],'flow')
        for m,(fl,pn,pr) in (('base',(fb,pb,prb)),('flow',(ff,pf,prf))):
            a=agg[m]; a['f']+=len(fl); a['pnl']+=pn; a['pr']+=pr
            a['px']+=[p for _,p in fl]; a['wpnl'].append(pn)
        print(f"  ...{w['slug'][-4:]:>4} {win:>3} | {len(fb):>2}f {prb:>2}pr ${pb:>+6.2f}   | {len(ff):>2}f {prf:>2}pr ${pf:>+6.2f}")
    def stdev(xs):
        if len(xs)<2: return 0.0
        m=sum(xs)/len(xs); return (sum((x-m)**2 for x in xs)/(len(xs)-1))**0.5
    print(f"\n=== TOTALS over {len(wins)} windows  (THETA={THETA}) ===")
    for m,name in (('base','BASELINE (aggressive ask-tick)'),('flow','FLOW-AWARE (microprice)')):
        a=agg[m]; avgpx=sum(a['px'])/len(a['px']) if a['px'] else 0
        print(f"  {name:<32}: {a['f']:>3} fills, {a['pr']:>2} pairs, avg_fill_px={avgpx:.3f}, "
              f"gross ${a['pnl']:+.2f}, net-gas ${a['pnl']-0.10*a['f']:+.2f}, stdev/win ${stdev(a['wpnl']):.2f}")
    db=agg['flow']['pnl']-agg['base']['pnl']
    print(f"\n  => FLOW-AWARE gross is ${db:+.2f} vs baseline. avg-fill-price delta = "
          f"{(sum(agg['flow']['px'])/max(1,len(agg['flow']['px']))) - (sum(agg['base']['px'])/max(1,len(agg['base']['px']))):+.4f} "
          f"(negative = cheaper entries = fatter edge).")
    print("  NOTE: 6 windows => PnL is noisy (6 coin-flips); avg-fill-price is the robust metric.")

if __name__=='__main__':
    paths=glob.glob('results/track/clob-*.jsonl')
    if not paths: sys.exit("no recordings")
    run(paths)
