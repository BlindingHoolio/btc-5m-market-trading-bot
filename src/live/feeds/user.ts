import WebSocket from "ws";
import type { ApiKeyCreds } from "../clob/client.js";
import { Side, type Fill } from "../../models.js";
import { type FeedSink, num, nowUnix, sleep } from "./index.js";

const USER_WS = "wss://ws-subscriptions-clob.polymarket.com/ws/user";

export interface UserFeedOptions {
  creds: ApiKeyCreds;
  conditionId: string;
  upToken: string;
  downToken: string;
  /** Returns true if this order id belongs to our executor. */
  isOurOrder: (orderId: string) => boolean;
}

export type UserFeedEvent =
  | { kind: "exchangeFill"; fill: Fill; orderId?: string; tradeId?: string }
  | { kind: "orderCancelled"; orderId: string; side?: Side };

function sideOfToken(
  tok: string,
  upToken: string,
  downToken: string,
): Side | undefined {
  if (tok === upToken) return Side.Up;
  if (tok === downToken) return Side.Down;
  return undefined;
}

function authPayload(creds: ApiKeyCreds, conditionId: string): string {
  return JSON.stringify({
    auth: {
      apiKey: creds.key,
      secret: creds.secret,
      passphrase: creds.passphrase,
    },
    markets: conditionId ? [conditionId] : [],
    type: "user",
  });
}

/** Parse one user-channel WS message into feed events. Exported for tests. */
export function parseUserMessage(
  raw: unknown,
  opts: UserFeedOptions,
  orderMatched: Map<string, number>,
  seenTrades: Set<string>,
): UserFeedEvent[] {
  const events: UserFeedEvent[] = [];
  const batch = Array.isArray(raw) ? raw : [raw];

  for (const item of batch) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    const eventType = String(e.event_type ?? e.type ?? "").toLowerCase();

    if (eventType === "order") {
      const orderId = typeof e.id === "string" ? e.id : undefined;
      const orderType = String(e.type ?? "").toUpperCase();
      if (!orderId || !opts.isOurOrder(orderId)) continue;

      if (orderType === "CANCELLATION") {
        const tok =
          typeof e.asset_id === "string" ? e.asset_id : undefined;
        events.push({
          kind: "orderCancelled",
          orderId,
          side: tok
            ? sideOfToken(tok, opts.upToken, opts.downToken)
            : undefined,
        });
        orderMatched.delete(orderId);
        continue;
      }

      if (orderType === "UPDATE" || orderType === "PLACEMENT") {
        const matched = num(e.size_matched) ?? 0;
        const prev = orderMatched.get(orderId) ?? 0;
        const delta = matched - prev;
        if (delta > 1e-9) {
          orderMatched.set(orderId, matched);
          const tok =
            typeof e.asset_id === "string" ? e.asset_id : undefined;
          const side = tok
            ? sideOfToken(tok, opts.upToken, opts.downToken)
            : undefined;
          const price = num(e.price);
          if (side != null && price != null && price > 0) {
            events.push({
              kind: "exchangeFill",
              fill: {
                side,
                shares: delta,
                price,
                tsUnix: nowUnix(),
                isMaker: orderType === "UPDATE",
              },
              orderId,
            });
          }
        } else if (orderType === "PLACEMENT") {
          orderMatched.set(orderId, matched);
        }
      }
      continue;
    }

    if (eventType !== "trade") continue;
    const status = String(e.status ?? "").toUpperCase();
    if (status !== "MATCHED" && status !== "CONFIRMED") continue;

    const tradeId =
      typeof e.id === "string"
        ? e.id
        : typeof e.trade_id === "string"
          ? e.trade_id
          : undefined;
    if (tradeId && seenTrades.has(tradeId)) continue;

    const takerId =
      typeof e.taker_order_id === "string" ? e.taker_order_id : undefined;
    if (!takerId || !opts.isOurOrder(takerId)) continue;

    const tok =
      typeof e.asset_id === "string" ? e.asset_id : undefined;
    const side = tok ? sideOfToken(tok, opts.upToken, opts.downToken) : undefined;
    const price = num(e.price);
    const size = num(e.size);
    if (side == null || price == null || size == null || size <= 0) continue;

    if (tradeId) seenTrades.add(tradeId);

    events.push({
      kind: "exchangeFill",
      fill: {
        side,
        shares: size,
        price,
        tsUnix: nowUnix(),
        isMaker: false,
      },
      orderId: takerId,
      tradeId,
    });
  }

  return events;
}

function connectWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

/** Authenticated user-channel feed — authoritative fills and cancels. */
export function runUserFeed(
  sink: FeedSink,
  opts: UserFeedOptions,
  deadline: number,
): { stop: () => void } {
  let alive = true;
  const orderMatched = new Map<string, number>();
  const seenTrades = new Set<string>();

  const loop = async () => {
    while (alive && nowUnix() < deadline) {
      try {
        const ws = await connectWs(USER_WS);
        ws.send(authPayload(opts.creds, opts.conditionId));
        console.info("user feed connected + subscribed");

        const ping = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send("PING");
        }, 10_000);

        await new Promise<void>((resolve) => {
          ws.on("message", (data) => {
            const t = String(data);
            if (t === "PONG" || t === "pong") return;
            try {
              const v = JSON.parse(t) as unknown;
              for (const ev of parseUserMessage(
                v,
                opts,
                orderMatched,
                seenTrades,
              )) {
                sink({ kind: "user", event: ev });
              }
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
        console.warn(`user feed connect failed: ${e}`);
      }

      if (alive && nowUnix() < deadline) {
        console.warn("user feed dropped, reconnecting in 2s");
        await sleep(2000);
      }
    }
  };

  void loop();
  return {
    stop: () => {
      alive = false;
    },
  };
}
