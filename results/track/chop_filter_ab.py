#!/usr/bin/env python3
"""STEP 2b — the only principled, postOnly-compatible microprice use: DON'T OPEN INTO A STRONG TREND.

STEP1: imb predicts next-5s move, not outcome.  STEP2: using it to buy cheaper backfires (adverse).
Remaining hypothesis: strong directional flow (|imb| large) = the trending windows where one leg gets
stranded. So REFUSE to OPEN a leg on a side being dumped (imb <= -THETA); always allow HEDGE legs
(completing a pair is always good). Effect should be: skip the adverse opens => lower variance.

CAVEAT up front: only 6 windows. This is DIRECTIONAL evidence, not a tuned result. We do NOT optimize
THETA on 6 coin-flips (that is overfitting); we test one sensible value and read the direction + the
fill-level metrics (robust) more than the 6-window PnL (noisy).
"""
import json, glob, sys
TICK=0.01; TARGET=0.98; CLIP=5; CAP=10.0; HOLD=0.02
THETA=0.6   # |imbalance| beyond this on the side we'd OPEN = 'too trendy to open'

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
    cap=TARGET-opp_bid-TICK; p=min(ask-TICK,cap); p=round(max(p,bid)/TICK)*TICK
    if p<=0 or p>=ask-1e-9 or p>=1: return None
    return round(p,4)

def sim(bk, chop_filter):
    win=winner(bk); deployed=0.0; fills=[]; rest={}; skipped=0
    def imb(side,ubs,uas,dbs,das):
        b,a=(ubs,uas) if side=='U' else (dbs,das); t=b+a
        return (b-a)/t if t>0 else 0.0
    def post(side,is_open,ub,ua,db,da,ubs,uas,dbs,das):
        nonlocal deployed,skipped
        if deployed+CLIP*0.5>CAP: return
        if chop_filter and is_open and imb(side,ubs,uas,dbs,das) <= -THETA:
            skipped+=1; return            # refuse to OPEN a leg on a side being dumped
        if side=='U': ask,bid,opp_bid=ua,ub,db
        else:         ask,bid,opp_bid=da,db,ub
        p=agg_price(ask,bid,opp_bid)
        if p is not None: rest[side]=p
    for (t,ub,ua,db,da,ubs,uas,dbs,das) in bk:
        for side in list(rest.keys()):
            p=rest[side]; ask=ua if side=='U' else da
            if ask<=p+1e-9:
                fills.append((side,p)); deployed+=CLIP*p; del rest[side]
        nu=sum(1 for s,_ in fills if s=='U'); nd=sum(1 for s,_ in fills if s=='D')
        is_open = (nu==nd)                 # balanced => next fill OPENS a new pair; else it's a HEDGE
        want=('D' if nu>nd else 'U') if nu!=nd else ('U' if ub<=db else 'D')
        if not rest:
            post(want,is_open,ub,ua,db,da,ubs,uas,dbs,das)
        else:
            only=next(iter(rest)); bid=ub if only=='U' else db
            if only!=want or abs(bid-rest[only])>HOLD:
                del rest[only]; post(want,is_open,ub,ua,db,da,ubs,uas,dbs,das)
    pnl=sum((1.0 if s==win else 0.0)-p for (s,p) in fills)*CLIP
    nu=sum(1 for s,_ in fills if s=='U'); nd=sum(1 for s,_ in fills if s=='D')
    return fills,pnl,min(nu,nd),win,skipped

def run(paths):
    wins=[]
    for p in sorted(paths): wins+=load_windows(p)
    agg={'base':{'f':0,'pnl':0.0,'pr':0,'wpnl':[]},'chop':{'f':0,'pnl':0.0,'pr':0,'wpnl':[],'sk':0}}
    print(f"{'window':>8} {'win':>3} | {'BASE f/pr/pnl':>18} | {'CHOP-ONLY f/pr/pnl (skip)':>26}")
    for w in wins:
        fb,pb,prb,win,_=sim(w['bk'],False); fc,pc,prc,_,sk=sim(w['bk'],True)
        agg['base']['f']+=len(fb); agg['base']['pnl']+=pb; agg['base']['pr']+=prb; agg['base']['wpnl'].append(pb)
        agg['chop']['f']+=len(fc); agg['chop']['pnl']+=pc; agg['chop']['pr']+=prc; agg['chop']['wpnl'].append(pc); agg['chop']['sk']+=sk
        print(f"  ...{w['slug'][-4:]:>4} {win:>3} | {len(fb):>2}f {prb:>2}pr ${pb:>+6.2f}  | {len(fc):>2}f {prc:>2}pr ${pc:>+6.2f}  (skip {sk})")
    def stdev(xs):
        if len(xs)<2: return 0.0
        m=sum(xs)/len(xs); return (sum((x-m)**2 for x in xs)/(len(xs)-1))**0.5
    print(f"\n=== TOTALS over {len(wins)} windows  (THETA={THETA}) ===")
    for m,name in (('base','BASELINE (open any side)'),('chop','CHOP-ONLY (skip dumped-side opens)')):
        a=agg[m]
        extra=f", opens_skipped={a['sk']}" if m=='chop' else ""
        print(f"  {name:<34}: {a['f']:>3} fills, {a['pr']:>2} pairs, gross ${a['pnl']:+.2f}, "
              f"net-gas ${a['pnl']-0.10*a['f']:+.2f}, stdev/win ${stdev(a['wpnl']):.2f}{extra}")
    print(f"\n  => want: CHOP-ONLY has LOWER stdev (less risk) without much worse net. 6 windows = directional only.")

if __name__=='__main__':
    paths=glob.glob('results/track/clob-*.jsonl')
    if not paths: sys.exit("no recordings")
    run(paths)
