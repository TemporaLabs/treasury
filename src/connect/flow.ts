/**
 * The pieces every connect command shares: the flags, the page time limits, the sign-in page (`runConnect`), the
 * confirm page for one leg (`serveConfirm`) and how its result reads (`outcome`). The commands themselves are in
 * `commands.ts`, the deposit and withdrawal runs in `legs.ts`, and `connect plan` in `plan.ts`.
 */
import { getAddress, isAddress, verifyMessage, type Address, type Hex } from "viem";
import { z } from "zod";
import { isAddress as isSolanaAddress } from "@solana/kit";
import type { McpClient } from "@temporalabs/client/mcp";
import type { Client } from "@temporalabs/client";
import { CHAIN_INFO, makePublicClient, rpcUrlFromEnv } from "../client.js";
import type { OwnerWallet, WalletDeps } from "../invest/flow.js";
import { connectPorts, privyAppId } from "./config.js";
import { serveOnce, type Settled } from "./http.js";
import { openBrowser } from "./open.js";
import { PAGE_CSP, readPageBundle, shell } from "./page.js";
import { writeSession, type Session } from "./session.js";
import type { SolanaFlowDeps } from "./solana.js";
import type { Verdict } from "./verify.js";

/** How each connect command is registered (`buildConnectCommands`). */
export type Register = <S extends z.ZodRawShape>(
  name: string,
  meta: { title: string; description: string; inputSchema: S },
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<string>,
) => void;

/** An address in either family's form; each command checks the family its vault needs. */
const addressArg = z.string().refine((s) => isAddress(s) || isSolanaAddress(s), "must be an EVM address (0x…), or a Solana address for a vault on Solana");
export const amountArg = z.string().regex(/^\d+(\.\d+)?$/, 'plain decimal amount of the vault\'s asset (USDC; USDG on Robinhood Chain), e.g. "25" or "12.5"');
export const vaultArg = z
  .string()
  .optional()
  .describe("the vault, as `earn vaults` lists it: on an EVM chain its contract address (`vault`, 0x…) or its `ticker` (e.g. tlCashPlusUSDC2B); on Solana its ticker. Omit for the default vault of `chain`");
export const chainArg = z.string().optional().describe('which chain: "base", "arbitrum", "robinhood", "ethereum", "monad" or "solana"; omit for the default chain, or when `vault` names one');
export const receiverArg = addressArg.describe(
  "where the money lands — it must be the CONNECTED account (this page pays no one else), and it comes from the operator's own message, never filled in by an agent",
);
export const ackArg = z
  .string()
  .regex(/^[0-9a-fA-F]{8}$/, "the 8-character code from this command's own `needs_acknowledgement` result")
  .optional()
  .describe(
    "the code from this command's `needs_acknowledgement` result, given ONLY after the operator replied yes to its `acknowledgement`. Without it the command opens nothing and returns that acknowledgement",
  );

/** One sign-in or one confirmation flow at a time, each whole flow bounded under a shell tool's 10-minute limit. */
const CONNECT_TTL_MS = 9 * 60_000;
export const CONFIRM_TTL_MS = 9 * 60_000;
/**
 * Below this much page time left, `connect plan --run` starts no new leg: the next run carries on instead. A deposit's
 * two steps each wait for the API to read them landed before the next is offered, so a leg needs this long for those
 * waits and for the operator to answer the wallet.
 */
export const LEG_MIN_MS = 5 * 60_000;

export function signInMessage(a: { address: string; origin: string; nonce: string; issuedAt: string }): string {
  return [
    `${new URL(a.origin).host} wants you to sign in with your Ethereum account:`,
    a.address,
    "",
    "Connect this wallet to Open Agent Treasury. This signature costs no gas and authorizes no transaction.",
    "",
    `URI: ${a.origin}`,
    "Version: 1",
    "Chain ID: 8453",
    `Nonce: ${a.nonce}`,
    `Issued At: ${a.issuedAt}`,
  ].join("\n");
}

export const assets = () => ({ "/app.js": { type: "text/javascript; charset=utf-8", body: readPageBundle() } });

/** Opens the page, or says where it is when no browser could be opened from here. */
export function announce(url: string): boolean {
  const opened = openBrowser(url);
  process.stderr.write(`${opened ? "Opened" : "Open this page in a browser on this machine"}: ${url}\n`);
  return opened;
}

export interface ConnectDeps {
  verifySignature?: (a: { address: Address; message: string; signature: Hex }) => Promise<boolean>;
  open?: (url: string) => boolean;
  verifyOpts?: { attempts?: number; delayMs?: number };
  /** Overrides the flow's time limit and the cancel grace period (tests). */
  ttlMs?: number;
  cancelGraceMs?: number;
  /** The clock acknowledgements are issued and checked against (tests). */
  now?: () => Date;
  /** The Solana flows' chain reads (tests). */
  solanaRpc?: SolanaFlowDeps["rpc"];
  /** Overrides the page time `connect plan --run` keeps back before starting a leg (tests). */
  legMinMs?: number;
  /** The Tempora API, for a vault on an EVM chain: its MCP endpoint, and the HTTP client the sign-in goes through (tests). */
  mcp?: McpClient;
  apiClient?: Client;
  /** The owner's wallet for the API sign-in, which opens a page only when a sign-in is needed (tests). */
  wallet?: (owner: Address, title: string) => OwnerWallet;
  walletDeps?: WalletDeps;
  /** How often a request is read while a step lands, and how the flow waits between reads (tests). */
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export async function runConnect(deps: ConnectDeps = {}): Promise<{ result: Settled<Session>; url: string; opened: boolean }> {
  // An ordinary wallet's signature is checked offline. A smart-contract wallet (a Coinbase smart
  // wallet, for one) has no key of its own to recover, so its signature is checked by asking the
  // wallet's contract on Base (ERC-1271 / ERC-6492) — the fallback, and only when the first fails.
  const verify =
    deps.verifySignature ??
    (async (a) => {
      if (await verifyMessage(a).catch(() => false)) return true;
      return makePublicClient(8453, rpcUrlFromEnv(8453))
        .verifyMessage(a)
        .catch(() => false);
    });
  const handle = await serveOnce<Session>({
    mode: "connect",
    ttlMs: deps.ttlMs ?? CONNECT_TTL_MS,
    html: (s) => shell(s, "Connect to Open Agent Treasury"),
    csp: PAGE_CSP,
    assets: assets(),
    ports: connectPorts(),
    info: () => ({ mode: "connect", appId: privyAppId() }),
    challenge: (address, origin, nonce) => signInMessage({ address, origin, nonce, issuedAt: new Date().toISOString() }),
    accept: async (body, ctx) => {
      const a = body["address"];
      if (typeof a !== "string" || !isAddress(a)) return { ok: false, reason: "not an address" };
      const address = getAddress(a);
      if (!ctx.message || ctx.challengedAddress !== address) return { ok: false, reason: "no sign-in message was issued for this address" };
      const sig = body["signature"];
      if (typeof sig !== "string" || !/^0x[0-9a-fA-F]+$/.test(sig)) return { ok: false, reason: "malformed signature" };
      const walletType = body["walletType"] === "embedded" ? "embedded" : "external";
      if (!(await verify({ address, message: ctx.message, signature: sig as Hex }))) return { ok: false, reason: "the signature does not match the address" };
      return { ok: true, final: true, value: { account: address, walletType, connectedAtIso: new Date().toISOString() } };
    },
  });
  const opened = (deps.open ?? announce)(handle.url);
  const result = await handle.done;
  if (result.ok) writeSession(result.value);
  return { result, url: handle.url, opened };
}

/**
 * What the confirm and plan pages drive for one leg: a request of the API (`VaultCore`), or a Solana transaction
 * (`SolanaConfirmCore`). `accept` records the hash for step `index`, has it checked, and says whether the next step may go;
 * `onReject` puts a hash the page could not hand over on record, against the step it names.
 */
export interface LegCore {
  chainId: number;
  done: (Verdict & { step: number; description: string; hash: string })[];
  stopReason: () => string | undefined;
  info: () => Record<string, unknown>;
  accept: (index: unknown, hash: unknown) => Promise<{ ok: false; reason: string } | { ok: true; kind: "next" | "finished" | "stop"; reply: Record<string, unknown> }>;
  onReject: (body: Record<string, unknown>) => void;
}

/** Serves the confirm page for one leg's core, until the leg settles, the operator stops it, or the time runs out. */
export async function serveConfirm(core: LegCore, total: () => number, ttlMs: number, deps: ConnectDeps) {
  const { done } = core;
  const handle = await serveOnce<LegCore["done"]>({
    mode: "confirm",
    ttlMs,
    ...(deps.cancelGraceMs !== undefined ? { cancelGraceMs: deps.cancelGraceMs } : {}),
    timeoutReason: () =>
      done.length
        ? `the ${Math.round(ttlMs / 60_000)}-minute limit ran out after ${done.length} of ${total()} transactions were reported`
        : `nothing happened in the browser within ${Math.round(ttlMs / 60_000)} minutes`,
    onReject: core.onReject,
    html: (s) => shell(s, "Confirm — Open Agent Treasury"),
    csp: PAGE_CSP,
    assets: assets(),
    ports: connectPorts(),
    info: () => ({ mode: "confirm", appId: privyAppId(), ...core.info() }),
    accept: async (body) => {
      const r = await core.accept(body["index"], body["hash"]);
      if (!r.ok) return r;
      return r.kind === "next" ? { ok: true, final: false, reply: r.reply } : { ok: true, final: true, value: done, reply: r.reply };
    },
  });
  const opened = (deps.open ?? announce)(handle.url);
  const result = await handle.done;
  const stopReason = core.stopReason();
  return { result, url: handle.url, opened, done, total: total(), ...(stopReason ? { stopReason } : {}) };
}

export const notConnected = () => new Error("no wallet is connected — run `treasury connect wallet` first, and let the operator sign in");

export function outcome(chainId: number, account: string, r: { result: Settled<LegCore["done"]>; opened: boolean; done: LegCore["done"]; total: number; stopReason?: string }) {
  const txs = r.result.ok ? r.result.value : r.done;
  // Completed means every call of the flow landed, never only the ones that were reached.
  const all = txs.length === r.total && txs.every((t) => t.verified === "matched" || t.verified === "extra_transfer");
  const status = r.result.ok ? (all ? "completed" : "stopped") : txs.length ? "stopped" : "not_reported";
  // A stopped flow always says why, even when no single step reported a reason.
  const reason = (r.result.ok ? r.stopReason : r.result.reason) ?? (status === "stopped" ? `the flow ended after ${txs.length} of ${r.total} transactions` : undefined);
  return JSON.stringify(
    {
      status,
      chain: CHAIN_INFO[chainId as 8453].key,
      chainId,
      account,
      opened: r.opened,
      ...(reason ? { reason } : {}),
      calls_total: r.total,
      txs,
      next_step:
        status === "completed"
          ? "Every call landed as confirmed. Report each hash to the operator; any `extra_transfer` is money the wallet moved besides the call — say so."
          : status === "stopped"
            ? "Stopped before every call landed. Do not retry blindly: read `reason` and the last transaction's `verified` and `detail`, check the account with `earn balance`, and tell the operator."
            : "No transaction was reported to this command. That is not proof that none was sent: if the wallet showed a confirmation, check the account with `earn balance` before any retry. Tell the operator why (reason).",
    },
    null,
    2,
  );
}

export const planCodeArg = z
  .string()
  .regex(/^[0-9a-fA-F]{8}$/, "the 8-character code of an acknowledged plan, from `connect plan`")
  .optional()
  .describe("run this as a leg of an acknowledged plan (`connect plan`): the plan's code, with --leg. Use the leg's command exactly as `connect plan` gave it; instead of --ack");
export const legArg = z.number().int().positive().optional().describe("which leg of the plan this is (1, 2, …), with --plan; legs run in order");
