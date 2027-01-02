/**
 * How an `invest` command carries a request through: the owner's own wallet, on the signing page (`page.ts`), signs or
 * sends each step the API returns, after the command has checked it, and the command hands the result back to the API.
 *
 * The page opens only when the wallet is first needed: a command whose owner token is still good, and which has nothing
 * to sign, never opens one.
 *
 * A transfer the wallet sent is never sent again by this code. When its hash could not be recorded with the API, the
 * command stops and says so, with the hash: whether it landed is a question for the chain and `invest request`, never
 * for a second transfer.
 */
import type { Client, Request, Result } from "@temporalabs/client";
import { getAddress, type Address, type Hex } from "viem";
import { INVEST } from "../config/invest.js";
import { openBrowser } from "../connect/open.js";
import { asOwner, codeOf, failure, notRecorded, type MessageSigner } from "./api.js";
import { checkChallenge } from "./challenge.js";
import { openInvestPage, type Answer, type InvestPage, type StepView, type WalletAsk } from "./page.js";
import { apiHost } from "./api.js";

/** The states that end a request. */
export const FINAL_STATES: readonly string[] = ["completed", "partial", "failed", "cancelled"];

/** The owner's wallet, through the signing page, opened on first use. */
export interface OwnerWallet {
  /** Signs the API's sign-in message, already checked by `asOwner`. */
  signIn: MessageSigner;
  ask(view: StepView, ask: WalletAsk): Promise<Answer>;
  /** Shows the ending on the page, when one was opened, and waits for it to close. */
  finish(outcome: { ok: true; text: string } | { ok: false; reason: string }): Promise<void>;
  /** The page's address, once opened. */
  url(): string | undefined;
  /** From here on, every step the page shows carries these lines above the wallet button (a deposit's fee and terms). */
  showTerms(terms: readonly string[]): void;
}

export interface WalletDeps {
  open?: (url: string) => boolean;
  ttlMs?: number;
  openPage?: typeof openInvestPage;
  now?: () => number;
}

/** Opens the page, or says where it is when no browser could be opened from here. */
function announce(url: string): boolean {
  const opened = openBrowser(url);
  process.stderr.write(`${opened ? "Opened" : "Open this page in a browser on this machine"}: ${url}\n`);
  return opened;
}

export function ownerWallet(ownerInput: string, title: string, deps: WalletDeps = {}): OwnerWallet {
  const owner = getAddress(ownerInput);
  const now = deps.now ?? Date.now;
  let page: Promise<InvestPage> | undefined;
  const opened = () => (page ??= (deps.openPage ?? openInvestPage)(owner, title, { open: deps.open ?? announce, ttlMs: deps.ttlMs ?? INVEST.pageTtlMs }));
  let shown: string | undefined;
  let terms: readonly string[] | undefined;

  const ask = async (view: StepView, a: WalletAsk): Promise<Answer> => {
    const p = await opened();
    shown = p.url;
    return p.ask(terms ? { ...view, terms } : view, a);
  };

  return {
    ask,
    url: () => shown,
    showTerms: (t) => void (terms = t),
    signIn: async (signer: Address, message: string) => {
      // `asOwner` has checked the message line by line; the facts shown are read from it again, never from the API.
      const c = checkChallenge(message, { host: apiHost(), owner: signer, now: now() });
      const a = await ask(
        {
          title: "Sign in to the Tempora API",
          description: "This signature proves you hold this wallet, so the API answers for your account. It costs no gas and moves nothing.",
          facts: [
            { label: "API", value: apiHost() },
            { label: "Wallet", value: getAddress(signer) },
            { label: "Valid until", value: c.expiresAt.toISOString() },
          ],
        },
        { kind: "sign_text", message },
      );
      if (a.kind !== "answered") throw new Error("the sign-in was not signed");
      return a.value;
    },
    finish: async (o) => {
      if (!page) return;
      const p = await page;
      p.finish(o);
      await p.done;
    },
  };
}

/** A step the command is ready to put to the wallet, as the command itself describes it. */
export interface Prepared {
  view: StepView;
  ask: WalletAsk;
}

export interface DriveDeps {
  client: Client;
  wallet: OwnerWallet;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  watchMs: number;
  pollMs: number;
}

export interface Driven {
  request: Request;
  /** True when the request reached a final state while the command watched it. */
  settled: boolean;
  /** Each step the wallet acted on: its id, and the signature or transaction hash. */
  acted: { stepId: string; kind: WalletAsk["kind"]; value: string }[];
  /** What to do before starting another withdrawal, when this one did not complete after a signature was handed over. */
  warning?: string;
}

type Step = Request["steps"][number];
const payloadOf = (s: Step): { generation?: unknown } | undefined => (s as { payload?: { generation?: unknown } }).payload;

/** The API's decision on what comes next for a request, when its answer carries one (`next`). */
type Next = { kind?: unknown; stepId?: unknown; stepIds?: unknown; generation?: unknown };

/**
 * The steps that may reach the wallet now. The API decides: only a step its `next` action names (a `send` or
 * `sign_again` step, or the `sign` group), ready, at the generation it names. Any other decision offers nothing: `wait`
 * means read the request again, and `expired`, `hand_back` and a kind this client does not know stop the command. An
 * answer without `next` offers nothing either: a step can still read `ready` once its request ran out, or once the
 * wallet may have sent it, so a step is never offered on its state alone.
 */
function offered(r: Request, ready: Step[], sent: boolean): Step[] {
  const rid = r.requestId;
  const ranOut = `request ${rid} ran out before it was finished; nothing more is sent for it${sent ? "" : ". Run the command again"}`;
  const next = (r as { next?: Next }).next;
  if (next !== undefined) {
    const named = (ids: unknown[]) => ready.filter((s) => ids.includes(s.stepId) && (next.generation === undefined || payloadOf(s)?.generation === next.generation));
    switch (next.kind) {
      case "send":
      case "sign_again":
        return named([next.stepId]);
      case "sign":
        return named(Array.isArray(next.stepIds) ? next.stepIds : []);
      case "wait":
      case "done":
      case "failed":
      case "cancelled":
        return [];
      case "expired":
        throw new Error(`${ranOut}.`);
      case "hand_back":
        throw new Error(`request ${rid}: the API asks for the hash of a transfer that may already have been sent. Do not send it again: read the request with \`treasury invest request\`.`);
      default:
        throw new Error(`the API answered with a next action this client does not know (${String(next.kind)}); nothing is sent. Read request ${rid} with \`treasury invest request\`.`);
    }
  }
  // `ready` alone never reaches the wallet: a step the wallet may already have sent can read `ready` too.
  if (ready.length > 0) throw new Error(`the API did not say what comes next for request ${rid}; nothing is sent. Read it with \`treasury invest request\`.`);
  return [];
}

/** What the wallet did for a deposit, kept while it runs so that a stop can say it. */
export interface Did {
  enrolled: boolean;
  /** Set before the wallet is asked: a send that ended without a hash may still have gone out. */
  transferAsked: boolean;
}

/**
 * Carries a request through. Before every step is put to the wallet, the whole request is checked again (`check`): a
 * request the API changed between two steps is held to the same intent. A step is prepared (`prepare`) only from the
 * checked request. A refused check stops the command, and nothing more is signed or sent.
 */
export async function drive(
  first: Request,
  owner: Address,
  o: {
    /** `signed` is the typed data the wallet has already signed for this request, each as it was signed. */
    check: (r: Request, signed: readonly Record<string, unknown>[]) => { ok: true } | { ok: false; step: number | null; reason: string };
    prepare: (r: Request, s: Step) => Prepared | Promise<Prepared>;
    did?: Did;
  },
  deps: DriveDeps,
): Promise<Driven> {
  const acted: Driven["acted"] = [];
  const handed: Record<string, unknown>[] = [];
  try {
    const out = await carry(first, owner, o, deps, acted, handed);
    return handed.length > 0 && out.request.state !== "completed" ? { ...out, warning: beforeAnother(handed, deps.now()) } : out;
  } catch (e) {
    if (handed.length > 0) throw new Error(`${(e instanceof Error ? e.message : String(e)).replace(/\.$/, "")}. ${beforeAnother(handed, deps.now())}`);
    // Once a transfer was sent, whatever stopped the command names it: running the command again would send a second.
    const sent = acted.find((a) => a.kind === "send");
    const why = e instanceof Error ? e.message : String(e);
    if (!sent || why.includes(sent.value)) throw e;
    throw new Error(
      `The transfer was sent from your wallet (transaction ${sent.value}). Do not send it again, and do not start the deposit again: ` +
        `read request ${first.requestId} with \`treasury invest request\`. The command stopped because ${why}`,
    );
  }
}

/**
 * For a withdrawal that did not complete after a signed authorization was handed to the API, however it ended: the
 * signature may still be used until it expires, so a new withdrawal waits for that, and starts from what is left.
 */
function beforeAnother(handed: readonly Record<string, unknown>[], now: number): string {
  const until = 1000 * Math.max(...handed.map((t) => Number((t["message"] as { expiresAt?: unknown }).expiresAt)));
  const look = "read `treasury invest balance` to see what has moved";
  return now < until
    ? `What you signed may still be used until ${new Date(until).toISOString()}: do not start another withdrawal before then. After that, ${look}, and run the command again for what is left.`
    : `Before you start another withdrawal, ${look}.`;
}

/** `handed` receives each typed data whose signature is handed to the API, just before it is. */
async function carry(first: Request, owner: Address, o: Parameters<typeof drive>[2], deps: DriveDeps, acted: Driven["acted"], handed: Record<string, unknown>[]): Promise<Driven> {
  const call = <T>(fn: (c: Client, token: string) => Promise<Result<T>>) => asOwner(owner, deps.wallet.signIn, fn, { client: deps.client, now: deps.now });
  const answered = new Set<string>();
  const signed: Record<string, unknown>[] = [];
  let request = first;
  let watchUntil = deps.now() + deps.watchMs;

  for (;;) {
    const c = o.check(request, signed);
    if (!c.ok) {
      throw new Error(`refused${c.step !== null ? ` (step ${c.step + 1} of ${request.steps.length})` : ""}: ${c.reason}. Nothing more was signed or sent; request ${request.requestId}`);
    }
    if (FINAL_STATES.includes(request.state)) return { request, settled: true, acted };

    const keyOf = (s: Step) => `${s.stepId}#${String(payloadOf(s)?.generation)}`;
    const ready = offered(request, request.steps.filter((s) => s.state === "ready" && payloadOf(s) !== undefined && !answered.has(keyOf(s))), acted.some((a) => a.kind === "send"));
    const next = ready[0];
    if (next) {
      // A signature asked for again (a new generation) is harmless to give again. A transfer is not: once one was sent,
      // whatever the API now says about its step, no command sends a second, so a step re-issued after the send is refused.
      const sent = acted.find((a) => a.kind === "send");
      if (sent && next.kind === "send_transaction") {
        throw new Error(
          `refused: the API asks for transfer ${next.stepId} again after a transfer was sent (transaction ${sent.value}); not sent twice. ` +
            `Read request ${request.requestId} with \`treasury invest request\``,
        );
      }
      // Withdrawal authorizations that are ready together are all signed first, then handed back one after another, as
      // the portfolio provider's own flow does: handing each back while the owner reads the next would leave the account
      // half withdrawn for as long as the owner takes, long enough for it to be rebalanced in between.
      const group = next.kind === "sign_typed_data" ? ready.filter((s) => s.kind === "sign_typed_data") : [next];
      if (acted.length + group.length > INVEST.maxSteps) throw new Error(`refused: request ${request.requestId} asks for more than ${INVEST.maxSteps} steps`);
      const given: { step: Step; ask: WalletAsk; value: string }[] = [];
      for (const step of group) {
        const { view, ask } = await o.prepare(request, step);
        if (o.did && ask.kind === "send") o.did.transferAsked = true;
        const answer = await deps.wallet.ask(view, ask).catch((e: unknown) => {
          const why = e instanceof Error ? e.message : String(e);
          // A send that ended without a hash may still have gone out: the request is named, so it can be read before anything is retried.
          throw new Error(ask.kind === "send" ? `${why}; request ${request.requestId}: check the wallet's activity on BNB Chain and read it with \`treasury invest request\` before trying again, or starting any other deposit, withdrawal or plan` : why);
        });
        if (o.did && ask.kind === "sign_bytes") o.did.enrolled = true;
        answered.add(keyOf(step));
        const value = answer.kind === "answered" ? answer.value : answer.hash;
        acted.push({ stepId: step.stepId, kind: ask.kind, value });
        if (ask.kind === "sign_typed") signed.push(ask.typedData);
        given.push({ step, ask, value });
      }
      for (const { step, ask, value } of given) {
        const kind = ask.kind;
        if (ask.kind === "sign_typed") handed.push(ask.typedData);
        const body =
          kind === "send"
            ? // The wallet's own view of the transaction is not read here: the API reads the chain itself, at this hash.
              ({ kind: "transaction", txHash: value as Hex, wallet: null } as const)
            : ({ kind: "signature", signature: value } as const);
        const r = await call((cl, token) => cl.requests.steps.submit({ path: { requestId: request.requestId, stepId: step.stepId }, body }, { ownerToken: token }));
        if (!r.ok) {
          if (kind === "send") {
            throw new Error(
              `the transfer was sent from your wallet (transaction ${value}), but the API ${notRecorded(r)} it (${codeOf(r)}). ` +
                `Do not send it again. Check the transaction on BNB Chain, and read request ${request.requestId} with \`treasury invest request\`.`,
            );
          }
          const what = `The API did not take step ${step.stepId} of request ${request.requestId}`;
          if (acted.some((a) => a.kind === "send")) throw new Error(`${what} (${codeOf(r)})`);
          const again = r.error.code === "request_expired" && handed.length === 0 ? " The request expired before the API took the signature: run the command again." : "";
          throw new Error(`${failure(what, r).message}${again}`);
        }
        request = r.body;
      }
      watchUntil = deps.now() + deps.watchMs;
      continue;
    }

    // Nothing for the wallet: the request is settling (a transfer landing, a withdrawal running). Read it again.
    if (deps.now() >= watchUntil) return { request, settled: false, acted };
    await deps.sleep(deps.pollMs);
    const r = await call((cl, token) => cl.requests.get({ path: { requestId: request.requestId } }, { ownerToken: token }));
    if (!r.ok) throw acted.some((a) => a.kind === "send") ? new Error(`request ${request.requestId} could not be read (${codeOf(r)})`) : failure(`Request ${request.requestId} could not be read`, r);
    request = r.body;
  }
}

/** The request as the operator reads it: its state, and each step's kind and state. Never a payload. */
export function summary(r: Request) {
  return {
    requestId: r.requestId,
    action: r.action,
    state: r.state,
    ...(r.smartAccount !== undefined && { smartAccount: r.smartAccount }),
    ...(r.warning ? { warning: r.warning } : {}),
    // What a withdrawal leaves in the account (holdings too small to sell), as the API reports it.
    ...(r.leftBehind && r.leftBehind.length > 0 ? { leftBehind: r.leftBehind } : {}),
    steps: r.steps.map((s) => {
      const v = (s as { verification?: unknown }).verification;
      return { stepId: s.stepId, kind: s.kind, state: s.state, ...(v !== undefined && { verification: v }) };
    }),
    expiresAt: r.expiresAt,
  };
}
