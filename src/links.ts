/**
 * Public, human-checkable block-explorer links: the verification path that costs the operator
 * nothing to follow and this client nothing to serve.
 *
 * They are derived from the chain id, never stored in the registry: a stored URL is another field
 * that can drift from what it claims to describe.
 *
 * No RPC is involved. An operator who has not configured an endpoint can still open every one of
 * these.
 */
import type { VaultEntry } from "./registry-schema.js";

/**
 * Block explorers, by chain.
 *
 * 🔴 THIS MAP MAY NOT MISS A CHAIN, and the lookup below throws if it does. An unknown `chainId`
 * used to interpolate `undefined` into the URL — `undefined0x040f…` — which is a well-formed string,
 * so nothing threw and the caller received a link that goes nowhere. That was unreachable only
 * while the registry schema pinned one chain. It now accepts several, so the safety is the throw:
 * a chain added to the schema without a row here does not compile (the map is typed by the schema's
 * own chain ids), and a value that reaches here from outside the schema throws.
 * `registry.test.ts` builds a link for every chain the schema accepts.
 */
const EXPLORER: Record<VaultEntry["chainId"], string> = {
  8453: "https://basescan.org/address/",
  42161: "https://arbiscan.io/address/",
  4663: "https://robinhoodchain.blockscout.com/address/",
  1: "https://etherscan.io/address/",
  143: "https://monadscan.com/address/",
};

/** A transaction on the chain's block explorer. */
export function explorerTxUrl(chainId: VaultEntry["chainId"], hash: string): string {
  const explorer = EXPLORER[chainId];
  if (explorer === undefined) throw new Error(`no block explorer is recorded for chain ${chainId}; add it to EXPLORER in src/links.ts`);
  return `${explorer.replace(/address\/$/, "tx/")}${hash}`;
}
