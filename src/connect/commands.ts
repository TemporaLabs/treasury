/**
 * Agent Treasury — the connect commands, run by `src/cli.ts` as `treasury connect <command>`.
 *
 *   connect_status      which account is connected, if any
 *   connect_wallet      open the sign-in page; the operator connects a browser wallet, or signs in
 *                       with email / Google / Apple / X and gets a Privy embedded wallet
 *   connect_deposit     a deposit through the connected wallet; without --ack, return the operator's
 *                       acknowledgement (`ack.ts`) and open nothing; with the code, hand each step to the
 *                       connected wallet through the confirm page
 *   connect_withdraw    the same for a withdrawal
 *   connect_plan        one acknowledgement for several deposits and withdrawals, run leg by leg
 *   connect_disconnect  forget the connected account
 *
 * Nothing here signs. The page asks the operator's own wallet (an extension, or Privy's embedded wallet with its own
 * confirmation dialog) to send each step, after the operator has read it. On an EVM chain each deposit or withdrawal is
 * a request of the Tempora API (`vault-request.ts`): every step it prepares is checked by the client's own `checkSteps`
 * before the page may send it, and each hash goes back to the API, which reads the chain at it. On Solana the
 * transaction is built and checked here, and what landed is read from the chain (`solana.ts`). Both sign-in paths
 * prove the account the same way: the wallet signs a free sign-in message whose nonce is this flow's secret.
 *
 * The shared pieces (flags, time limits, the sign-in and confirm pages) are in `flow.ts`, the deposit and withdrawal
 * runs in `legs.ts`, and `connect plan` in `plan.ts`.
 */
import { z } from "zod";
import type { Command } from "../earn/commands.js";
import { redactEndpoints } from "../redact.js";
import { runConnectSolana } from "./solana.js";
import { amountArg, ackArg, chainArg, legArg, planCodeArg, receiverArg, runConnect, vaultArg, type ConnectDeps } from "./flow.js";
import { connectLegs } from "./legs.js";
import { clearOwnerTokens } from "./owner-tokens.js";
import { registerPlan } from "./plan.js";
import { clearSession, clearSolanaSession, readSession, readSolanaSession, writeSolanaSession } from "./session.js";

export { outcome, runConnect, signInMessage, type ConnectDeps } from "./flow.js";

export function buildConnectCommands(deps: ConnectDeps = {}): Record<string, Command> {
  const commands: Record<string, Command> = {};
  const register = <S extends z.ZodRawShape>(name: string, meta: { title: string; description: string; inputSchema: S }, handler: (args: z.infer<z.ZodObject<S>>) => Promise<string>) => {
    commands[name] = {
      ...meta,
      inputSchema: z.object(meta.inputSchema),
      handler: (async (args: z.infer<z.ZodObject<S>>) => {
        try {
          return await handler(args);
        } catch (e) {
          throw new Error(redactEndpoints(e instanceof Error ? e.message : String(e)));
        }
      }) as Command["handler"],
    };
  };

  register(
    "connect_status",
    {
      title: "Which wallet is connected",
      description:
        "The connected account and how it signed in (`external` browser wallet, or `embedded` Privy wallet from an email or social login), or `disconnected`. `solana` reports the connected Solana account the same way: EVM and Solana each have their own connection. Reads local files only.",
      inputSchema: {},
    },
    async () => {
      const s = readSession();
      const sol = readSolanaSession();
      return JSON.stringify(
        {
          ...(s ? { status: "connected", ...s } : { status: "disconnected", next_step: "run `treasury connect wallet` to let the operator sign in" }),
          solana: sol ? { status: "connected", ...sol } : { status: "disconnected", next_step: "run `treasury connect wallet --chain solana` for a vault on Solana" },
        },
        null,
        2,
      );
    },
  );

  register(
    "connect_wallet",
    {
      title: "Connect a wallet",
      description:
        "Opens the sign-in page in the operator's browser: one Connect button, then Privy's window with email, Google, Apple, X and browser wallets (MetaMask, Rabby, Coinbase Wallet). The operator signs a free sign-in message; nothing is spent. Waits until they finish (up to 9 minutes) and returns the connected account. Replaces any earlier connection. With --chain solana it connects a SOLANA wallet instead (Phantom, Solflare, Backpack, or a Privy wallet from an email or social login), for vaults on Solana; the EVM connection is kept.",
      inputSchema: { chain: z.string().optional().describe('"solana" to connect a Solana wallet; omit for an EVM wallet') },
    },
    async ({ chain }) => {
      if (chain !== undefined && chain !== "" && chain !== "solana") throw new Error(`--chain takes "solana" (a Solana wallet) or nothing (an EVM wallet, used on every EVM chain); got "${chain}"`);
      if (chain === "solana") {
        const r = await runConnectSolana(solanaDeps());
        if (!r.result.ok) return Promise.reject(new Error(`not connected: ${r.result.reason}`));
        writeSolanaSession(r.result.value);
        return JSON.stringify({ status: "connected", chain: "solana", ...r.result.value, opened: r.opened }, null, 2);
      }
      const before = readSession()?.account;
      const r = await runConnect(deps);
      if (!r.result.ok) return Promise.reject(new Error(`not connected: ${r.result.reason}`));
      // Another account: the owner tokens kept for the one before it go, as its acknowledgements do.
      if (before !== undefined && before !== r.result.value.account) clearOwnerTokens();
      return JSON.stringify({ status: "connected", ...r.result.value, opened: r.opened }, null, 2);
    },
  );

  register(
    "connect_disconnect",
    {
      title: "Forget the connected wallet",
      description: "Deletes the local connection record, the EVM and the Solana one, and the Tempora API sign-in tokens kept for it. It moves nothing and revokes nothing in the wallet itself.",
      inputSchema: {},
    },
    async () => JSON.stringify({ status: "disconnected", hadConnection: clearSession(), hadSolanaConnection: clearSolanaSession(), hadOwnerTokens: clearOwnerTokens() }, null, 2),
  );

  const now = deps.now ?? (() => new Date());

  const runs = connectLegs(deps, now);
  const { solanaDeps, depositLeg, withdrawLeg, modeOf, asText } = runs;

  register(
    "connect_deposit",
    {
      title: "Deposit through the connected wallet",
      description:
        "A deposit from the CONNECTED account. On an EVM chain the Tempora API prepares it (an approve of exactly the amount, then the deposit), and every step is checked by the client's own checks before the page may send it: the approval only to the vault's asset with the vault as spender, the deposit only into the vault paying the shares to the connected account, both for exactly the amount. Runs twice. Without --ack it opens NOTHING: it returns `needs_acknowledgement` with an `acknowledgement` to post to the operator word for word (it names the vault's terms version and sha256, which the deposit sends), and an `ack` code. Only after the operator replies yes, run it again with --ack <code>: then the confirm page opens (after a sign-in page, only when the API needs one), and the operator confirms each step in their wallet, one at a time; each hash goes to the API, which says how it landed (`verified`: `matched`, `extra_transfer`, `mismatch`, `reverted`, `unverified`). The result names the `requestId`; `earn request` reads it again. Run `earn quote --direction deposit` first. As a leg of a plan the operator acknowledged with `connect plan`, run it with --plan <code> --leg <n> instead of --ack, exactly as the plan gave it.",
      inputSchema: { vault: vaultArg, chain: chainArg, amount_usdc: amountArg, receiver: receiverArg, ack: ackArg, plan: planCodeArg, leg: legArg },
    },
    async (args) => asText(await depositLeg(args, modeOf(args))),
  );

  register(
    "connect_withdraw",
    {
      title: "Withdraw through the connected wallet",
      description:
        "A withdrawal for the CONNECTED account, paid to that same account. On an EVM chain the Tempora API prepares it and the step is checked before the page may send it: only from the vault, paid to and owned by the connected account, for exactly the amount. Runs twice, like `connect deposit`: without --ack it opens NOTHING and returns `needs_acknowledgement` with an `acknowledgement` to post to the operator word for word; only after their yes, run it again with --ack <code> and the confirm page opens. Pass --amount_usdc, or --all: on an EVM chain --all alone withdraws the whole position as it stands when the withdrawal runs, and with --shares_exact (copied verbatim from `earn balance`) exactly those shares; on Solana --all needs --shares_exact. Run `earn quote --direction withdraw` first. The second run returns the hash with `verified` as the API read it, and the `requestId`. As a leg of a plan the operator acknowledged with `connect plan`, run it with --plan <code> --leg <n> instead of --ack, exactly as the plan gave it.",
      inputSchema: {
        vault: vaultArg,
        chain: chainArg,
        receiver: receiverArg,
        amount_usdc: amountArg.optional(),
        all: z.boolean().optional(),
        shares_exact: z.string().regex(/^\d+(\.\d+)?$/).optional(),
        ack: ackArg,
        plan: planCodeArg,
        leg: legArg,
      },
    },
    async (args) => asText(await withdrawLeg(args, modeOf(args))),
  );

  registerPlan(register, deps, now, runs);
  return commands;
}
