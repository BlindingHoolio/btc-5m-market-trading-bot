import { Side } from "../models.js";
import {
  ClobWrapper,
  geocheck,
  MIN_ORDER_SHARES,
  tickRoundDown,
  type ApiKeyCreds,
} from "./clob/client.js";

export interface SubmitResult {
  ok: boolean;
  orderId?: string;
  price: number;
  size: number;
  notional: number;
}

class RestingIds {
  up?: string;
  down?: string;

  get(side: Side): string | undefined {
    return side === Side.Up ? this.up : this.down;
  }

  set(side: Side, id: string | undefined): void {
    if (side === Side.Up) this.up = id;
    else this.down = id;
  }

  take(side: Side): string | undefined {
    const id = this.get(side);
    this.set(side, undefined);
    return id;
  }

  ids(): string[] {
    return [this.up, this.down].filter((x): x is string => x != null);
  }

  clear(): void {
    this.up = undefined;
    this.down = undefined;
  }

  has(id: string): boolean {
    return this.up === id || this.down === id;
  }
}

function nowSecs(): number {
  return Math.floor(Date.now() / 1000);
}

function tail(s: string, n: number): string {
  return s.slice(Math.max(0, s.length - n));
}

/** Order executor — paper or live via CLOB wrapper. */
export class Executor {
  live: boolean;
  spentUsd = 0;
  sent = 0;

  private maxOrderUsd: number;
  private maxOrders: number;
  private maxTotalUsd: number;
  private paperSeq = 0;
  private resting = new RestingIds();
  private allOrderIds = new Set<string>();
  private takerInFlight = new Set<Side>();
  private clob?: ClobWrapper;
  private stopClobHeartbeat?: () => void;
  private tickCache = new Map<string, number>();
  private windowEnd = 0;

  constructor(
    live: boolean,
    maxOrderUsd: number,
    maxOrders: number,
    maxTotalUsd?: number,
  ) {
    this.live = live;
    this.maxOrderUsd = maxOrderUsd;
    this.maxOrders = maxOrders;
    this.maxTotalUsd = maxTotalUsd ?? maxOrders * maxOrderUsd;
  }

  static async newLive(
    maxOrderUsd: number,
    maxOrders: number,
    maxTotalUsd: number | undefined,
    key: string,
  ): Promise<Executor> {
    await geocheck();
    const clob = await ClobWrapper.connect({ key });
    console.warn(
      `SIGNER EOA=${clob.signerAddress} funder=${clob.funder} sig_type=${clob.signatureType}`,
    );
    try {
      await clob.cancelAll();
    } catch (e) {
      console.warn(`startup cancel_all failed (continuing): ${e}`);
    }
    const maxTotal = maxTotalUsd ?? maxOrders * maxOrderUsd;
    console.warn(
      `EXECUTOR LIVE — REAL MONEY | max $${maxOrderUsd}/order, ${maxOrders} orders, $${maxTotal.toFixed(0)} total`,
    );
    const ex = new Executor(true, maxOrderUsd, maxOrders, maxTotal);
    ex.clob = clob;
    ex.stopClobHeartbeat = clob.startHeartbeat();
    return ex;
  }

  /** Cancel resting orders and stop CLOB heartbeat. */
  async shutdown(): Promise<void> {
    this.stopClobHeartbeat?.();
    this.stopClobHeartbeat = undefined;
    this.clob?.stopHeartbeat();
    await this.cancelAll();
  }

  apiCreds(): ApiKeyCreds | undefined {
    return this.clob?.creds;
  }

  isOurOrder(orderId: string): boolean {
    return this.allOrderIds.has(orderId) || this.resting.has(orderId);
  }

  setWindowEnd(end: number): void {
    this.windowEnd = end;
  }

  private capSize(price: number, size: number): number {
    const notional = price * size;
    if (notional <= this.maxOrderUsd) return size;
    return Math.max(0, this.maxOrderUsd / Math.max(price, 1e-6));
  }

  private async tick(token: string): Promise<number> {
    const cached = this.tickCache.get(token);
    if (cached != null) return cached;
    const t = this.clob ? await this.clob.tickSize(token) : 0.01;
    this.tickCache.set(token, t);
    return t;
  }

  private prepSize(px: number, shares: number): number {
    let size = Math.round(this.capSize(px, shares) * 100) / 100;
    if (size > 0 && size < MIN_ORDER_SHARES) {
      const minNotional = px * MIN_ORDER_SHARES;
      if (minNotional <= this.maxOrderUsd + 1e-9) {
        size = MIN_ORDER_SHARES;
      } else {
        console.warn(
          `skip: ${size.toFixed(2)} shares below min ${MIN_ORDER_SHARES} and bump would exceed cap`,
        );
        size = 0;
      }
    }
    return size;
  }

  private canSpend(notional: number): boolean {
    if (this.sent >= this.maxOrders) {
      console.warn(`MAX ORDERS (${this.maxOrders}) reached — refusing (kill switch)`);
      return false;
    }
    if (this.spentUsd + notional > this.maxTotalUsd + 1e-9) {
      console.warn(
        `MAX TOTAL $${this.maxTotalUsd.toFixed(0)} reached (spent $${this.spentUsd.toFixed(2)}) — refusing`,
      );
      return false;
    }
    return true;
  }

  async submit(
    side: Side,
    token: string,
    price: number,
    shares: number,
  ): Promise<SubmitResult> {
    const tick = await this.tick(token);
    const px = tickRoundDown(price, tick);
    const size = this.prepSize(px, shares);
    const notional = px * size;
    const none: SubmitResult = { ok: false, price: px, size, notional };

    if (size <= 0 || px <= 0 || px >= 1) return none;
    if (!this.canSpend(notional)) return none;

    const existing = this.resting.get(side);
    if (existing) {
      await this.cancelSide(side);
    }

    if (!this.clob) {
      this.paperSeq += 1;
      this.sent += 1;
      this.spentUsd += notional;
      const id = `paper-${this.paperSeq}`;
      this.resting.set(side, id);
      this.allOrderIds.add(id);
      console.info(
        `PAPER GTD BUY ${Side.asStr(side)} …${tail(token, 6)} ${size.toFixed(2)}@${px.toFixed(4)} ($${notional.toFixed(2)}) id=${id}`,
      );
      return { ok: true, orderId: id, price: px, size, notional };
    }

    const now = nowSecs();
    let expiration: number;
    if (this.windowEnd > 0) {
      if (this.windowEnd < now + 62) {
        console.warn(
          "skip submit: <62s to window end — cannot rest a valid GTD this close to resolution",
        );
        return none;
      }
      expiration = Math.min(now + 120, this.windowEnd);
    } else {
      expiration = now + 120;
    }

    const resp = await this.clob.submitOrder({
      tokenId: token,
      price: px,
      size,
      expiration,
    });

    if (resp.success || resp.orderId) {
      this.sent += 1;
      this.spentUsd += notional;
      if (resp.orderId) {
        this.resting.set(side, resp.orderId);
        this.allOrderIds.add(resp.orderId);
      }
      console.info(
        `LIVE GTD BUY ${Side.asStr(side)} …${tail(token, 6)} ${size.toFixed(2)}@${px.toFixed(4)} ($${notional.toFixed(2)}) id=…${tail(resp.orderId ?? "", 8)}`,
      );
      return {
        ok: true,
        orderId: resp.orderId,
        price: px,
        size,
        notional,
      };
    }

    console.error(`LIVE order rejected: ${resp.errorMsg ?? resp.status ?? "unknown"}`);
    return none;
  }

  /** FOK market cross for urgent hedges (live only). */
  async submitTaker(
    side: Side,
    token: string,
    price: number,
    shares: number,
  ): Promise<SubmitResult> {
    const tick = await this.tick(token);
    const px = tickRoundDown(price, tick);
    const size = this.prepSize(px, shares);
    const notional = px * size;
    const none: SubmitResult = { ok: false, price: px, size, notional };

    if (size <= 0 || px <= 0 || px >= 1) return none;
    if (!this.canSpend(notional)) return none;
    if (this.takerInFlight.has(side)) {
      console.warn(`taker in-flight ${Side.asStr(side)} — skip duplicate`);
      return none;
    }

    await this.cancelSide(side);

    if (!this.clob) {
      this.paperSeq += 1;
      this.sent += 1;
      this.spentUsd += notional;
      this.takerInFlight.add(side);
      const id = `paper-taker-${this.paperSeq}`;
      this.allOrderIds.add(id);
      console.info(
        `PAPER TAKER BUY ${Side.asStr(side)} …${tail(token, 6)} ${size.toFixed(2)}@${px.toFixed(4)} ($${notional.toFixed(2)})`,
      );
      return { ok: true, orderId: id, price: px, size, notional };
    }

    const resp = await this.clob.submitMarketBuy(token, notional);
    if (resp.success || resp.orderId) {
      this.sent += 1;
      this.spentUsd += notional;
      this.takerInFlight.add(side);
      if (resp.orderId) this.allOrderIds.add(resp.orderId);
      console.info(
        `LIVE TAKER BUY ${Side.asStr(side)} …${tail(token, 6)} ~${size.toFixed(2)}@${px.toFixed(4)} ($${notional.toFixed(2)}) id=…${tail(resp.orderId ?? "", 8)}`,
      );
      return { ok: true, orderId: resp.orderId, price: px, size, notional };
    }

    console.error(`LIVE taker rejected: ${resp.errorMsg ?? resp.status ?? "unknown"}`);
    return none;
  }

  noteFill(side: Side): void {
    this.takerInFlight.delete(side);
    const id = this.resting.take(side);
    if (id) this.allOrderIds.delete(id);
  }

  onOrderCancelled(orderId: string, side?: Side): void {
    this.allOrderIds.delete(orderId);
    if (side != null) {
      const cur = this.resting.get(side);
      if (cur === orderId) this.resting.set(side, undefined);
    } else if (this.resting.up === orderId) {
      this.resting.set(Side.Up, undefined);
    } else if (this.resting.down === orderId) {
      this.resting.set(Side.Down, undefined);
    }
  }

  async cancelSide(side: Side): Promise<void> {
    const id = this.resting.take(side);
    if (!id) return;
    this.allOrderIds.delete(id);
    if (!this.clob) {
      console.info(`PAPER CANCEL ${Side.asStr(side)} -> ${id}`);
      return;
    }
    try {
      const ok = await this.clob.cancel(id);
      console.info(`LIVE CANCEL ${Side.asStr(side)} id=…${tail(id, 8)} confirmed=${ok}`);
    } catch (e) {
      console.error(`LIVE cancel error id=…${tail(id, 8)}: ${e}`);
    }
  }

  async cancelAll(): Promise<void> {
    const ids = this.resting.ids();
    this.resting.clear();
    for (const id of ids) this.allOrderIds.delete(id);
    if (this.clob) {
      try {
        await this.clob.cancelAll();
      } catch (e) {
        console.error(`LIVE cancel_all error: ${e}`);
      }
    } else if (ids.length > 0) {
      console.info(`PAPER CANCEL ALL (${ids.length} orders)`);
    }
    this.allOrderIds.clear();
  }

  restingId(side: Side): string | undefined {
    return this.resting.get(side);
  }
}
