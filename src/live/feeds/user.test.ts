import { describe, expect, it } from "vitest";
import { Side } from "../../models.js";
import { parseUserMessage, type UserFeedOptions } from "./user.js";

const opts: UserFeedOptions = {
  creds: { key: "k", secret: "s", passphrase: "p" },
  conditionId: "0xcond",
  upToken: "up-tok",
  downToken: "dn-tok",
  isOurOrder: (id) => id === "our-order" || id === "our-taker",
};

describe("parseUserMessage", () => {
  it("emits maker fill delta on order UPDATE", () => {
    const matched = new Map<string, number>();
    matched.set("our-order", 2);
    const evs = parseUserMessage(
      {
        event_type: "order",
        type: "UPDATE",
        id: "our-order",
        asset_id: "up-tok",
        price: "0.48",
        size_matched: "5",
      },
      opts,
      matched,
      new Set(),
    );
    expect(evs).toHaveLength(1);
    expect(evs[0]?.kind).toBe("exchangeFill");
    if (evs[0]?.kind === "exchangeFill") {
      expect(evs[0].fill.side).toBe(Side.Up);
      expect(evs[0].fill.shares).toBe(3);
      expect(evs[0].fill.isMaker).toBe(true);
    }
  });

  it("emits taker fill on trade MATCHED", () => {
    const evs = parseUserMessage(
      {
        event_type: "trade",
        status: "MATCHED",
        id: "trade-1",
        asset_id: "dn-tok",
        price: "0.52",
        size: "5",
        taker_order_id: "our-taker",
      },
      opts,
      new Map(),
      new Set(),
    );
    expect(evs).toHaveLength(1);
    if (evs[0]?.kind === "exchangeFill") {
      expect(evs[0].fill.side).toBe(Side.Down);
      expect(evs[0].fill.isMaker).toBe(false);
    }
  });

  it("ignores trades for orders we do not own", () => {
    const evs = parseUserMessage(
      {
        event_type: "trade",
        status: "MATCHED",
        id: "trade-2",
        asset_id: "up-tok",
        price: "0.5",
        size: "5",
        taker_order_id: "someone-else",
      },
      opts,
      new Map(),
      new Set(),
    );
    expect(evs).toHaveLength(0);
  });

  it("emits orderCancelled for our orders", () => {
    const evs = parseUserMessage(
      {
        event_type: "order",
        type: "CANCELLATION",
        id: "our-order",
        asset_id: "up-tok",
      },
      opts,
      new Map(),
      new Set(),
    );
    expect(evs[0]?.kind).toBe("orderCancelled");
  });
});
