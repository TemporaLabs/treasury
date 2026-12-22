/**
 * One deposit or withdrawal through the connected wallet, on an EVM chain (a request of the Tempora API) or on Solana:
 * described for the acknowledgement, then run on the operator's yes, alone or as a leg of a plan. `connectLegs` makes
 * them for one `buildConnectCommands`, with its dependencies and clock.
 */
import { getAddress, isAddress, type Address } from "viem";
import type { McpClient } from "@temporalabs/client/mcp";
import { CHAIN_INFO } from "../client.js";
import { solanaRpcUrlFromEnv } from "../client.js";
import { redactEndpoints } from "../redact.js";
import { listSolanaVaults, resolveAnyVault } from "../registry.js";
import type { SolanaVaultEntry } from "../registry-schema.js";
import { formatAmount, parseAmount } from "../units.js";
import { makeSolanaRpc } from "../solana/rpc.js";
import { readVault } from "../solana/vault.js";
import { mcpClient, vaultProduct, type VaultProduct } from "../earn/api.js";
import { apiClient, withOwner } from "../invest/api.js";
import { ownerWallet } from "../invest/flow.js";
import {
  acknowledgementText,
  checkAckDigest,
  checkPlanLeg,
  issueAckForDigest,
  solanaIntentDigest,
  summarizeSolana,
  type AckSummary,
  type PendingPlan,
  type PlanLeg,
  type PlanLegStatus,
  type PlanTx,
} from "./ack.js";
import { connectPorts, privyAppId } from "./config.js";
import { announce, assets, CONFIRM_TTL_MS, notConnected, outcome, serveConfirm, type ConnectDeps } from "./flow.js";
import { PAGE_CSP, shell } from "./page.js";
import { clearPendingAck, readPendingAck, readPlan, readSession, readSolanaSession, writePendingAck, writePlan, type Session } from "./session.js";
import { runConfirmSolana, type SolanaFlowDeps, type SolanaIntent } from "./solana.js";
import { noPageSignIn, startVaultCore, vaultLeg, type OwnerCall, type VaultAsk, type VaultCore, type VaultLeg } from "./vault-request.js";

/**
 * How a deposit or withdrawal run is authorised. `ack`: the single acknowledgement (none yet: issue it).
 * `plan`: leg `leg` of an acknowledged plan (`connect plan`). `describe`: work out the leg (on an EVM chain the API's
 * vault and the request body; on Solana the intent) and return what the acknowledgement would say, writing
 * nothing — how `connect plan` reads each of its legs.
 */
export type Mode = { kind: "ack"; ack: string | undefined } | { kind: "plan"; code: string; leg: number } | { kind: "describe" };
export interface Described {
  digest: string;
  summary: AckSummary;
}

export interface DepositArgs {
  vault?: string | undefined;
  chain?: string | undefined;
  amount_usdc: string;
  receiver: string;
}

export interface WithdrawArgs {
  vault?: string | undefined;
  chain?: string | undefined;
  receiver: string;
  amount_usdc?: string | undefined;
  all?: boolean | undefined;
  shares_exact?: string | undefined;
}

export function connectLegs(deps: ConnectDeps, now: () => Date) {
  /** What the Solana flows need from the connect commands: the same page, port, policy, app and time limits. */
  const solanaDeps = (): SolanaFlowDeps => ({
    open: deps.open ?? announce,
    ttlMs: deps.ttlMs ?? CONFIRM_TTL_MS,
    ...(deps.cancelGraceMs !== undefined ? { cancelGraceMs: deps.cancelGraceMs } : {}),
    ...(deps.verifyOpts ? { verifyOpts: deps.verifyOpts } : {}),
    ...(deps.solanaRpc ? { rpc: deps.solanaRpc } : {}),
    html: shell,
    csp: PAGE_CSP,
    assets: assets(),
    ports: connectPorts(),
    appId: privyAppId(),
  });

  const notConnectedSolana = () => new Error("no Solana wallet is connected — run `treasury connect wallet --chain solana` first, and let the operator sign in");


  /** A transaction as a plan keeps it: the hash, the verdict, and what else the wallet moved with it. */
  const planTx = (t: PlanTx): PlanTx => ({ hash: t.hash, verified: t.verified, ...(t.alsoMoved?.length ? { alsoMoved: t.alsoMoved } : {}) });

  /** Records a leg's progress on the plan it belongs to, unless a newer plan has replaced it meanwhile. */
  const markLeg = (code: string, index: number, update: Partial<PlanLeg>) => {
    const cur = readPlan();
    if (!cur || cur.code !== code) return;
    cur.legs[index] = { ...cur.legs[index]!, ...update };
    writePlan(cur);
  };

  /**
   * Runs leg `index` of `plan` through `run` (the existing confirm flow), recording it as running before the
   * page opens and as its outcome after, and adds where the plan stands to the result. A leg that throws, or
   * does not complete, ends the plan.
   */
  const runPlanLeg = async (plan: PendingPlan, index: number, run: (open: (url: string) => boolean) => Promise<string>): Promise<string> => {
    markLeg(plan.code, index, { status: "running" });
    let opened = false;
    const open = (url: string) => ((opened = true), (deps.open ?? announce)(url));
    let text: string;
    try {
      text = await run(open);
    } catch (e) {
      const message = redactEndpoints(e instanceof Error ? e.message : String(e));
      if (!opened) {
        // No page opened, so nothing could be sent: the leg stays pending and the plan stands.
        markLeg(plan.code, index, { status: "pending" });
        throw new Error(`${message} (no page opened and nothing was sent; leg ${plan.legs[index]!.leg} of the plan can run again)`);
      }
      markLeg(plan.code, index, { status: "not_reported", reason: message });
      throw e;
    }
    const r = JSON.parse(text) as { status: PlanLegStatus; txs?: PlanTx[]; reason?: string; next_step: string };
    const status: PlanLegStatus = r.status === "completed" ? "completed" : r.status === "stopped" ? "stopped" : "not_reported";
    markLeg(plan.code, index, { status, txs: (r.txs ?? []).map(planTx), ...(r.reason ? { reason: r.reason } : {}) });
    const leg = plan.legs[index]!;
    const next = plan.legs[index + 1];
    const next_step =
      status !== "completed"
        ? `The plan ended at leg ${leg.leg} of ${plan.legs.length}: the legs after it will not run. ${r.next_step}`
        : next
          ? `Leg ${leg.leg} of ${plan.legs.length} completed. Report its hashes to the operator, then run leg ${next.leg} without asking again (their yes covered every leg): ${next.command}`
          : `Leg ${leg.leg} of ${plan.legs.length} completed, and with it the whole plan. Report every leg's hashes to the operator (\`connect plan --status\` lists them).`;
    return JSON.stringify({ ...r, plan: { code: plan.code, leg: leg.leg, of: plan.legs.length }, next_step }, null, 2);
  };

  /** A Solana confirm flow's result, in the same shape as `outcome`'s. */
  const solanaOutcome = (session: Session, r: Awaited<ReturnType<typeof runConfirmSolana>>) => {
    const txs = r.result.ok ? r.result.value : r.done;
    const all = txs.length === r.total && txs.every((t) => t.verified === "matched" || t.verified === "extra_transfer");
    const status = r.result.ok ? (all ? "completed" : "stopped") : txs.length ? "stopped" : "not_reported";
    const reason = (r.result.ok ? r.stopReason : r.result.reason) ?? (status === "stopped" ? "the flow ended before the transaction was confirmed" : undefined);
    return JSON.stringify(
      {
        status,
        chain: "solana",
        chainId: null,
        account: session.account,
        opened: r.opened,
        ...(reason ? { reason } : {}),
        calls_total: r.total,
        txs,
        next_step:
          status === "completed"
            ? "The transaction landed as confirmed. Report its signature to the operator; any `extra_transfer` is money the wallet moved besides the call — say so."
            : status === "stopped"
              ? "Stopped before the transaction landed as confirmed. Do not retry blindly: read `reason` and the transaction's `verified` and `detail`, check the account with `earn balance --chain solana`, and tell the operator."
              : "No transaction was reported to this command. That is not proof that none was sent: if the wallet showed a confirmation, check the account with `earn balance --chain solana` before any retry. Tell the operator why (reason).",
      },
      null,
      2,
    );
  };

  /**
   * The Solana counterpart of `confirmVault`: the same two runs. The acknowledgement covers what the
   * operator asked for (`acked`: account, vault, action, raw amount), because the transaction itself is built
   * when the operator confirms. `intent` gives the shares and amount to build from; it runs again after the
   * acknowledgement is accepted, so a withdrawal by amount burns the shares worth that amount at that moment.
   */
  const confirmSolana = async (
    acked: { kind: "deposit" | "withdraw" | "withdraw-assets"; vault: SolanaVaultEntry; raw: bigint },
    amountText: string,
    session: Session,
    mode: Mode,
    intent: () => Promise<SolanaIntent>,
  ): Promise<string | Described> => {
    const digest = solanaIntentDigest(session.account, acked.vault.address, acked.kind, acked.raw);
    if (mode.kind === "describe" || (mode.kind === "ack" && mode.ack === undefined)) {
      // Resolves the request (for a withdrawal by amount, the shares it burns now), so one that cannot be priced
      // fails before the operator is asked. It is NOT the gate: no transaction is built or simulated here. The
      // --ack run builds and simulates it (buildForIntent) before any page opens.
      await intent();
      const summary = summarizeSolana(acked.kind === "deposit" ? "deposit" : "withdraw", acked.vault, amountText, session.account);
      if (mode.kind === "describe") return { digest, summary };
      const pending = issueAckForDigest(digest, now());
      writePendingAck(pending);
      return JSON.stringify(
        {
          status: "needs_acknowledgement",
          opened: false,
          action: acked.kind === "deposit" ? "deposit" : "withdraw",
          amount: summary.amount,
          chain: "solana",
          chainId: null,
          vault: summary.vault,
          account: session.account,
          receiver: session.account,
          acknowledgement: acknowledgementText(summary),
          ack: pending.code,
          expiresAtIso: pending.expiresAtIso,
          next_step: `Post \`acknowledgement\` to the operator word for word, as it is, and wait for their reply. Only an explicit yes they give after reading it is an acknowledgement: not a "go" from before they saw it, and not your own reading of the conversation. On yes, run this same command again with --ack ${pending.code} added, and the signing page opens. On anything else, stop. The code works once, for exactly this ${acked.kind === "deposit" ? "deposit" : "withdrawal"}, until ${pending.expiresAtIso}.`,
        },
        null,
        2,
      );
    }
    if (mode.kind === "plan") {
      const plan = readPlan();
      const index = checkPlanLeg(mode.code, mode.leg, plan, digest, now());
      const recordedElsewhere = (sig: string) => {
        const file = readPlan();
        return file?.code === plan!.code && file.legs.some((l) => l.txs?.some((t) => t.hash === sig));
      };
      return runPlanLeg(plan!, index, async (open) => solanaOutcome(session, await runConfirmSolana(await intent(), session, { ...solanaDeps(), open, recordedElsewhere })));
    }
    checkAckDigest(mode.ack!, readPendingAck(), digest, now());
    clearPendingAck();
    return solanaOutcome(session, await runConfirmSolana(await intent(), session, solanaDeps()));
  };

  /** A Solana withdrawal's shares: `shares_exact` verbatim, or the shares worth `amount_usdc`, rounded up. */
  const solanaWithdrawShares = async (vault: SolanaVaultEntry, amount_usdc: string | undefined, shares_exact: string | undefined): Promise<bigint> => {
    if (shares_exact !== undefined) return parseAmount(shares_exact, vault.shareDecimals, "shares_exact");
    const v = await readVault(deps.solanaRpc ?? makeSolanaRpc(solanaRpcUrlFromEnv()), vault);
    const amount = parseAmount(amount_usdc!, vault.asset.decimals, `withdrawal amount (${vault.asset.symbol})`);
    if (v.holdings.netAum === 0n) throw new Error(`${vault.symbol} holds nothing to withdraw`);
    return (amount * v.state.sharesIssued + v.holdings.netAum - 1n) / v.holdings.netAum;
  };

  /**
   * A Solana deposit or withdrawal as it is acknowledged (`acked`: the action and its raw amount; the digest adds the
   * account and vault) and the intent to build from. One derivation for a single run, a plan's leg run and `--run`.
   */
  const solanaRequest = (action: "deposit" | "withdraw", v: SolanaVaultEntry, a: { amount_usdc?: string | undefined; all?: boolean | undefined; shares_exact?: string | undefined }) => {
    if (action === "deposit") {
      const raw = parseAmount(a.amount_usdc!, v.asset.decimals, `deposit amount (${v.asset.symbol})`);
      if (raw === 0n) throw new Error("a deposit of 0");
      const intent: SolanaIntent = { kind: "deposit", vault: v, raw };
      return { acked: { kind: "deposit" as const, vault: v, raw }, amountText: `${formatAmount(raw, v.asset.decimals)} ${v.asset.symbol}`, intent: async () => intent };
    }
    const intent = async (): Promise<SolanaIntent> => {
      const raw = await solanaWithdrawShares(v, a.all ? undefined : a.amount_usdc, a.all ? a.shares_exact : undefined);
      if (raw === 0n) throw new Error("a withdrawal of 0");
      return { kind: "withdraw", vault: v, raw, ...(a.all ? {} : { assets: parseAmount(a.amount_usdc!, v.asset.decimals, `withdrawal amount (${v.asset.symbol})`) }) };
    };
    if (a.all) {
      const shares = parseAmount(a.shares_exact!, v.shareDecimals, "shares_exact");
      return { acked: { kind: "withdraw" as const, vault: v, raw: shares }, amountText: `${formatAmount(shares, v.shareDecimals)} ${v.symbol} shares`, intent };
    }
    const assets = parseAmount(a.amount_usdc!, v.asset.decimals, `withdrawal amount (${v.asset.symbol})`);
    return { acked: { kind: "withdraw-assets" as const, vault: v, raw: assets }, amountText: `${formatAmount(assets, v.asset.decimals)} ${v.asset.symbol}`, intent };
  };

  /** `--ack`, or `--plan` with `--leg`, never both: which authorisation this run uses. */
  const modeOf = (a: { ack?: string | undefined; plan?: string | undefined; leg?: number | undefined }): Mode => {
    if (a.plan !== undefined || a.leg !== undefined) {
      if (a.ack !== undefined) throw new Error("give --ack (a single acknowledgement) or --plan with --leg (a leg of an acknowledged plan), not both");
      if (a.plan === undefined || a.leg === undefined) throw new Error("--plan and --leg go together: the plan's code and the leg's number, as `connect plan` gave them");
      return { kind: "plan", code: a.plan, leg: a.leg };
    }
    return { kind: "ack", ack: a.ack };
  };

  const asText = (r: string | Described) => {
    if (typeof r !== "string") throw new Error("internal: a run returned a description");
    return r;
  };

  /**
   * Which vault a connect command names: a Solana vault (its ticker, or `chain: "solana"`), read and built here as
   * before; or, on an EVM chain, a vault the Tempora API lists, picked by its contract address or its ticker.
   */
  const solanaNamed = (vault: string | undefined, chain: string | undefined) => chain === "solana" || (vault !== undefined && listSolanaVaults().some((v) => v.symbol === vault));
  const apiProduct = (m: McpClient, vault: string | undefined, chain: string | undefined): Promise<VaultProduct> =>
    vaultProduct(m, vault, chain, listSolanaVaults().length > 0);

  /**
   * The owner's calls to the API for one run: the sign-in page opens only if the API needs a sign-in, and only before
   * the signing page opens. `pageOpen()` closes the sign-in page (when one opened) and, from then on, a sign-in the API
   * asks for stops the flow instead of opening a second page.
   */
  const ownerApi = (session: Session) => {
    const owner = getAddress(session.account);
    const w = deps.wallet ? deps.wallet(owner, "Sign in to the Tempora API") : ownerWallet(owner, "Sign in to the Tempora API", deps.walletDeps);
    const http = deps.apiClient ?? apiClient();
    const m = deps.mcp ?? mcpClient();
    let pageAllowed = true;
    // Before the signing page opens, a kept token must outlast the page itself: once it is open no sign-in can be asked
    // for, so a token that lapsed mid-flow would leave a sent step's hash unrecorded.
    const call: OwnerCall = (fn) =>
      withOwner(owner, (o, message) => (pageAllowed ? w.signIn(o, message) : noPageSignIn()), (token) => fn(m, token), {
        client: http,
        now: () => now().getTime(),
        minValidMs: pageAllowed ? (deps.ttlMs ?? CONFIRM_TTL_MS) : 0,
      });
    return {
      owner,
      m,
      call,
      pageOpen: async (outcome: { ok: true } | { ok: false; reason: string }) => {
        pageAllowed = false;
        await w.finish(outcome.ok ? { ok: true, text: "Signed in. Continue on the signing page." } : { ok: false, reason: outcome.reason }).catch(() => undefined);
      },
    };
  };

  /** A vault request's result, in the shape of `outcome`'s, naming the request so it can be read again. */
  const vaultOutcome = (core: VaultCore, session: Session, r: Awaited<ReturnType<typeof serveConfirm>>) => {
    const o = JSON.parse(outcome(core.chainId, session.account, r)) as Record<string, unknown> & { status: string; reason?: string };
    const read = `\`treasury earn request --request_id ${core.requestId}\``;
    return JSON.stringify(
      {
        ...o,
        requestId: core.requestId,
        ...(o.reason ? { reason: `${o.reason}; request ${core.requestId}: read it with ${read} before trying again` } : {}),
        ...(o.status === "completed" ? {} : { next_step: `${String(o["next_step"])} Read the request with ${read}: the API says how each step landed.` }),
      },
      null,
      2,
    );
  };

  /**
   * Runs one acknowledged vault leg on the signing page: the API request is started and checked before the page opens
   * (signing in first, on a page of its own, only when the API needs it), each checked step is put to the wallet there,
   * and each hash is handed to the API.
   */
  const runVault = async (leg: VaultLeg, session: Session, open?: (url: string) => boolean): Promise<string> => {
    const api = ownerApi(session);
    const ttlMs = deps.ttlMs ?? CONFIRM_TTL_MS;
    let core: VaultCore;
    try {
      core = await startVaultCore(leg, session, { call: api.call, ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}) }, Date.now() + ttlMs);
    } catch (e) {
      await api.pageOpen({ ok: false, reason: e instanceof Error ? e.message : String(e) });
      throw e;
    }
    await api.pageOpen({ ok: true });
    const r = await serveConfirm(core, core.total, ttlMs, { ...deps, ...(open ? { open } : {}) });
    await core.settle();
    return vaultOutcome(core, session, r);
  };

  /**
   * An EVM leg through the API: described for the acknowledgement (the vault, the amount and, for a deposit, the terms
   * version and sha256 the deposit sends), then run on the operator's yes. Without `ack` nothing opens; with it, the page
   * opens only for the leg the operator acknowledged, and the code is spent first so it never opens a second page.
   */
  const confirmVault = async (ask: VaultAsk, vault: string | undefined, chain: string | undefined, session: Session, receiver: Address, mode: Mode): Promise<string | Described> => {
    const owner = getAddress(session.account);
    const leg = vaultLeg(await apiProduct(deps.mcp ?? mcpClient(), vault, chain), owner, ask);
    if (mode.kind === "describe") return { digest: leg.digest, summary: leg.summary };
    if (mode.kind === "plan") {
      const plan = readPlan();
      const index = checkPlanLeg(mode.code, mode.leg, plan, leg.digest, now());
      return runPlanLeg(plan!, index, (open) => runVault(leg, session, open));
    }
    if (mode.ack === undefined) {
      const pending = issueAckForDigest(leg.digest, now());
      writePendingAck(pending);
      return JSON.stringify(
        {
          status: "needs_acknowledgement",
          opened: false,
          action: ask.action,
          amount: leg.summary.amount,
          chain: CHAIN_INFO[leg.chainId].key,
          chainId: leg.chainId,
          vault: leg.summary.vault,
          account: owner,
          receiver,
          ...(leg.summary.terms ? { terms: leg.summary.terms } : {}),
          acknowledgement: acknowledgementText(leg.summary),
          ack: pending.code,
          expiresAtIso: pending.expiresAtIso,
          next_step: `Post \`acknowledgement\` to the operator word for word, as it is, and wait for their reply. Only an explicit yes they give after reading it is an acknowledgement: not a "go" from before they saw it, and not your own reading of the conversation. On yes, run this same command again with --ack ${pending.code} added, and the signing page opens. On anything else, stop. The code works once, for exactly this ${ask.action === "deposit" ? "deposit" : "withdrawal"}, until ${pending.expiresAtIso}.`,
        },
        null,
        2,
      );
    }
    checkAckDigest(mode.ack, readPendingAck(), leg.digest, now());
    clearPendingAck();
    return runVault(leg, session);
  };

  const depositLeg = async ({ vault: symbol, chain, amount_usdc, receiver: rawReceiver }: DepositArgs, mode: Mode) => {
    if (!solanaNamed(symbol, chain)) {
      const session = readSession();
      if (!session) throw notConnected();
      const receiver = isAddress(rawReceiver) ? getAddress(rawReceiver) : rawReceiver;
      if (receiver !== session.account) throw new Error(`refused: --receiver ${receiver} is not the connected account ${session.account}; this page pays only the connected account (use \`earn prepare_deposit\` with the operator's own signer for anything else)`);
      return confirmVault({ action: "deposit", amount_usdc }, symbol, chain, session, receiver as Address, mode);
    }
    const target = resolveAnyVault(symbol, chain);
    if (target.family === "solana") {
      const session = readSolanaSession();
      if (!session) throw notConnectedSolana();
      if (rawReceiver !== session.account) throw new Error(`refused: --receiver ${rawReceiver} is not the connected Solana account ${session.account}; on Solana the shares can only go to the account that deposits`);
      const r = solanaRequest("deposit", target.vault, { amount_usdc });
      return confirmSolana(r.acked, r.amountText, session, mode, r.intent);
    }
    throw new Error(`vault "${symbol}" is not on solana`);
  };

  const withdrawLeg = async ({ vault: symbol, chain, receiver: rawReceiver, amount_usdc, all, shares_exact }: WithdrawArgs, mode: Mode) => {
    if (all && amount_usdc) throw new Error("give --amount_usdc or --all with --shares_exact, not both");
    if (!all && shares_exact) throw new Error("--shares_exact goes with --all; for an amount in the asset, use --amount_usdc alone");
    if (!all && !amount_usdc) throw new Error("provide --amount_usdc, or --all (with --shares_exact on Solana)");
    if (!solanaNamed(symbol, chain)) {
      // Through the API: --all alone withdraws the whole position as it stands when the withdrawal runs; with
      // --shares_exact, exactly those shares.
      const session = readSession();
      if (!session) throw notConnected();
      const receiver = isAddress(rawReceiver) ? getAddress(rawReceiver) : rawReceiver;
      if (receiver !== session.account) throw new Error(`refused: --receiver ${receiver} is not the connected account ${session.account}; this page pays only the connected account`);
      return confirmVault({ action: "withdraw", amount_usdc, all, shares_exact }, symbol, chain, session, receiver as Address, mode);
    }
    if (all && !shares_exact) throw new Error("--all requires --shares_exact (copy it verbatim from `earn balance`)");
    const target = resolveAnyVault(symbol, chain);
    if (target.family === "solana") {
      const session = readSolanaSession();
      if (!session) throw notConnectedSolana();
      if (rawReceiver !== session.account) throw new Error(`refused: --receiver ${rawReceiver} is not the connected Solana account ${session.account}; on Solana a withdrawal pays only the account whose shares burn`);
      const r = solanaRequest("withdraw", target.vault, { amount_usdc, all, shares_exact });
      return confirmSolana(r.acked, r.amountText, session, mode, r.intent);
    }
    throw new Error(`vault "${symbol}" is not on solana`);
  };

  return { solanaDeps, notConnectedSolana, planTx, markLeg, runPlanLeg, solanaOutcome, confirmSolana, solanaWithdrawShares, solanaRequest, modeOf, asText, solanaNamed, apiProduct, ownerApi, vaultOutcome, runVault, confirmVault, depositLeg, withdrawLeg };
}

export type ConnectLegs = ReturnType<typeof connectLegs>;
