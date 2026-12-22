/**
 * `connect plan`: one acknowledgement for several deposits and withdrawals, then one signing page that walks every
 * leg in order (`--run`), or each leg on a page of its own (`connect deposit|withdraw … --plan <code> --leg <n>`).
 */
import { getAddress, isAddress, type Address } from "viem";
import { z } from "zod";
import type { Product } from "@temporalabs/client";
import { CHAIN_INFO, solanaRpcUrlFromEnv, type SupportedChainId } from "../client.js";
import { explorerTxUrl } from "../links.js";
import { redactEndpoints } from "../redact.js";
import { listSolanaVaults, resolveAnyVault } from "../registry.js";
import { formatAmount, parseAmount } from "../units.js";
import { makeSolanaRpc, type SolanaRpc } from "../solana/rpc.js";
import { tokenBalance } from "../solana/vault.js";
import { associatedTokenAccount } from "../solana/kvault.js";
import { chainOf, listedVault, mcpClient, shortAddress, tickerOf, vaultProduct, vaultProducts, type VaultProduct } from "../earn/api.js";
import { failure as apiFailure } from "../invest/api.js";
import {
  checkPlanAck,
  checkPlanLeg,
  issuePlan,
  planAcknowledgementText,
  PLAN_MAX_LEGS,
  solanaIntentDigest,
  planExpired,
  type PendingPlan,
  type PlanLeg,
  type PlanLegArgs,
  type PlanLegStatus,
  type PlanTx,
} from "./ack.js";
import { connectPorts, privyAppId } from "./config.js";
import { ackArg, announce, assets, CONFIRM_TTL_MS, LEG_MIN_MS, notConnected, type ConnectDeps, type Register } from "./flow.js";
import { newSecret, serveOnce } from "./http.js";
import type { ConnectLegs, Described, WithdrawArgs } from "./legs.js";
import { PAGE_CSP, shell } from "./page.js";
import { readPlan, readSession, readSolanaSession, writePlan, type Session } from "./session.js";
import { buildForIntent, prepareConfirmSolana, type SolanaConfirmCore, type SolanaIntent } from "./solana.js";
import { startVaultCore, vaultLeg, type VaultCore, type VaultLeg } from "./vault-request.js";

/** Registers `connect_plan` on `register`, using the deposit and withdrawal runs of `runs`. */
export function registerPlan(register: Register, deps: ConnectDeps, now: () => Date, runs: ConnectLegs): void {
  const { depositLeg, withdrawLeg, solanaNamed, notConnectedSolana, ownerApi, markLeg, planTx, solanaRequest } = runs;

  /** One leg of `--legs`, as typed: `deposit <vault> <amount>` or `withdraw <vault> <amount|all>`. */
  const parseLegs = (text: string) => {
    const parts = text
      .split(/[;\n]/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length === 0) throw new Error('--legs names no leg; give e.g. "deposit tlCashPlusUSDC2B 1; withdraw tlCashPlusUSDC2C all"');
    if (parts.length > PLAN_MAX_LEGS) throw new Error(`a plan holds at most ${PLAN_MAX_LEGS} legs, and --legs names ${parts.length}; split it into more than one plan`);
    return parts.map((p, i) => {
      const [action, vault, amount, ...rest] = p.split(/\s+/);
      const where = `leg ${i + 1} ("${p}")`;
      if (rest.length || !vault || !amount) throw new Error(`${where}: write each leg as "deposit <vault> <amount>" or "withdraw <vault> <amount|all>"`);
      if (action !== "deposit" && action !== "withdraw") throw new Error(`${where}: the action is "deposit" or "withdraw", not "${action}"`);
      if (amount === "all") {
        if (action === "deposit") throw new Error(`${where}: "all" withdraws a whole position; a deposit takes an amount the operator chose`);
      } else if (!/^\d+(\.\d+)?$/.test(amount)) throw new Error(`${where}: "${amount}" is not a plain decimal amount (e.g. "25" or "12.5"), or "all" for a whole withdrawal`);
      return { action, vault, amount } as { action: "deposit" | "withdraw"; vault: string; amount: string };
    });
  };

  /** The account's whole share balance in `symbol`, read now: what a `withdraw <vault> all` leg redeems. */
  const wholePosition = async (symbol: string, account: string): Promise<string> => {
    const target = resolveAnyVault(symbol);
    if (target.family !== "solana") throw new Error(`internal: ${symbol} is not a vault on Solana`);
    const v = target.vault;
    const held = await tokenBalance(deps.solanaRpc ?? makeSolanaRpc(solanaRpcUrlFromEnv()), await associatedTokenAccount(account, v.sharesMint));
    return formatAmount(held.amount, v.shareDecimals);
  };

  /**
   * Every leg of `--legs`, described exactly as its own run will be, with the args that run takes. A vault on an EVM
   * chain is the Tempora API's, picked by its contract address or its ticker and kept as its address; a vault on Solana
   * is the registry's.
   */
  const describeLegs = async (text: string) => {
    const parsed = parseLegs(text);
    const out: { action: "deposit" | "withdraw"; symbol: string; chain: string; family: "evm" | "solana"; args: WithdrawArgs; d: Described; whole: boolean; asset: { symbol: string; decimals: number } }[] = [];
    for (const [i, l] of parsed.entries()) {
      const onSolana = solanaNamed(l.vault, undefined);
      const session = onSolana ? readSolanaSession() : readSession();
      if (!session) throw onSolana ? notConnectedSolana() : notConnected();
      let symbol: string;
      let chain: string;
      let asset: { symbol: string; decimals: number };
      if (onSolana) {
        const target = resolveAnyVault(l.vault);
        symbol = target.vault.symbol;
        chain = "solana";
        asset = target.vault.asset;
      } else {
        const p = await vaultProduct(deps.mcp ?? mcpClient(), l.vault, undefined, listSolanaVaults().length > 0);
        symbol = p.vault.vaultAddress;
        chain = chainOf(p).chain ?? p.vault.chain;
        asset = { symbol: p.tokens[0] ?? "the vault's asset", decimals: p.vault.assetDecimals };
      }
      const whole = l.amount === "all";
      // A whole withdrawal must be the only leg on its vault that could change that balance before it runs, and
      // nothing on that vault can follow it.
      const earlier = out.find((o) => o.symbol === symbol);
      if (whole && earlier) {
        throw new Error(`leg ${i + 1} withdraws all of ${symbol}, which an earlier leg ${earlier.action === "deposit" ? "deposits into" : "withdraws from"}; withdraw it in a later plan`);
      }
      if (earlier?.whole) throw new Error(`leg ${i + 1} is on ${symbol}, which an earlier leg withdraws in full; put it in a later plan`);
      // The receiver is the connected account for the leg's chain family: the only account a page pays.
      let args: WithdrawArgs = { vault: symbol, receiver: session.account, amount_usdc: l.amount };
      if (whole) {
        if (onSolana) {
          // On Solana a whole withdrawal is bound to the share balance read now.
          const shares = await wholePosition(symbol, session.account);
          if (/^0(\.0+)?$/.test(shares)) throw new Error(`leg ${i + 1} withdraws all of ${symbol}, but ${session.account} holds no shares of it`);
          args = { vault: symbol, receiver: session.account, all: true, shares_exact: shares };
        } else {
          // Through the API, the whole position as it stands when the withdrawal runs.
          args = { vault: symbol, receiver: session.account, all: true };
        }
      }
      const d =
        l.action === "deposit"
          ? await depositLeg({ vault: symbol, receiver: session.account, amount_usdc: l.amount }, { kind: "describe" })
          : await withdrawLeg(args, { kind: "describe" });
      if (typeof d === "string") throw new Error("internal: a leg did not describe itself");
      if (whole && onSolana) d.summary.amount = `${args.shares_exact} ${symbol} shares (your whole position, read when this plan was made; shares that arrive after that are not included)`;
      out.push({ action: l.action, symbol, chain, family: onSolana ? "solana" : "evm", args, d, whole, asset });
    }
    return out;
  };

  /** "deposit 3 USDC and 1 USDG; withdraw 1 USDC and the whole position in 2 vaults". */
  const planTotals = (legs: Awaited<ReturnType<typeof describeLegs>>) => {
    const sum = (action: "deposit" | "withdraw") => {
      const by = new Map<string, { raw: bigint; decimals: number }>();
      for (const l of legs.filter((x) => x.action === action && !x.whole)) {
        const t = by.get(l.asset.symbol) ?? { raw: 0n, decimals: l.asset.decimals };
        t.raw += parseAmount(l.args.amount_usdc!, l.asset.decimals, "amount");
        by.set(l.asset.symbol, t);
      }
      const parts = [...by].map(([s, t]) => `${formatAmount(t.raw, t.decimals)} ${s}`);
      const whole = legs.filter((x) => x.action === action && x.whole).length;
      if (whole) parts.push(`the whole position in ${whole} ${whole === 1 ? "vault" : "vaults"}`);
      return parts.length ? `${action} ${parts.join(" and ")}` : undefined;
    };
    return [sum("deposit"), sum("withdraw")].filter((x): x is string => x !== undefined);
  };

  /** The command that runs one leg, exactly: what `connect plan` hands the agent. */
  const legCommand = (l: Awaited<ReturnType<typeof describeLegs>>[number], code: string, leg: number) =>
    [
      `connect ${l.action}`,
      `--vault ${l.symbol}`,
      ...(l.args.all ? ["--all", ...(l.args.shares_exact !== undefined ? [`--shares_exact ${l.args.shares_exact}`] : [])] : [`--amount_usdc ${l.args.amount_usdc}`]),
      `--receiver ${l.args.receiver}`,
      `--plan ${code}`,
      `--leg ${leg}`,
    ].join(" ");

  /** A leg's arguments as the plan file keeps them, so `--run` rebuilds the same calls. */
  const legArgs = (a: WithdrawArgs): PlanLegArgs => ({
    vault: a.vault!,
    receiver: a.receiver,
    ...(a.all ? { all: true, ...(a.shares_exact !== undefined ? { shares_exact: a.shares_exact } : {}) } : { amount_usdc: a.amount_usdc! }),
  });

  /**
   * The vault leg `leg` was acknowledged as, described again for the connected account from the vault the API lists now;
   * `checkPlanLeg` holds it to its digest, so a vault, amount or terms that changed since are refused.
   */
  const legVault = (leg: PlanLeg, session: Session, listed: readonly Product[]): VaultLeg => {
    const a = leg.args;
    if (!a) throw new Error(`refused: leg ${leg.leg} was recorded without its arguments (a plan made by an older version); make the plan again with \`connect plan --legs\``);
    const owner = getAddress(session.account);
    if (!isAddress(a.receiver) || getAddress(a.receiver) !== owner) throw new Error(`refused: leg ${leg.leg} pays ${a.receiver}, which is not the connected account ${owner}`);
    const p = listedVault(listed, a.vault, leg.chain, listSolanaVaults().length > 0);
    return vaultLeg(p, owner, { action: leg.action, amount_usdc: a.amount_usdc, all: a.all, shares_exact: a.shares_exact });
  };

  /**
   * A Solana leg as it was acknowledged, rebuilt for the connected Solana account: its digest, which `checkPlanLeg`
   * holds it to, and the intent its transaction is built from. The same derivation as its own `--plan --leg` run.
   */
  const legSolana = (leg: PlanLeg, session: Session): { digest: string; intent: () => Promise<SolanaIntent> } => {
    const a = leg.args;
    if (!a) throw new Error(`refused: leg ${leg.leg} was recorded without its arguments (a plan made by an older version); make the plan again with \`connect plan --legs\``);
    const target = resolveAnyVault(a.vault);
    if (target.family !== "solana") throw new Error(`refused: leg ${leg.leg} names ${a.vault}, which is not a vault on Solana`);
    if (a.receiver !== session.account) throw new Error(`refused: leg ${leg.leg} pays ${a.receiver}, which is not the connected Solana account ${session.account}`);
    const r = solanaRequest(leg.action, target.vault, a);
    return { digest: solanaIntentDigest(session.account, target.vault.address, r.acked.kind, r.acked.raw), intent: r.intent };
  };

  /** What the page shows for a leg: the sentence, where the money goes, and how far it got. */
  const legView = (leg: PlanLeg, listed: readonly Product[]) => {
    const base = { leg: leg.leg, action: leg.action, amount: leg.amount, receiver: leg.args?.receiver, status: leg.status, ...(leg.reason ? { reason: leg.reason } : {}), txs: leg.txs ?? [] };
    if (leg.chain === "solana") {
      const target = resolveAnyVault(leg.vault);
      const v = target.vault;
      const explorer = `https://solscan.io/account/${v.address}`;
      return { ...base, family: "solana", chainId: null, chainName: "Solana", vault: { symbol: v.symbol, name: v.name, address: v.address, asset: v.asset.symbol, assetAddress: v.asset.address, links: { explorer } }, txBase: "https://solscan.io/tx/" };
    }
    const p = listed.find((x): x is VaultProduct => x.kind === "vault" && x.vault !== undefined && x.vault.vaultAddress.toLowerCase() === leg.vault.toLowerCase() && chainOf(x as VaultProduct).chain === leg.chain);
    const chainId = p ? chainOf(p).chainId : null;
    return {
      ...base,
      family: "evm",
      chainId,
      chainName: chainId !== null ? CHAIN_INFO[chainId as SupportedChainId].name : leg.chain,
      vault: p
        ? { symbol: tickerOf(p), name: p.name, address: p.vault.vaultAddress, asset: p.tokens[0] ?? "", assetAddress: p.vault.assetAddress, links: { explorer: p.vaultLinks?.explorer ?? "" } }
        : { symbol: shortAddress(leg.vault), name: leg.vault, address: leg.vault, asset: "", assetAddress: "", links: { explorer: "" } },
      txBase: chainId !== null ? explorerTxUrl(chainId as SupportedChainId, "") : "",
    };
  };

  /** The plan as `--run` and `--status` report it. */
  const planSummary = (p: PendingPlan) => p.legs.map((l) => ({ leg: l.leg, action: l.action, vault: l.vault, chain: l.chain, amount: l.amount, status: l.status, ...(l.reason ? { reason: l.reason } : {}), txs: l.txs ?? [] }));

  /**
   * `connect plan --run`: ONE page for every leg of the acknowledged plan (#174), EVM and Solana legs alike (#184).
   * Each leg is still worked out again, held to the digest it was acknowledged as (`checkPlanLeg`), and checked the
   * same way as its own run: an EVM leg as a request of the Tempora API whose every step `checkSteps` holds to the
   * leg (`startVaultCore`), its landing read by the API; a Solana leg's transaction through
   * `buildForIntent` when the leg starts and again when the operator presses for it (`prepareConfirmSolana`: a
   * blockhash lasts about a minute), checked from what landed. One leg at a time; a leg that does not complete ends
   * the plan, exactly as `--plan --leg`. The page lives across runs: it keeps the plan's secret and port, so a run that
   * stops for the shell's time limit (`in_progress`, never mid-leg) and the run after it serve the same page, and the
   * operator's tab carries on.
   */
  const runPlanPage = async (): Promise<string> => {
    const plan = readPlan();
    if (!plan) throw new Error("no plan is pending; `connect plan --legs …` makes one");
    if (!plan.acknowledged) throw new Error(`refused: plan ${plan.code} has not been acknowledged; post its acknowledgement and, on the operator's yes, run \`connect plan\` with --ack ${plan.code}`);
    // Each chain family's connection, needed only when the plan has a leg on it: a Solana-only plan needs no EVM one.
    const isSolana = (l: PlanLeg) => l.chain === "solana";
    const session = plan.legs.some((l) => !isSolana(l)) ? readSession() : undefined;
    if (plan.legs.some((l) => !isSolana(l)) && !session) throw notConnected();
    const solSession = plan.legs.some(isSolana) ? readSolanaSession() : undefined;
    if (plan.legs.some(isSolana) && !solSession) throw notConnectedSolana();
    let solRpc: SolanaRpc | undefined;
    const solanaRpc = () => (solRpc ??= deps.solanaRpc ?? makeSolanaRpc(solanaRpcUrlFromEnv()));
    const report = (status: string, p: PendingPlan, extra: Record<string, unknown>, next_step: string) =>
      JSON.stringify({ status, code: p.code, expiresAtIso: p.expiresAtIso, ...extra, legs: planSummary(p), next_step }, null, 2);
    const endedReport = (p: PendingPlan, opened = false) => {
      const ended = p.legs.find((l) => l.status !== "pending" && l.status !== "completed");
      if (ended) {
        return report(
          ended.status === "running" ? "not_reported" : ended.status,
          p,
          { opened },
          ended.status === "running"
            ? `Leg ${ended.leg}'s run never finished, so whether it sent anything is not known here. Check the account with \`earn balance\` and tell the operator; the legs after it do not run.`
            : `The plan ended at leg ${ended.leg} (${ended.status}${ended.reason ? `: ${ended.reason}` : ""}); the legs after it did not run. Report each leg's transactions to the operator, check the account with \`earn balance\`, and do not retry blindly.`,
        );
      }
      if (p.legs.every((l) => l.status === "completed")) {
        return report("completed", p, { opened }, "Every leg landed as confirmed. Report each leg's transactions to the operator; any `extra_transfer` is money the wallet moved besides the call — say so.");
      }
      return undefined;
    };
    const done0 = endedReport(plan);
    if (done0) return done0;
    if (planExpired(plan, now())) {
      return report("expired", plan, { opened: false }, `The plan expired at ${plan.expiresAtIso}; legs that had not started did not run. Tell the operator; for what is left, make a new plan and ask again.`);
    }
    // Every leg still to run must rebuild to what was acknowledged, for the connected account of its family, before a
    // page opens.
    const account = session?.account as Address | undefined;
    // The vaults the API lists now, for the EVM legs: what each is described from again, and what the page shows.
    const evmPending = plan.legs.some((l) => !isSolana(l) && l.status === "pending");
    const listed = plan.legs.some((l) => !isSolana(l)) ? await vaultProducts(deps.mcp ?? mcpClient()) : [];
    const legDigest = (l: PlanLeg) => (isSolana(l) ? legSolana(l, solSession!).digest : legVault(l, session!, listed).digest);
    for (const l of plan.legs.filter((x) => x.status === "pending")) {
      if (legDigest(l) !== l.digest) {
        const who = isSolana(l) ? solSession!.account : account;
        throw new Error(`refused: leg ${l.leg} is not what the operator acknowledged for the connected account ${who} (the account, an amount or a share balance changed); make a new plan with \`connect plan --legs\``);
      }
    }

    // An EVM leg's owner calls to the API need a sign-in: made now, on a page of its own and only if the API needs one,
    // because the plan's page cannot ask the wallet to sign one in the middle of a leg.
    const api = session && evmPending ? ownerApi(session) : undefined;
    if (api) {
      const r = await api.call((m, ownerToken) => m.positions({}, { ownerToken })).catch((e: unknown) => ({ ok: false as const, thrown: e }));
      if (!r.ok) {
        const why = "thrown" in r ? (r.thrown instanceof Error ? r.thrown.message : String(r.thrown)) : apiFailure("The Tempora API sign-in did not complete", r).message;
        await api.pageOpen({ ok: false, reason: why });
        throw new Error(`${why} (no page opened for the plan and nothing was sent)`);
      }
      await api.pageOpen({ ok: true });
    }
    const settling: Promise<void>[] = [];

    const ttlMs = deps.ttlMs ?? CONFIRM_TTL_MS;
    const legMinMs = deps.legMinMs ?? LEG_MIN_MS;
    const endsAt = Date.now() + ttlMs;
    // The leg in the wallet, with its family's confirm core.
    type Current = { index: number; family: "evm"; core: VaultCore } | { index: number; family: "solana"; core: SolanaConfirmCore };
    let current: Current | undefined;
    let paused = false;
    // This run's own copy of its plan: every leg outcome is recorded here first, and the report is built from it. The
    // plan file is written too, but only while it still holds this plan (`markLeg`): another command can replace it
    // (`connect plan --legs`) or clear it (`connect disconnect`, `connect wallet`) while the page is open, and an
    // outcome must never land on another plan, nor be lost with the file.
    const mine: PendingPlan = structuredClone(plan);
    const record = (index: number, update: Partial<PlanLeg>) => {
      mine.legs[index] = { ...mine.legs[index]!, ...update };
      markLeg(plan.code, index, update);
    };
    const replaced = () => readPlan()?.code !== plan.code;
    // Pending here AND in the file: a `--plan --leg` run of the same plan, in another shell, marks its leg running in
    // the file, and the page must not start that leg too.
    const startable = (index: number) => mine.legs[index]?.status === "pending" && readPlan()?.legs[index]?.status === "pending";
    // Once the plan is replaced or cleared, no leg starts: the first one still pending is recorded as stopped.
    const endReplaced = () => {
      const next = mine.legs.findIndex((l) => l.status === "pending");
      if (next >= 0) mine.legs[next] = { ...mine.legs[next]!, status: "stopped", reason: "the plan was replaced or cleared by another command while its page was open" };
    };
    const reused = plan.page;
    const legStatusOf = (status: PlanLegStatus, txs: readonly PlanTx[], reason?: string) => ({ status, txs: txs.map(planTx), ...(reason ? { reason } : {}) });
    const pendingLeft = () => mine.legs.some((l) => l.status === "pending");

    const serve = (secret: string, ports: readonly number[]) => serveOnce<"settled">({
      mode: "plan",
      secret,
      ttlMs,
      ...(deps.cancelGraceMs !== undefined ? { cancelGraceMs: deps.cancelGraceMs } : {}),
      timeoutReason: () => (current ? "the page's time limit ran out during a leg" : "paused for the shell's time limit"),
      html: (s) => shell(s, "Your plan — Open Agent Treasury"),
      csp: PAGE_CSP,
      assets: assets(),
      ports,
      info: () => {
        const p = mine;
        return {
          mode: "plan",
          appId: privyAppId(),
          ...(session ? { account, walletType: session.walletType } : {}),
          ...(solSession ? { solanaAccount: solSession.account, solanaWalletType: solSession.walletType } : {}),
          code: p.code,
          expiresAtIso: p.expiresAtIso,
          legMinMs,
          legs: p.legs.map((l) => legView(l, listed)),
          current: current ? { leg: p.legs[current.index]!.leg, ...current.core.info() } : null,
        };
      },
      // The operator stopped the plan on the page: after the wallet declined (nothing sent), or between legs. A hash
      // the page could not hand over is put on record first, and its leg is then "may have been sent".
      onReject: (body) => {
        const reason = typeof body["reason"] === "string" ? body["reason"].slice(0, 300) : "stopped on the page";
        if (current) {
          current.core.onReject(body);
          // A hash the page could not hand over is still handed to the API, by that hash; the run waits for it.
          if (current.family === "evm") settling.push(current.core.settle());
          const out = current.core.done;
          const unverified = out.some((t) => t.verified === "unverified");
          record(current.index, unverified ? legStatusOf("not_reported", out, `may have been sent: ${reason}`) : legStatusOf(body["declined"] === true ? "stopped" : "not_reported", out, reason));
          current = undefined;
          return;
        }
        const next = mine.legs.findIndex((l) => l.status === "pending");
        if (next < 0) return;
        // `unprepared`: the page could not get ready before this leg (a plan's Solana account is connected and checked
        // when it starts), so nothing was asked of the wallet.
        const stop = { status: "stopped" as const, reason: body["unprepared"] === true ? `not prepared: ${reason}` : `the operator stopped the plan before this leg: ${reason}` };
        // A leg another shell is running keeps its record in the file: that run writes its own outcome.
        if (startable(next)) record(next, stop);
        else mine.legs[next] = { ...mine.legs[next]!, ...stop };
      },
      accept: async (body) => {
        if (body["start"] !== undefined) {
          if (current) return { ok: false, reason: "a leg is already in progress on this page" };
          // Never start a leg the page cannot finish: hand over to the next run instead.
          if (endsAt - Date.now() < legMinMs) {
            paused = true;
            return { ok: true, final: true, value: "settled", reply: { paused: true } };
          }
          if (replaced()) {
            endReplaced();
            return { ok: false, fatal: true, reason: "this plan was replaced or cleared by another command, so nothing more runs on this page" };
          }
          if (planExpired(mine, now())) return { ok: false, fatal: true, reason: `the plan expired at ${mine.expiresAtIso}; legs that had not started do not run` };
          const leg = mine.legs.find((l) => l.leg === body["start"]);
          if (!leg) return { ok: false, reason: `no leg ${String(body["start"])} in this plan` };
          if (!startable(mine.legs.indexOf(leg))) return { ok: false, reason: `leg ${leg.leg} is running, or has run, elsewhere; this page does not start it` };
          let next: Current;
          try {
            if (isSolana(leg)) {
              // Held to its digest now; its shares (a withdrawal by amount) worked out now; and the gate and simulation
              // run on a transaction built now, before the leg is marked running. The wallet's transaction is built later,
              // at the operator's press.
              const sl = legSolana(leg, solSession!);
              const index = checkPlanLeg(plan.code, leg.leg, mine, sl.digest, now());
              const intent = await sl.intent();
              await buildForIntent(solanaRpc(), intent, solSession!.account);
              next = { index, family: "solana", core: await prepareConfirmSolana(intent, solSession!, solanaRpc(), deps.verifyOpts, endsAt, (sig) => {
                const file = readPlan();
                return [mine.legs, file?.code === plan.code ? file.legs : []].some((legs) => legs.some((l) => l.txs?.some((t) => t.hash === sig)));
              }) };
            } else {
              const vl = legVault(leg, session!, listed);
              const index = checkPlanLeg(plan.code, leg.leg, mine, vl.digest, now());
              next = { index, family: "evm", core: await startVaultCore(vl, session!, { call: api!.call, ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}) }, endsAt) };
            }
          } catch (e) {
            return { ok: false, reason: redactEndpoints(e instanceof Error ? e.message : String(e)) };
          }
          // Preparing awaits the chain reads, and meanwhile the page may have stopped the plan, another tab may have
          // started this leg, or another command may have replaced the plan.
          if (current || !startable(next.index) || replaced()) {
            // A request this start made at the API, with nothing sent for it, is withdrawn.
            if (next.family === "evm") settling.push(next.core.settle());
            return { ok: false, reason: "the plan was stopped, replaced, or this leg started, while it was being prepared" };
          }
          record(next.index, { status: "running" });
          current = next;
          return { ok: true, final: false, reply: { started: leg.leg } };
        }
        if (!current) return { ok: false, reason: "no leg is in progress; start one first" };
        const cur = current;
        if (cur.family === "solana" && body["build"] === true) {
          // The operator pressed for this Solana leg's transaction: built now, for this leg only, and handed to no other.
          const b = await cur.core.build();
          if (current !== cur) return { ok: false, reason: "the plan was stopped on the page while this step was being prepared" };
          return b.ok ? { ok: true, final: false, reply: b.reply } : b;
        }
        const r = cur.family === "solana" ? await cur.core.accept(body["hash"]) : await cur.core.accept(body["index"], body["hash"]);
        if (current !== cur) {
          // The plan was stopped on the page, or the page's time limit ended the leg, while this step's receipt was being
          // read, and its leg is already on record. Its status stands; only its transactions take what the read found.
          record(cur.index, { txs: cur.core.done.map(planTx) });
          return { ok: false, reason: "the plan was stopped on the page while this step was being checked" };
        }
        if (!r.ok) return r;
        if (r.kind === "next") return { ok: true, final: false, reply: r.reply };
        const { index, core } = cur;
        current = undefined;
        if (cur.family === "evm") settling.push(cur.core.settle());
        if (r.kind === "stop") {
          record(index, legStatusOf("stopped", core.done, core.stopReason()));
          return { ok: true, final: true, value: "settled", reply: r.reply };
        }
        record(index, legStatusOf("completed", core.done));
        if (replaced()) {
          endReplaced();
          return { ok: true, final: true, value: "settled", reply: { ...r.reply, legDone: true } };
        }
        if (!pendingLeft()) return { ok: true, final: true, value: "settled", reply: { ...r.reply, planDone: true } };
        if (endsAt - Date.now() < legMinMs) {
          paused = true;
          return { ok: true, final: true, value: "settled", reply: { ...r.reply, legDone: true, paused: true } };
        }
        return { ok: true, final: false, reply: { ...r.reply, legDone: true } };
      },
    });
    // The page carries on from the last run's: same secret, same port, so the operator's open tab keeps working. A
    // secret is only ever served on the port it was minted for: if that port is taken now, the old tab cannot reach
    // this page anyway, and whatever holds the old port must not be handed a secret this page still accepts.
    let handle: Awaited<ReturnType<typeof serve>>;
    let secret = reused?.secret ?? newSecret();
    let sameTab = false;
    if (reused?.port) {
      try {
        handle = await serve(secret, [reused.port]);
        sameTab = true;
      } catch (e) {
        const others = connectPorts().filter((p) => p !== reused.port);
        if (!(e as { inUse?: boolean }).inUse || others.length === 0) throw e;
        secret = newSecret();
        handle = await serve(secret, others);
      }
    } else {
      handle = await serve(secret, connectPorts());
    }
    // The page outlives this run: its secret and port stay on the plan for the next one.
    const pNow = readPlan();
    if (pNow && pNow.code === plan.code) writePlan({ ...pNow, page: { secret, port: handle.port } });
    const opened = sameTab ? (process.stderr.write(`The plan's page is already open: ${handle.url}\n`), false) : (deps.open ?? announce)(handle.url);
    const result = await handle.done;
    if (current?.family === "evm") settling.push(current.core.settle());
    await Promise.all(settling);
    if (current) {
      // The time limit or a cancel ended the page while a leg was in the wallet: whether it went out is not known here.
      // Cleared, so a receipt still being read cannot overwrite this afterwards.
      record(current.index, legStatusOf("not_reported", current.core.done, result.ok ? "the page closed during this leg" : result.reason));
      current = undefined;
    }
    if (replaced()) endReplaced();
    const after = mine;
    const ended = endedReport(after, opened);
    if (ended) return ended;
    if (planExpired(after, now())) {
      return report("expired", after, { opened }, `The plan expired at ${after.expiresAtIso}; legs that had not started did not run. Tell the operator; for what is left, make a new plan and ask again.`);
    }
    const nextLeg = after.legs.find((l) => l.status === "pending");
    return report(
      "in_progress",
      after,
      { opened, ...(paused ? {} : { reason: result.ok ? "paused" : result.reason }) },
      `The plan's page is waiting for you: run \`connect plan --run\` again now, with no other flag, and the operator's open page carries on${nextLeg ? ` from leg ${nextLeg.leg}` : ""}. Do not ask the operator again: their yes covers every leg. Give the shell call a timeout of at least 9 minutes.`,
    );
  };

  register(
    "connect_plan",
    {
      title: "One acknowledgement for several deposits and withdrawals",
      description:
        'For a request that moves money in more than one vault (any mix of deposits and withdrawals, across chains): ONE acknowledgement for the whole plan instead of one per vault. Runs twice, like `connect deposit`. Pass --legs, e.g. "deposit tlCashPlusUSDC2B 25; withdraw tlCashPlusUSDC2C all" (each leg "deposit <vault> <amount>" or "withdraw <vault> <amount|all>"; on an EVM chain "all" withdraws the whole position when the leg runs, on Solana the share balance read now). Without --ack it opens NOTHING: every leg is built and checked as its own run would be, and it returns `needs_acknowledgement` with ONE `acknowledgement` covering every leg, to post to the operator word for word, and an `ack` code. Only after the operator replies yes, run it again with the same --legs and --ack <code>: that records the yes, opens nothing, and returns each leg\'s exact command. Then run `connect plan --run`: one signing page walks every leg in order, EVM and Solana legs alike (a leg can also run on a page of its own, as `connect deposit|withdraw … --plan <code> --leg <n>`, which is each leg\'s `command`). A leg that does not complete ends the plan. --status (alone) reports the plan\'s legs and their transactions. Each EVM and Solana leg needs that family\'s wallet connected; money lands only in the connected account.',
      inputSchema: {
        legs: z.string().optional().describe('the plan, in order: legs separated by ";", each "deposit <vault> <amount>" or "withdraw <vault> <amount|all>" — each vault by its contract address or its ticker, as `earn vaults` lists them; amounts the operator chose'),
        ack: ackArg,
        status: z.boolean().optional().describe("report the current plan and each leg's status and transactions; reads a local file only"),
        run: z
          .boolean()
          .optional()
          .describe("open ONE signing page for every leg of the acknowledged plan (EVM and Solana legs), instead of one page per leg; returns `in_progress` when the shell's time limit is near: run it again and the operator's open page carries on"),
      },
    },
    async ({ legs, ack, status, run }) => {
      if (run) {
        if (legs !== undefined || ack !== undefined || status) throw new Error("--run takes no other flag: it runs the acknowledged plan");
        return runPlanPage();
      }
      if (status) {
        if (legs !== undefined || ack !== undefined) throw new Error("--status takes no other flag");
        const p = readPlan();
        if (!p) return JSON.stringify({ status: "none", next_step: "no plan is pending; `connect plan --legs …` makes one" }, null, 2);
        return JSON.stringify({ status: p.acknowledged ? "acknowledged" : "needs_acknowledgement", code: p.code, expiresAtIso: p.expiresAtIso, legs: p.legs }, null, 2);
      }
      if (legs === undefined) throw new Error('give --legs (e.g. "deposit tlCashPlusUSDC2B 25; withdraw tlCashPlusUSDC2C all"), or --status');
      const described = await describeLegs(legs);
      const digests = described.map((l) => l.d.digest);
      if (ack === undefined) {
        const plan = issuePlan(
          described.map((l, i) => ({ leg: i + 1, action: l.action, vault: l.symbol, chain: l.chain, amount: l.d.summary.amount, digest: l.d.digest, command: "", args: legArgs(l.args) })),
          now(),
        );
        plan.legs = plan.legs.map((x, i) => ({ ...x, command: legCommand(described[i]!, plan.code, i + 1) }));
        writePlan(plan);
        return JSON.stringify(
          {
            status: "needs_acknowledgement",
            opened: false,
            legs: plan.legs.map((x, i) => ({ leg: x.leg, action: x.action, vault: x.vault, chain: x.chain, amount: x.amount, receiver: described[i]!.args.receiver })),
            acknowledgement: planAcknowledgementText(
              described.map((l) => l.d.summary),
              planTotals(described),
            ),
            ack: plan.code,
            expiresAtIso: plan.expiresAtIso,
            next_step: `Post \`acknowledgement\` to the operator word for word, as it is, and wait for their reply. Only an explicit yes they give after reading it is an acknowledgement: not a "go" from before they saw it, and not your own reading of the conversation. On yes, run this same command again, with the same --legs, and --ack ${plan.code} added: that records the yes, opens nothing, and returns each leg's command. On anything else, stop. The plan is good until ${plan.expiresAtIso}; a leg not started by then does not run.`,
          },
          null,
          2,
        );
      }
      const plan = readPlan();
      checkPlanAck(ack, plan, digests, now());
      plan!.acknowledged = true;
      writePlan(plan!);
      return JSON.stringify(
        {
          status: "acknowledged",
          opened: false,
          code: plan!.code,
          expiresAtIso: plan!.expiresAtIso,
          legs: plan!.legs.map((x) => ({ leg: x.leg, action: x.action, vault: x.vault, chain: x.chain, amount: x.amount, command: x.command })),
          next_step:
            "The operator's yes covers every leg: do not ask again between legs. Run `connect plan --run`: it opens ONE signing page that walks every leg in order, and waits up to 9 minutes, so give the shell call a timeout of at least 9 minutes. If it returns `in_progress`, run it again at once: the operator's open page carries on. When it returns any other status, report each leg's result and transactions to the operator.",
        },
        null,
        2,
      );
    },
  );
}
