/**
 * A Smart Growth withdrawal: everything in the owner's smart account, paid to the owner's own wallet in USDT on BNB
 * Chain. The API prepares it as one or more EIP-712 authorizations, which the owner's wallet signs one at a time.
 *
 * Before each one reaches the wallet, every authorization in the request is held by the client's own check
 * (`checkPortfolioWithdrawal`) to the provider's withdrawal form exactly, on BNB Chain, debiting the owner's smart
 * account, paying the owner's own wallet, settling in USDT, expiring within `INVEST.maxAuthorizationLifetimeSeconds`,
 * matching the plan the API attached to it, and asking in total for no more of each asset than the account holds. What
 * the wallet has already signed for the request counts toward that total, whatever the API shows of it later.
 *
 * The smart account and its holdings are read from the API's positions (`invest balance` shows the same), not from the
 * request: a request naming another smart account than the positions do is refused before anything is signed.
 */
import { checkPortfolioWithdrawal, type Position, type Request } from "@temporalabs/client";
import { createPublicClient, erc20Abi, formatUnits, getAddress, http, type Address } from "viem";
import { bsc } from "viem/chains";
import { INVEST } from "../config/invest.js";
import { BNB_INFO, BNB_USDT, BNB_USDT_ASSET_ID } from "./chain.js";
import { INVEST_CHAIN_ID } from "./deposit.js";
import type { Prepared } from "./flow.js";

/**
 * The standard EIP-712 domain type, in the order the standard gives. A wallet signing through `eth_signTypedData_v4`
 * (MetaMask's own library, among others) does not derive it when it is missing: it signs an EMPTY domain, so the
 * signature would hold for any chain and any account. The API's authorizations leave it out; it is added here.
 */
const DOMAIN_TYPE = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
] as const;

/** The typed data as the wallet must receive it: with its domain type, for the domain keys it carries. */
export function withDomainType(typedData: Record<string, unknown>): Record<string, unknown> {
  const types = { ...((typedData["types"] ?? {}) as Record<string, unknown>) };
  if (types["EIP712Domain"] === undefined) {
    const domain = (typedData["domain"] ?? {}) as Record<string, unknown>;
    types["EIP712Domain"] = DOMAIN_TYPE.filter((f) => domain[f.name] !== undefined).map((f) => ({ ...f }));
  }
  return { ...typedData, types };
}

/** The portfolio's position, from the API's positions: its smart account and what it holds. */
export interface Holding {
  smartAccount: Address;
  holdings: Record<string, string>;
  decimals: Record<string, number>;
}

export function holdingOf(positions: readonly Position[], product: string): Holding {
  const p = positions.find((x) => x.product === product && x.kind === "portfolio");
  if (!p) throw new Error(`refused: this wallet has no position in ${product}; nothing to withdraw`);
  if (typeof p.smartAccount !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(p.smartAccount)) {
    throw new Error(`refused: the API names no smart account for ${product}; nothing to withdraw`);
  }
  const holdings: Record<string, string> = {};
  const decimals: Record<string, number> = {};
  for (const b of p.balances) {
    holdings[b.assetId] = b.raw;
    decimals[b.assetId.toLowerCase()] = b.decimals;
  }
  return { smartAccount: getAddress(p.smartAccount), holdings, decimals };
}

/**
 * The idle USDT in a smart account, read from BNB Chain: the exact raw amount the withdrawal check bounds a transfer by.
 * `ccipRead` is off, so the only host this ever calls is BNB Chain's public RPC (`BNB_INFO.publicRpc`); it adds no environment variable.
 */
export async function readIdleUsdt(account: Address): Promise<bigint> {
  const client = createPublicClient({ chain: bsc, ccipRead: false, transport: http(BNB_INFO.publicRpc, { retryCount: 1, timeout: 15_000 }) });
  return client.readContract({ address: BNB_USDT.address, abi: erc20Abi, functionName: "balanceOf", args: [account] });
}

/** Whether the API already lists a USDT holding for the account. The key's case is the API's, so it is compared without case. */
export const listsUsdt = (h: Holding): boolean => Object.keys(h.holdings).some((k) => k.toLowerCase() === BNB_USDT_ASSET_ID.toLowerCase());

/** The smallest difference, in USD, between the chain's USDT balance and the API's `idleUsd` (a rounded figure) that counts as a disagreement. */
const IDLE_TOLERANCE_USD = 0.01;
/** The same difference as a fraction of `idleUsd`. The larger of the two bounds applies. */
const IDLE_TOLERANCE_FRACTION = 0.01;

/**
 * An account that was funded but has not rebalanced holds only idle USDT, and the API lists that in `idleUsd` alone
 * (`balances` is empty until the first rebalance; the API documents it so). `idleUsd` is a rounded USD figure, not the
 * exact raw amount the withdrawal check needs, so the amount is read from the chain, and the two must agree: when they do
 * not, nothing is signed. A holding the API already lists is left as it is.
 */
export function withIdleUsdt(h: Holding, idleUsd: number | null | undefined, onChain: bigint): Holding {
  if (listsUsdt(h)) return h;
  if (typeof idleUsd !== "number" || !Number.isFinite(idleUsd) || !(idleUsd > 0) || onChain === 0n) return h;
  const chainUsd = Number(formatUnits(onChain, BNB_USDT.decimals));
  if (Math.abs(chainUsd - idleUsd) > Math.max(IDLE_TOLERANCE_USD, idleUsd * IDLE_TOLERANCE_FRACTION)) {
    throw new Error(`refused: the API shows ${idleUsd} idle USDT in the smart account but the chain holds ${chainUsd}; nothing was signed or sent`);
  }
  return { ...h, holdings: { ...h.holdings, [BNB_USDT_ASSET_ID]: onChain.toString() }, decimals: { ...h.decimals, [BNB_USDT_ASSET_ID.toLowerCase()]: BNB_USDT.decimals } };
}

/**
 * The portfolio a withdrawal is for, as its request names it when it starts. Every authorization is held to it for the
 * whole command. A request that names none is refused: nothing is left to hold its authorizations to. One the owner may
 * already have signed for is never answered with "start a new withdrawal".
 */
export function portfolioIdOf(r: Request): string {
  if (typeof r.portfolioId === "string" && r.portfolioId !== "") return r.portfolioId;
  const read = `treasury invest request --request_id ${r.requestId}`;
  const unsigned = r.state === "requires_action" && r.steps.every((s) => s.state === "ready" || s.state === "waiting");
  throw new Error(
    `refused: request ${r.requestId} names no portfolio to check its authorizations against. ` +
      (unsigned
        ? `Nothing was signed: cancel it with \`${read} --cancel\`, then start a new withdrawal`
        : `Part of it may already be signed. Do not start another withdrawal: check this one with \`${read}\``),
  );
}

/** `h` is what the account held before the first signature, and `signed` what the wallet has signed since: both hold for the whole request. */
export function checkWithdrawal(r: Request, owner: Address, h: Holding, portfolioId: string, now: number, signed: readonly Record<string, unknown>[]) {
  if (typeof r.smartAccount === "string" && r.smartAccount.toLowerCase() !== h.smartAccount.toLowerCase()) {
    return { ok: false as const, step: null, reason: `the request debits ${r.smartAccount}, not the smart account ${h.smartAccount} your positions name` };
  }
  if (r.portfolioId !== undefined && r.portfolioId !== portfolioId) {
    return { ok: false as const, step: null, reason: "the request names another portfolio than when it started" };
  }
  return checkPortfolioWithdrawal(r.steps, {
    owner,
    smartAccount: h.smartAccount,
    portfolioId,
    chain: INVEST_CHAIN_ID,
    settlementAssetId: BNB_USDT_ASSET_ID,
    amount: { kind: "all" },
    holdings: h.holdings,
    signed,
    now,
    maxLifetimeSeconds: INVEST.maxAuthorizationLifetimeSeconds,
  });
}

const amountText = (assetId: string, raw: string, h: Holding) => {
  const d = h.decimals[assetId.toLowerCase()];
  if (assetId.toLowerCase() === BNB_USDT_ASSET_ID.toLowerCase()) return `${formatUnits(BigInt(raw), BNB_USDT.decimals)} USDT`;
  return d === undefined ? `${raw} units of ${assetId}` : `${formatUnits(BigInt(raw), d)} of ${assetId}`;
};

/** What the page shows for one authorization, from its signed bytes as the check read them. */
export function prepareWithdrawal(r: Request, s: Request["steps"][number], owner: Address, h: Holding, product: string): Prepared {
  const step = s as { payload?: { typedData?: Record<string, unknown> }; manifest?: { index?: number; of?: number }; plan?: { liquidate?: unknown; assets?: unknown } };
  const typedData = step.payload?.typedData ?? {};
  const message = (typedData["message"] ?? {}) as { liquidate?: unknown; assets?: { assetId: string; amountRaw: string }[]; expiresAt?: unknown };
  const sale = message.liquidate === true;
  const expiresAt = Number(message.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) throw new Error("refused: the authorization carries no expiry to show; nothing was signed or sent");
  const n = r.steps.indexOf(s) + 1;
  return {
    view: {
      title: `Authorize withdrawal ${n} of ${r.steps.length}`,
      description: sale
        ? `Your wallet authorizes selling these holdings of your ${product} account for USDT, paid to your own wallet on ${BNB_INFO.name}.`
        : `Your wallet authorizes moving this USDT from your ${product} account to your own wallet on ${BNB_INFO.name}.`,
      facts: [
        ...(message.assets ?? []).map((a) => ({ label: sale ? "Sell" : "Move", value: amountText(a.assetId, a.amountRaw, h) })),
        { label: "From your smart account", value: h.smartAccount },
        { label: "Paid to your wallet", value: owner },
        { label: "Valid until", value: new Date(expiresAt * 1000).toISOString() },
      ],
      // What the API says this withdrawal will not take out (holdings too small to sell): shown before anything is signed.
      ...(r.leftBehind && r.leftBehind.length > 0
        ? { warning: `This withdrawal leaves these in your account, as the API reports: ${r.leftBehind.map((x) => `${amountText(x.assetId, x.raw, h)} (${x.reason})`).join("; ")}.` }
        : {}),
    },
    ask: { kind: "sign_typed", typedData: withDomainType(typedData) },
  };
}
