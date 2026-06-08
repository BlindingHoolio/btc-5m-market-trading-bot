import WebSocket from "ws";
import { OrderBook } from "../orderbook.js";
import {
  type BookSnapshot,
  type FeedSink,
  nowUnix,
  num,
  sleep,
} from "./index.js";

const PM_WS = "wss://ws-subscriptions-clob.polymarket.com/ws/market";

function sideOf(
  tok: string,
  upToken: string,
  downToken: string,
): boolean | undefined {
  if (tok === upToken) return true;
  if (tok === downToken) return false;
  return undefined;
}

function levelList(v: unknown): [number, number][] {
  if (!Array.isArray(v)) return [];
  const out: [number, number][] = [];
  for (const lv of v) {
    if (!lv || typeof lv !== "object") continue;
    const o = lv as Record<string, unknown>;
    const p = num(o.price);
    if (p == null) continue;
    out.push([p, num(o.size) ?? 0]);
  }
  return out;
}

function applyMessage(
  v: unknown,
  upToken: string,
  downToken: string,
  up: OrderBook,
  dn: OrderBook,
): void {
  const events = Array.isArray(v) ? v : [v];
  for (const raw of events) {
    if (!raw || typeof raw !== "object") continue;
    const e = raw as Record<string, unknown>;
    const topTok =
      typeof e.asset_id === "string"
        ? e.asset_id
        : typeof e.token_id === "string"
          ? e.token_id
          : undefined;

    if (topTok) {
      const side = sideOf(topTok, upToken, downToken);
      if (side != null) {
        const bids = levelList(e.bids ?? e.buys);
        const asks = levelList(e.asks ?? e.sells);
        if (bids.length > 0 || asks.length > 0) {
          const ob = side ? up : dn;
          ob.applySnapshot(bids, asks);
        }
      }
    }

    const changes = e.price_changes ?? e.changes;
    if (Array.isArray(changes)) {
      for (const ch of changes) {
        if (!ch || typeof ch !== "object") continue;
        const c = ch as Record<string, unknown>;
        const tok =
          typeof c.asset_id === "string"
            ? c.asset_id
            : typeof c.token_id === "string"
              ? c.token_id
              : topTok;
        if (typeof tok !== "string") continue;
        const side =
          sideOf(tok, upToken, downToken) ??
          (topTok ? sideOf(topTok, upToken, downToken) : undefined);
        if (side == null) continue;
        const price = num(c.price);
        if (price == null) continue;
        const size = num(c.size) ?? 0;
        const dside = String(c.side ?? "").toUpperCase();
        const isBuy = dside === "BUY" || dside === "BID";
        const isSell = dside === "SELL" || dside === "ASK";
        if (isBuy || isSell) {
          const ob = side ? up : dn;
          ob.applyChange(price, size, isBuy);
        }
      }
    }
  }
}

function connectWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

/** Polymarket CLOB book websocket feed. */
export function runPolymarketFeed(
  sink: FeedSink,
  upToken: string,
  downToken: string,
  deadline: number,
): { stop: () => void } {
  let alive = true;

  const loop = async () => {
    while (alive && nowUnix() < deadline) {
      try {
        const ws = await connectWs(PM_WS);
        ws.send(
          JSON.stringify({
            assets_ids: [upToken, downToken],
            type: "market",
            custom_feature_enabled: true,
          }),
        );
        console.info("polymarket book feed connected + subscribed");

        const up = new OrderBook();
        const dn = new OrderBook();
        let lastSent: [number, number, number, number] | undefined;
        const trace = process.env.PM_TRACE != null;

        const ping = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send("PING");
        }, 5000);

        await new Promise<void>((resolve) => {
          ws.on("message", (data) => {
            const t = String(data);
            if (trace) console.info(`PM_RAW ${t.slice(0, 220)}`);
            try {
              const v = JSON.parse(t) as unknown;
              // Fast top-of-book updates (requires custom_feature_enabled).
              if (v && typeof v === "object" && !Array.isArray(v)) {
                const e = v as Record<string, unknown>;
                if (e.event_type === "best_bid_ask") {
                  const tok =
                    typeof e.asset_id === "string" ? e.asset_id : undefined;
                  const side = tok ? sideOf(tok, upToken, downToken) : undefined;
                  const bb = num(e.best_bid);
                  const ba = num(e.best_ask);
                  if (side != null && bb != null && ba != null) {
                    const ob = side ? up : dn;
                    ob.applySnapshot(
                      bb > 0 ? [[bb, 1]] : [],
                      ba > 0 ? [[ba, 1]] : [],
                    );
                  }
                } else {
                  applyMessage(v, upToken, downToken, up, dn);
                }
              } else {
                applyMessage(v, upToken, downToken, up, dn);
              }
              const ub = up.bestBid();
              const ua = up.bestAsk();
              const db = dn.bestBid();
              const da = dn.bestAsk();
              if (!ub || !ua || !db || !da) return;
              const p: [number, number, number, number] = [
                ub[0],
                ua[0],
                db[0],
                da[0],
              ];
              if (
                lastSent &&
                lastSent[0] === p[0] &&
                lastSent[1] === p[1] &&
                lastSent[2] === p[2] &&
                lastSent[3] === p[3]
              ) {
                return;
              }
              lastSent = p;
              const snap: BookSnapshot = {
                tsUnix: nowUnix(),
                upBid: ub[0],
                upAsk: ua[0],
                downBid: db[0],
                downAsk: da[0],
                upBidSz: ub[1],
                upAskSz: ua[1],
                downBidSz: db[1],
                downAskSz: da[1],
              };
              sink({ kind: "book", snapshot: snap });
            } catch {
              /* ignore */
            }
          });
          ws.on("close", () => resolve());
          ws.on("error", () => resolve());
        });

        clearInterval(ping);
        ws.terminate();
      } catch (e) {
        console.warn(`polymarket connect failed: ${e}`);
      }

      if (alive && nowUnix() < deadline) {
        console.warn("polymarket feed dropped, reconnecting in 1s");
        await sleep(1000);
      }
    }
  };

  void loop();
  return { stop: () => { alive = false; } };
}

export { applyMessage, sideOf, levelList };
