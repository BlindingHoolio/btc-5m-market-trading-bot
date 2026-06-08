export enum Side {
  Up = "Up",
  Down = "Down",
}

export namespace Side {
  export function other(s: Side): Side {
    return s === Side.Up ? Side.Down : Side.Up;
  }

  export function asStr(s: Side): string {
    return s === Side.Up ? "UP" : "DOWN";
  }

  export function fromTokenType(s: string): Side | undefined {
    const t = s.toLowerCase();
    if (t === "up") return Side.Up;
    if (t === "down") return Side.Down;
    return undefined;
  }
}

export function decisionBucketTs(tsUnix: number, intervalSec: number): number {
  const interval = Math.max(1, intervalSec);
  return Math.floor(tsUnix / interval) * interval;
}

export interface BookQuote {
  bid?: number;
  ask?: number;
  tsUnix: number;
}

export function bookMid(q: BookQuote): number | undefined {
  const { bid, ask } = q;
  if (bid != null && ask != null) return (bid + ask) / 2;
  if (bid != null) return bid;
  if (ask != null) return ask;
  return undefined;
}

export interface MarketBooks {
  tsUnix: number;
  up: BookQuote;
  down: BookQuote;
}

export function btcProxyChangePct(books: MarketBooks): number {
  const m = bookMid(books.up);
  return m != null ? (m - 0.5) * 2 : 0;
}

export function combinedAskSum(books: MarketBooks): number | undefined {
  const u = books.up.ask;
  const d = books.down.ask;
  if (u == null || d == null) return undefined;
  return u + d;
}

export interface Fill {
  side: Side;
  shares: number;
  price: number;
  tsUnix: number;
  isMaker: boolean;
}

/** Polymarket fee for one fill: fee = shares × rate × (p·(1−p))^exponent */
export function polymarketFillFee(
  shares: number,
  price: number,
  isMaker: boolean,
  takerFeeRate: number,
  makerFeeRate: number,
  feeExponent: number,
): number {
  const rate = isMaker ? makerFeeRate : takerFeeRate;
  if (rate <= 0 || price <= 0 || price >= 1 || shares <= 0) return 0;
  const variance = price * (1 - price);
  const curve =
    Math.abs(feeExponent - 1) < 1e-9 ? variance : Math.pow(variance, feeExponent);
  return shares * rate * curve;
}

export interface MarketResult {
  slug: string;
  startUnix: number;
  endUnix: number;
  fills: Fill[];
  winner?: Side;
  totalCost: number;
  payout: number;
  pnl: number;
  fees: number;
  pairCost: number;
  actualTraderPnl?: number;
  rewardsScore: number;
}

export interface BacktestSummary {
  markets: number;
  totalFills: number;
  totalPnl: number;
  totalFees: number;
  grossPnl: number;
  winRate: number;
  avgPnlPerMarket: number;
  avgPairCost: number;
  avgFillsPerMarket: number;
  traderPnl?: number;
}
