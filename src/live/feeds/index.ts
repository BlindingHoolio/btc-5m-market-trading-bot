/** Shared feed types + queue for orchestrator. */

import type { UserFeedEvent } from "./user.js";

export interface BookSnapshot {
  tsUnix: number;
  upBid?: number;
  upAsk?: number;
  downBid?: number;
  downAsk?: number;
  upBidSz?: number;
  upAskSz?: number;
  downBidSz?: number;
  downAskSz?: number;
}

export interface BookSnapshotMethods {
  prices(): [number, number, number, number] | undefined;
  isComplete(): boolean;
}

export function bookPrices(
  b: BookSnapshot,
): [number, number, number, number] | undefined {
  if (
    b.upBid == null ||
    b.upAsk == null ||
    b.downBid == null ||
    b.downAsk == null
  ) {
    return undefined;
  }
  return [b.upBid, b.upAsk, b.downBid, b.downAsk];
}

export function bookIsComplete(b: BookSnapshot): boolean {
  return bookPrices(b) != null;
}

export type FeedEvent =
  | { kind: "btc"; tsUnix: number; price: number }
  | { kind: "oracle"; tsUnix: number; price: number }
  | { kind: "book"; snapshot: BookSnapshot }
  | {
      kind: "venue";
      venue: number;
      tsUnix: number;
      bid: number;
      ask: number;
      bidSz: number;
      askSz: number;
    }
  | { kind: "user"; event: UserFeedEvent };

export function nowUnix(): number {
  return Date.now() / 1000;
}

export function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const n = Number.parseFloat(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

export type FeedSink = (event: FeedEvent) => void;

/** Async queue feeds push into; orchestrator drains. */
export class FeedQueue {
  private events: FeedEvent[] = [];
  private waiters: Array<() => void> = [];

  push(event: FeedEvent): void {
    this.events.push(event);
    const w = this.waiters.shift();
    if (w) w();
  }

  tryPop(): FeedEvent | undefined {
    return this.events.shift();
  }

  pop(timeoutMs: number): Promise<FeedEvent | null> {
    const immediate = this.events.shift();
    if (immediate) return Promise.resolve(immediate);

    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        const i = this.waiters.indexOf(onWake);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(this.events.shift() ?? null);
      }, timeoutMs);

      const onWake = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(this.events.shift() ?? null);
      };

      this.waiters.push(onWake);
    });
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
