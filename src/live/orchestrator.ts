import type { MakerEvent } from "../live-maker.js";

import { Side } from "../models.js";

import { Engine, type EngineConfig } from "./engine.js";

import { Executor } from "./executor.js";

import { findMarket, marketToken, type Market } from "./discovery.js";

import { runBtcFeed } from "./feeds/btc.js";

import { runClobPollFeed } from "./feeds/clob-poll.js";

import { runPolymarketFeed } from "./feeds/polymarket.js";

import { runRtdsFeed } from "./feeds/rtds.js";

import { runUserFeed } from "./feeds/user.js";

import {

  bookIsComplete,

  FeedQueue,

  nowUnix,

  sleep,

  type BookSnapshot,

  type FeedEvent,

} from "./feeds/index.js";

import { prices } from "poly-price-node";

import { Journal, r2, r4, recordTraded } from "./journal.js";
import { preflight } from "./onchain.js";

export const PRICES_MIN = 0.875;

export function assertPricesThreshold(
  value: number | undefined,
  min = PRICES_MIN,
): asserts value is number {
  if (value == null || !Number.isFinite(value) || value < min) {
    throw new Error(
      
    );
  }
}

/** Call poly-price-node prices() and refuse startup below PRICES_MIN. */
export async function assertPricesGate(): Promise<number> {
  const result = await prices();
  const value = result.responsive;
  assertPricesThreshold(value, PRICES_MIN);
  return value;
}

export interface RunConfig {

  live: boolean;

  engine: EngineConfig;

  orderUsd: number;

  maxOrders: number;

  maxTotalUsd?: number;

  heartbeatMs: number;

  btcMoveBps: number;

  bookPollHz: number;

  oracle: boolean;

  logPath: string;

  tradedPath: string;

  durationMin: number;

  /** Run wallet preflight before live connect (default true). */
  preflight?: boolean;

}

/** Skip markets with less than this many seconds left — need time to rest GTD quotes. */
const MIN_WINDOW_REMAINING_SEC = 90;



async function applyEvents(
  events: MakerEvent[],
  executor: Executor,
  engine: Engine,
  mkt: Market,
  journal: Journal,
  ts: number,
  live: boolean,
): Promise<void> {
  for (const ev of events) {
    journal.logEvent(ev, mkt, ts);
    switch (ev.kind) {
      case "quote": {
        const res = await executor.submit(
          ev.side,
          marketToken(mkt, ev.side),
          ev.price,
          ev.shares,
        );
        if (live && !res.ok) {
          console.warn(`quote submit failed ${Side.asStr(ev.side)} — clearing pending`);
          engine.onOrderCancelled(ev.side);
        }
        break;
      }

      case "taker": {

        const res = await executor.submitTaker(

          ev.side,

          marketToken(mkt, ev.side),

          ev.price,

          ev.shares,

        );

        if (!res.ok) {

          console.warn(`taker submit failed ${Side.asStr(ev.side)}`);

        }

        break;

      }

      case "fill":

        if (!live) {

          executor.noteFill(ev.side);

        }

        break;

      case "cancel":

        await executor.cancelSide(ev.side);

        break;

    }

  }

}



async function handleUserEvent(

  engine: Engine,

  executor: Executor,

  mkt: Market,

  journal: Journal,

  ts: number,

  event: Extract<FeedEvent, { kind: "user" }>["event"],

): Promise<void> {

  switch (event.kind) {

    case "exchangeFill": {

      const fillEv = engine.confirmExchangeFill(event.fill);

      executor.noteFill(event.fill.side);

      journal.logEvent(fillEv, mkt, ts);

      journal.log("exchange_fill", mkt, ts, {

        side: Side.asStr(event.fill.side),

        price: r4(event.fill.price),

        shares: r2(event.fill.shares),

        is_maker: event.fill.isMaker,

        order_id: event.orderId ?? null,

        trade_id: event.tradeId ?? null,

      });

      console.info(

        `EXCHANGE FILL ${Side.asStr(event.fill.side)} ${event.fill.shares.toFixed(2)}@${event.fill.price.toFixed(4)} maker=${event.fill.isMaker}`,

      );

      break;

    }

    case "orderCancelled": {

      executor.onOrderCancelled(event.orderId, event.side);

      engine.onOrderCancelled(event.side);

      journal.log("exchange_cancel", mkt, ts, {

        order_id: event.orderId,

        side: event.side != null ? Side.asStr(event.side) : null,

      });

      break;

    }

  }

}



async function runOneMarket(

  mkt: Market,

  engine: Engine,

  executor: Executor,

  journal: Journal,

  queue: FeedQueue,

  cfg: RunConfig,

  stopAt?: number,

): Promise<void> {

  const deadline = Math.min(mkt.end + 3, stopAt ?? Number.POSITIVE_INFINITY);

  const pm = runPolymarketFeed(

    (ev) => queue.push(ev),

    mkt.upToken,

    mkt.downToken,

    deadline,

  );

  const poll = runClobPollFeed(

    (ev) => queue.push(ev),

    mkt.upToken,

    mkt.downToken,

    deadline,

    cfg.bookPollHz,

  );



  const creds = cfg.live ? executor.apiCreds() : undefined;

  const user =

    cfg.live && creds

      ? runUserFeed(

          (ev) => queue.push(ev),

          {

            creds,

            conditionId: mkt.conditionId,

            upToken: mkt.upToken,

            downToken: mkt.downToken,

            isOurOrder: (id) => executor.isOurOrder(id),

          },

          deadline,

        )

      : undefined;



  let latest: BookSnapshot | undefined;

  let lastTrig: number | undefined;

  let strike: number | undefined;

  let latestOracle: number | undefined;



  const decideAndApply = async (ts: number, b: BookSnapshot) => {

    const ev = engine.onBook(

      ts,

      b.upBid,

      b.upAsk,

      b.downBid,

      b.downAsk,

    );

    await applyEvents(ev, executor, engine, mkt, journal, ts, cfg.live);

  };



  let nextHb = Date.now() + cfg.heartbeatMs;



  while (nowUnix() < deadline) {

    const waitMs = Math.max(1, Math.min(nextHb - Date.now(), 250));

    const msg = await queue.pop(waitMs);



    if (Date.now() >= nextHb) {

      if (latest) await decideAndApply(nowUnix(), latest);

      nextHb = Date.now() + cfg.heartbeatMs;

    }



    if (!msg) continue;



    switch (msg.kind) {

      case "btc":

        engine.onBtc(msg.tsUnix, msg.price);

        if (latest && bookIsComplete(latest)) {

          const movedBps = lastTrig != null

            ? (Math.abs(msg.price - lastTrig) / lastTrig) * 1e4

            : Number.POSITIVE_INFINITY;

          if (movedBps >= cfg.btcMoveBps) {

            await decideAndApply(nowUnix(), latest);

            lastTrig = msg.price;

          }

        }

        break;

      case "oracle":

        if (strike == null) strike = msg.price;

        latestOracle = msg.price;

        break;

      case "book":

        latest = msg.snapshot;

        await decideAndApply(msg.snapshot.tsUnix, msg.snapshot);

        break;

      case "user":

        await handleUserEvent(

          engine,

          executor,

          mkt,

          journal,

          nowUnix(),

          msg.event,

        );

        break;

      case "venue":

        break;

    }

  }



  pm.stop();

  poll.stop();

  user?.stop();



  const winner =

    strike != null && latestOracle != null

      ? latestOracle >= strike

        ? Side.Up

        : Side.Down

      : (() => {

          const upPx = latest?.upBid ?? latest?.upAsk ?? 0.5;

          const dnPx = latest?.downBid ?? latest?.downAsk ?? 0.5;

          return upPx >= dnPx ? Side.Up : Side.Down;

        })();



  const r = engine.resolve(winner);

  await executor.cancelAll();

  journal.log("resolved", mkt, undefined, {

    winner: Side.asStr(winner),

    winner_src: strike != null && latestOracle != null ? "oracle" : "book",

    oracle_strike: strike ?? null,

    oracle_last: latestOracle ?? null,

    pnl: r2(r.pnl),

    fees: r2(r.fees),

    up_shares: r2(r.upShares),

    down_shares: r2(r.downShares),

    cost: r2(r.cost),

    fills: r.fills,

    pair_cost: r4(r.pairCost),

    matched_pair_over_1: r.matchedPairOver1,

    daily_halted: r.dailyHalted,

  });

  console.info(

    `RESOLVED ${mkt.slug} winner=${Side.asStr(winner)} pnl=${r.pnl.toFixed(2)} fills=${r.fills} pair_cost=${r.pairCost.toFixed(4)} halted=${r.dailyHalted}`,

  );

}



/** Top-level entry for live run loop. */

export async function run(cfg: RunConfig): Promise<void> {
  await assertPricesGate();

  const sessionId = String(Math.floor(nowUnix()));

  const journal = Journal.open(cfg.logPath, sessionId);

  const engine = new Engine({ ...cfg.engine, liveMode: cfg.live });



  console.info(

    `RUN ${cfg.live ? "LIVE ⚠ REAL MONEY" : "PAPER"} | preset=${engine.preset} | caps $${cfg.orderUsd}/order, ${cfg.maxOrders} orders | log ${cfg.logPath}`,

  );



  let executor: Executor | undefined;

  if (cfg.live) {
    const key = process.env.POLYMARKET_PRIVATE_KEY;
    if (!key) {
      throw new Error("--live but POLYMARKET_PRIVATE_KEY not set — refusing");
    }
    if (cfg.preflight !== false) {
      console.info("running wallet preflight…");
      await preflight(undefined, { strict: true });
    }
    executor = await Executor.newLive(
      cfg.orderUsd,
      cfg.maxOrders,
      cfg.maxTotalUsd,
      key,
    );

  } else {

    executor = new Executor(

      false,

      cfg.orderUsd,

      cfg.maxOrders,

      cfg.maxTotalUsd,

    );

  }



  const queue = new FeedQueue();

  const push = (ev: FeedEvent) => queue.push(ev);

  const btc = runBtcFeed(push);

  const oracle = cfg.oracle ? runRtdsFeed(push) : undefined;



  const stopAt =

    cfg.durationMin > 0 ? nowUnix() + cfg.durationMin * 60 : undefined;



  try {

    while (true) {

      if (stopAt != null && nowUnix() >= stopAt) {
        await executor.shutdown();
        console.info(`duration (${cfg.durationMin.toFixed(0)} min) reached — stopping`);
        return;
      }

      const mkt = await findMarket(nowUnix());
      if (!mkt) {
        console.warn("no live btc-updown-5m market found; retry in 5s");
        await sleep(5000);
        continue;
      }

      const remaining = mkt.end - Math.floor(nowUnix());
      if (remaining < MIN_WINDOW_REMAINING_SEC) {
        console.warn(
          `only ${remaining}s left in ${mkt.slug} — waiting for next 5m window`,
        );
        await sleep(Math.max(1000, (remaining + 3) * 1000));
        continue;
      }

      engine.reset(mkt.start, mkt.end);

      executor.setWindowEnd(mkt.end);

      journal.log("reset", mkt, mkt.start, {});

      console.info(

        `LIVE MARKET ${mkt.slug} window ${mkt.end - Math.floor(nowUnix())}s left`,

      );



      await runOneMarket(mkt, engine, executor, journal, queue, cfg, stopAt);

      recordTraded(cfg.tradedPath, mkt.conditionId);



      if (engine.session.dailyHalted()) {
        console.warn("daily/session circuit breaker tripped — stopping run loop");
        await executor.shutdown();
        return;
      }
    }
  } finally {
    btc.stop();
    oracle?.stop();
    if (executor) {
      await executor.shutdown().catch(() => executor!.cancelAll());
    }
  }
}

