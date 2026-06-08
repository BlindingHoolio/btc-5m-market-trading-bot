import {
  AssetType,
  ClobClient,
  OrderType,
  Side as ClobSide,
  type ApiKeyCreds,
} from "@polymarket/clob-client-v2";
import {
  createWalletClient,
  http,
  type Address,
  type Hex,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { polygon } from "viem/chains";
import {
  envWalletOverrides,
  resolveWallet,
  signatureTypeLabel,
} from "./wallet.js";

export type { ApiKeyCreds };

const DEFAULT_RPC = "https://polygon-bor-rpc.publicnode.com";

export const MIN_ORDER_SHARES = 5;

export const DEFAULT_HOST =
  process.env.CLOB_HOST ?? "https://clob.polymarket.com";

export function tickRoundDown(price: number, tick: number): number {
  const t = tick > 0 ? tick : 0.01;
  const p = Math.floor(price / t + 1e-9) * t;
  const clamped = Math.min(Math.max(p, t), 1 - t);
  return Math.round(clamped * 1e6) / 1e6;
}

export interface ClobWrapperOptions {
  key: string;
  /** Optional override — auto-detected via Gamma + on-chain when omitted. */
  sigType?: number;
  funder?: Address;
}

export interface SubmitOrderArgs {
  tokenId: string;
  price: number;
  size: number;
  expiration: number;
}

export interface SubmitOrderResult {
  success: boolean;
  orderId?: string;
  status?: string;
  errorMsg?: string;
}

/** Thin wrapper over @polymarket/clob-client-v2 + viem. */
export class ClobWrapper {
  readonly client: ClobClient;
  readonly signerAddress: Address;
  readonly funder: Address;
  readonly creds: ApiKeyCreds;
  readonly signatureType: number;

  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private heartbeatId?: string;

  private constructor(
    client: ClobClient,
    signerAddress: Address,
    funder: Address,
    creds: ApiKeyCreds,
    signatureType: number,
  ) {
    this.client = client;
    this.signerAddress = signerAddress;
    this.funder = funder;
    this.creds = creds;
    this.signatureType = signatureType;
  }

  static async connect(opts: ClobWrapperOptions): Promise<ClobWrapper> {
    const pk = (opts.key.startsWith("0x") ? opts.key : `0x${opts.key}`) as Hex;
    const account = privateKeyToAccount(pk);
    const rpc = process.env.POLYGON_RPC ?? DEFAULT_RPC;

    const env = envWalletOverrides();
    const resolved = await resolveWallet(account.address, {
      funderOverride: opts.funder ?? env.funder,
      sigTypeOverride: opts.sigType ?? env.sigType,
      rpcUrl: rpc,
    });

    console.info(
      `wallet resolved: signer=${resolved.signer} funder=${resolved.funder} ` +
        `sig_type=${signatureTypeLabel(resolved.signatureType)} (${resolved.source})`,
    );

    const walletClient = createWalletClient({
      account,
      chain: polygon,
      transport: http(rpc),
    }) as WalletClient;

    const l1 = new ClobClient({
      host: DEFAULT_HOST,
      chain: polygon.id,
      signer: walletClient,
    });
    const creds: ApiKeyCreds = await l1.createOrDeriveApiKey();

    const client = new ClobClient({
      host: DEFAULT_HOST,
      chain: polygon.id,
      signer: walletClient,
      creds,
      signatureType: resolved.signatureType,
      funderAddress: resolved.funder,
    });

    const wrapper = new ClobWrapper(
      client,
      account.address,
      resolved.funder,
      creds,
      resolved.signatureType,
    );
    await wrapper.syncCollateralBalance();
    return wrapper;
  }

  /** Push on-chain USDC balance to CLOB and log tradable collateral. */
  async syncCollateralBalance(): Promise<number> {
    try {
      await this.client.updateBalanceAllowance({
        asset_type: AssetType.COLLATERAL,
      });
      const bal = await this.client.getBalanceAllowance({
        asset_type: AssetType.COLLATERAL,
      });
      const raw = Number.parseFloat(String(bal.balance ?? "0"));
      const usdc = Number.isFinite(raw) ? raw / 1e6 : 0;
      console.info(`CLOB tradable balance (pUSD): $${usdc.toFixed(2)}`);
      if (usdc < 2) {
        console.warn(
          "CLOB balance < $2 — deposit on polymarket.com or wrap USDC.e → pUSD",
        );
      }
      return usdc;
    } catch (e) {
      console.warn(`CLOB balance sync failed (${e}) — orders may reject until synced`);
      return 0;
    }
  }

  /** Keep CLOB session alive (required for some wallet types). Returns stop fn. */
  startHeartbeat(intervalMs = 25_000): () => void {
    this.stopHeartbeat();
    const tick = async () => {
      try {
        const resp = await this.client.postHeartbeat(this.heartbeatId);
        if (resp?.heartbeat_id) this.heartbeatId = resp.heartbeat_id;
        if (resp?.error_msg) {
          console.warn(`CLOB heartbeat: ${resp.error_msg}`);
        }
      } catch (e) {
        console.warn(`CLOB heartbeat failed: ${e}`);
      }
    };
    void tick();
    this.heartbeatTimer = setInterval(() => void tick(), intervalMs);
    return () => this.stopHeartbeat();
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer != null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  async tickSize(tokenId: string): Promise<number> {
    try {
      const ts = await this.client.getTickSize(tokenId);
      const n = Number.parseFloat(String(ts));
      return Number.isFinite(n) && n > 0 ? n : 0.01;
    } catch {
      return 0.01;
    }
  }

  async submitOrder(args: SubmitOrderArgs): Promise<SubmitOrderResult> {
    try {
      const negRisk = await this.client.getNegRisk(args.tokenId);
      const tickSize = await this.client.getTickSize(args.tokenId);
      const resp = await this.client.createAndPostOrder(
        {
          tokenID: args.tokenId,
          price: args.price,
          size: args.size,
          side: ClobSide.BUY,
          expiration: args.expiration,
        },
        { tickSize, negRisk },
        OrderType.GTD,
        true,
      );
      const orderId =
        resp?.orderID ??
        resp?.orderId ??
        resp?.id ??
        (typeof resp?.order_id === "string" ? resp.order_id : undefined);
      const success = Boolean(resp?.success ?? orderId);
      return {
        success,
        orderId,
        status: resp?.status,
        errorMsg: resp?.error ?? resp?.errorMsg,
      };
    } catch (e) {
      return {
        success: false,
        errorMsg: e instanceof Error ? e.message : String(e),
      };
    }
  }

  async cancel(orderId: string): Promise<boolean> {
    const resp = await this.client.cancelOrder({ orderID: orderId });
    const canceled = resp?.canceled;
    if (Array.isArray(canceled)) {
      return canceled.includes(orderId);
    }
    return Boolean(resp?.success ?? resp?.ok);
  }

  async cancelAll(): Promise<void> {
    await this.client.cancelAll();
  }

  /** FOK market buy — amount is USDC notional. */
  async submitMarketBuy(
    tokenId: string,
    usdcAmount: number,
  ): Promise<SubmitOrderResult> {
    try {
      const negRisk = await this.client.getNegRisk(tokenId);
      const tickSize = await this.client.getTickSize(tokenId);
      const resp = await this.client.createAndPostMarketOrder(
        {
          tokenID: tokenId,
          amount: usdcAmount,
          side: ClobSide.BUY,
          orderType: OrderType.FOK,
        },
        { tickSize, negRisk },
        OrderType.FOK,
      );
      const orderId =
        resp?.orderID ??
        resp?.orderId ??
        resp?.id ??
        (typeof resp?.order_id === "string" ? resp.order_id : undefined);
      const success = Boolean(resp?.success ?? orderId);
      return {
        success,
        orderId,
        status: resp?.status,
        errorMsg: resp?.error ?? resp?.errorMsg,
      };
    } catch (e) {
      return {
        success: false,
        errorMsg: e instanceof Error ? e.message : String(e),
      };
    }
  }
}

export async function geocheck(): Promise<void> {
  try {
    const resp = await fetch("https://polymarket.com/api/geoblock", httpClientInit());
    const v = (await resp.json()) as { blocked?: boolean; country?: string };
    console.info(
      `geoblock: country=${v.country ?? "?"} blocked=${v.blocked ?? false}`,
    );
    if (v.blocked) {
      throw new Error(
        "GEO-BLOCKED: this IP cannot open positions — move to an allowed region",
      );
    }
    console.warn(
      "NOTE: /api/geoblock allowed != CLOB order acceptance — datacenter/VPN IPs are often 403'd at order time.",
    );
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("GEO-BLOCKED")) throw e;
    console.warn(`geoblock check failed (${e}); proceeding — VERIFY your region is allowed`);
  }
}

function httpClientInit(): RequestInit {
  return { signal: AbortSignal.timeout(10_000) };
}
