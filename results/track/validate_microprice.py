#!/usr/bin/env python3
"""STEP 1 — does the microprice / order-flow imbalance signal PREDICT short-horizon moves on OUR book?

Before building any microprice guard we must prove the signal has edge on THIS market's recordings.
If imbalance(t) does not predict mid(t+Δ), the guard is noise and we should NOT build it.

Book is binary + complementary (ub+da=1, ubs=das) → ONE signal. We measure it on the Up side:
  mid_up   = (ub+ua)/2
  micro_up = (ub*uas + ua*ubs)/(ubs+uas)        # Stoikov size-weighted microprice
  imb_up   = (ubs-uas)/(ubs+uas)  in [-1,1]      # >0 = bid-heavy = upward pressure
  signal   = micro_up - mid_up                    # >0 predicts up, <0 predicts down (the claim)

Tests:
  (A) Forward predictiveness: bucket ticks by imbalance, mean forward mid-move at Δ=5s/10s.
      Monotone increasing => signal predicts direction (the property the guard relies on).
  (B) Adverse-fill detection: at every moment a resting aggressive BUY would fill (ask ticks down to us),
      was the signal NEGATIVE (warning "this side is falling")? A good signal flags the fills that
      then LOSE (side != winner) while sparing the fills that WIN.
  (C) Winner prediction from late-window mean imbalance.
"""
import json, glob, sys
TICK = 0.01

def load_windows(path):
    wins, cur = [], None
    for line in open(path):
        try: e = json.loads(line)
        except: continue
        if e.get('ev') == 'meta':
            if cur: wins.append(cur)
            cur = {'slug': e.get('slug','?'), 'bk': []}
        elif e.get('ev') == 'book' and cur is not None:
            t=e.get('t'); ub,ua=e.get('ub'),e.get('ua'); uas,ubs=e.get('uas'),e.get('ubs')
            db=e.get('db')
            if None not in (t,ub,ua,uas,ubs) and (ubs+uas)>0:
                mid=(ub+ua)/2.0
                micro=(ub*uas+ua*ubs)/(ubs+uas)
                imb=(ubs-uas)/(ubs+uas)
                cur['bk'].append({'t':t,'ub':ub,'ua':ua,'mid':mid,'micro':micro,'imb':imb,'sig':micro-mid,'db':db})
    if cur: wins.append(cur)
    return [w for w in wins if len(w['bk'])>40]

def fwd_mid(bk, i, dt):
    """mid at first tick >= bk[i].t + dt, else None"""
    target = bk[i]['t'] + dt
    for j in range(i+1, len(bk)):
        if bk[j]['t'] >= target: return bk[j]['mid']
    return None

def winner(bk):
    return 'U' if bk[-1]['mid'] >= 0.5 else 'D'

def main(paths):
    wins=[]
    for p in sorted(paths): wins += load_windows(p)
    if not wins: sys.exit("no usable windows")
    print(f"loaded {len(wins)} windows\n")

    # ---- (A) forward predictiveness by imbalance bucket ----
    print("=== (A) Forward mid-move by order-flow-imbalance bucket (does imbalance predict direction?) ===")
    for dt in (5.0, 10.0):
        buckets = {}  # bucket -> [forward moves]
        for w in wins:
            bk=w['bk']
            for i in range(len(bk)):
                fm = fwd_mid(bk, i, dt)
                if fm is None: continue
                b = round(bk[i]['imb']*4)/4  # bucket to nearest 0.25
                buckets.setdefault(b, []).append(fm - bk[i]['mid'])
        print(f"  Δ={dt:>4.0f}s   imbalance ->  mean_fwd_move (n)")
        for b in sorted(buckets):
            v=buckets[b]; m=sum(v)/len(v)
            bar = '#'*int(abs(m)/0.002)
            print(f"    imb {b:>+5.2f} : {m:>+7.4f}  (n={len(v):>5})  {bar}")
        print()

    # ---- (B) adverse-fill detection ----
    print("=== (B) Would a NEGATIVE signal flag the LOSING fills (adverse selection) but spare WINNERS? ===")
    # Replay: an aggressive resting BUY on side S fills when the side ASK ticks down to <= our price.
    # We approximate: a 'fill event' on Up = ua decreases vs previous tick (ask traded down).
    # At each fill, record (signal just before, did this side WIN?).
    win_sig=[]; lose_sig=[]
    for w in wins:
        bk=w['bk']; win=winner(bk)
        for i in range(1,len(bk)):
            # Up ask ticked down => a resting Up buy near there would fill
            if bk[i]['ua'] < bk[i-1]['ua'] - 1e-9:
                s=bk[i-1]['sig']
                (win_sig if win=='U' else lose_sig).append(s)
            # Down ask ticked down (=Up bid ticked up) => resting Down buy fills
            if (1-bk[i]['ub']) < (1-bk[i-1]['ub']) - 1e-9:   # down ask = 1-ub
                s=-bk[i-1]['sig']  # down-side signal = -up signal
                (win_sig if win=='D' else lose_sig).append(s)
    def stats(xs):
        if not xs: return (0,0,0)
        n=len(xs); neg=sum(1 for x in xs if x< -0.0005); return (n, sum(xs)/n, neg/n)
    nw,mw,fw = stats(win_sig); nl,ml,fl = stats(lose_sig)
    print(f"  fills whose side WON : n={nw:>5}  mean_signal={mw:>+.4f}  %signal<0(warned)={fw:.0%}")
    print(f"  fills whose side LOST: n={nl:>5}  mean_signal={ml:>+.4f}  %signal<0(warned)={fl:.0%}")
    print(f"  => a useful guard wants LOST fills to carry MORE-negative signal than WON fills.")
    print(f"     separation (mean_won - mean_lost) = {mw-ml:>+.4f}  (positive = signal separates good/bad fills)\n")

    # ---- (C) winner prediction from late-window mean imbalance ----
    print("=== (C) Does late-window (last 90s) mean imbalance predict the winner? ===")
    correct=0; tot=0
    for w in wins:
        bk=w['bk']; tend=bk[-1]['t']
        late=[x['imb'] for x in bk if x['t']>=tend-90]
        if len(late)<5: continue
        m=sum(late)/len(late); pred='U' if m>0 else 'D'
        tot+=1; correct += (pred==winner(bk))
    if tot: print(f"  predicted {correct}/{tot} = {correct/tot:.0%} (50% = no signal)\n")

if __name__=='__main__':
    paths=glob.glob('results/track/clob-*.jsonl')
    if not paths: sys.exit("no recordings in results/track/")
    main(paths)
