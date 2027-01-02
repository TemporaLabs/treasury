/**
 * A one-shot localhost server: it exists for one sign-in or one confirmation, answers only requests
 * that carry its random secret, its own Host and (for POSTs) its own Origin, and closes itself once
 * the flow settles or times out.
 *
 * The page talks back by POSTing to `/challenge` (sign-in only) and `/result`. A `/result` handler
 * may answer "not yet" (`final: false`) to keep the flow open — the confirm flow uses that to take
 * one transaction at a time — and anything it refuses with `fatal` ends the flow at once.
 */
import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { getAddress, isAddress } from "viem";
import { claimPageLock, clearAsked, readAsked, writeAsked } from "./session.js";
import { assertPagesAllowed } from "../propose-only.js";

const MAX_BODY_BYTES = 16 * 1024;
/** How long past the page's own time limit the lock stays valid, covering the cancel grace and the close. */
const LOCK_MARGIN_MS = 60_000;
/** How long a cancel waits for a result already being checked, so it can carry that verdict. */
const CANCEL_GRACE_MS = 30_000;

export type Accepted<T> =
  | { ok: true; final: true; value: T; reply?: Record<string, unknown> }
  | { ok: true; final: false; reply?: Record<string, unknown> }
  | { ok: false; reason: string; fatal?: boolean };
export type Settled<T> = { ok: true; value: T } | { ok: false; reason: string };

export interface Flow<T> {
  mode: "connect" | "confirm" | "plan" | "invest";
  /**
   * The page's secret, when it must outlive this server: `connect plan --run` serves one plan's page across
   * several runs, so the operator's open tab keeps working. A fresh random one otherwise.
   */
  secret?: string;
  ttlMs: number;
  /** The page served at `/<mode>`, as a function of the flow's secret. */
  html: (secret: string) => string;
  csp: string;
  /** Static assets served at their path. */
  assets: Record<string, { type: string; body: string | Buffer }>;
  info: () => Record<string, unknown>;
  challenge?: (address: string, origin: string, nonce: string) => string;
  /**
   * Reads the address a sign-in challenge is for, or `undefined` for one that is not an address. An EVM
   * address (checksummed) unless the flow says otherwise; the Solana sign-in takes a base58 one.
   */
  challengeAddress?: (a: unknown) => string | undefined;
  accept: (body: Record<string, unknown>, ctx: { nonce: string; origin: string; message?: string; challengedAddress?: string }) => Promise<Accepted<T>>;
  /** Called with the page's body when it reports a rejection, before the flow ends: a hash it carries is put on record here. */
  onReject?: (body: Record<string, unknown>) => void;
  /** Why the flow ended when the time limit ran out; the default says nothing happened. */
  timeoutReason?: () => string;
  /**
   * The step the page may ask the wallet to send now, when there is one. A page says so (`ask`) just before it asks the
   * wallet, and the wallet is asked for a step once: a reloaded page or a second tab is refused, because the first
   * prompt may still be open, or already approved. Only a decline in the tab that asked frees the step. The ask is kept
   * on disk before the wallet is asked, for `account` on `where`, so a command started again knows of it too. It is over
   * only once `recorded` says that a well-formed hash for that step is on record.
   */
  sends?: { step: () => number | undefined; recorded: (step: number) => boolean; account: string; where: string };
  /** Answers `/info` for the short time between the flow's end and the page's close, so the page can show the outcome. */
  endsWithInfo?: true;
  /** Overrides the cancel grace period (tests). */
  cancelGraceMs?: number;
  /** Tried in order; the page takes the first one free. Each must be an origin the Privy app allows. */
  ports: readonly number[];
}

export interface Handle<T> {
  url: string;
  /** The port the page was served on. */
  port: number;
  done: Promise<Settled<T>>;
  close: () => void;
  /** Ends the flow from this side with an outcome, for a flow whose last step is decided here rather than by the page. */
  settle: (r: Settled<T>) => void;
}

/** Said wherever a flow ends with the wallet asked for a transaction, and neither a decline nor a usable hash from it. */
export const MAY_HAVE_BEEN_SENT = "the wallet was asked for this transaction and gave no answer this command can use, so it may have been sent: check the wallet's activity first, and do not start another deposit, withdrawal or plan until you have";

/** Why a run ends once the owner says the earlier transaction went out and is dealt with. */
export const EARLIER_DEALT_WITH =
  "the owner says that the earlier transaction was sent, and has dealt with it; this run asked the wallet for no transaction. Read what the account holds now, and run the command again only if the owner still wants this one";

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** A page secret: what every request back to the process must carry. */
export const newSecret = () => randomBytes(24).toString("hex");

export async function serveOnce<T>(flow: Flow<T>): Promise<Handle<T>> {
  // Every page starts here, a sign-in a read needs partway through included.
  assertPagesAllowed();
  const secret = flow.secret ?? newSecret();
  // Privy matches allowed origins by exact string, and `localhost` is the host it documents. Set to
  // the port being tried; a request can only arrive on the port that was bound.
  let origin = "";
  let settled = false;
  let busy = false;
  /** A cancel or timeout that arrived while a result was being checked; applied once the check ends. */
  let deferred: Settled<T> | undefined;
  const expiresAt = Date.now() + flow.ttlMs;
  let resolveDone!: (r: Settled<T>) => void;
  const done = new Promise<Settled<T>>((r) => (resolveDone = r));
  let issued: { address: string; message: string } | undefined;
  /** The step the wallet was last asked for, and the tab that asked. It stands while that step is still the one to send. */
  let asked: { step: number; tab: string } | undefined;
  const outstanding = () => (asked !== undefined && flow.sends?.step() === asked.step ? asked : undefined);
  /** An ask from an earlier run that the wallet never answered: nothing is asked for until the owner has dealt with it. */
  let earlier = flow.sends ? readAsked(flow.sends.account) : undefined;
  /** Drops the kept ask once its hash is on record. A record that cannot be dropped stays: the next page then asks the owner. */
  const dropAnswered = () => {
    if (!asked || !flow.sends?.recorded(asked.step)) return;
    asked = undefined;
    try {
      clearAsked(flow.sends.account);
    } catch {
      // The hash is on record all the same, and the flow goes on.
    }
  };

  const json = (res: http.ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(JSON.stringify(body));
  };

  const readBody = (req: http.IncomingMessage) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error("body too large"));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        try {
          const v = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
          if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
          resolve(v as Record<string, unknown>);
        } catch {
          reject(new Error("body is not a JSON object"));
        }
      });
      req.on("error", reject);
    });

  const onRequest = (req: http.IncomingMessage, res: http.ServerResponse) => {
    void (async () => {
      try {
        if (String(req.headers.host ?? "") !== new URL(origin).host) return json(res, 403, { ok: false, reason: "bad host" });
        const url = new URL(req.url ?? "/", origin);

        if (req.method === "GET") {
          if (!same(url.searchParams.get("s") ?? "", secret)) return json(res, 404, { ok: false, reason: "not found" });
          if (url.pathname === "/info") {
            // A plan's page reads once more how each leg ended, in the moment before this closes.
            if (settled && !flow.endsWithInfo) return json(res, 410, { ok: false, reason: "already finished" });
            return json(res, 200, { ...flow.info(), ...(outstanding() ? { asked: true } : {}), ...(earlier ? { earlier } : {}), msLeft: Math.max(0, expiresAt - Date.now()) });
          }
          if (url.pathname === `/${flow.mode}`) {
            res.writeHead(200, {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
              "referrer-policy": "no-referrer",
              "content-security-policy": flow.csp,
              "x-content-type-options": "nosniff",
            });
            return res.end(flow.html(secret));
          }
          const asset = flow.assets[url.pathname];
          if (asset) {
            res.writeHead(200, { "content-type": asset.type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
            return res.end(asset.body);
          }
          return json(res, 404, { ok: false, reason: "not found" });
        }

        if (req.method === "POST" && (url.pathname === "/challenge" || url.pathname === "/result")) {
          if (req.headers.origin !== origin) return json(res, 403, { ok: false, reason: "bad origin" });
          if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return json(res, 415, { ok: false, reason: "expected JSON" });
          if (settled) return json(res, 409, { ok: false, reason: "already finished" });
          const body = await readBody(req);
          if (typeof body["s"] !== "string" || !same(body["s"], secret)) return json(res, 404, { ok: false, reason: "not found" });

          if (url.pathname === "/challenge") {
            if (!flow.challenge) return json(res, 404, { ok: false, reason: "not found" });
            const a = body["address"];
            const address = flow.challengeAddress ? flow.challengeAddress(a) : typeof a === "string" && isAddress(a) ? getAddress(a) : undefined;
            if (address === undefined) return json(res, 400, { ok: false, reason: "not an address" });
            const message = flow.challenge(address, origin, secret);
            issued = { address, message };
            return json(res, 200, { ok: true, message });
          }

          if (body["rejected"] === true) {
            const said = typeof body["reason"] === "string" ? body["reason"].slice(0, 300) : "declined in the browser";
            // A decline gives the ask back first. An ask still open here has no answer, whichever tab ends the flow.
            const open = outstanding();
            const unanswered = `${said}; ${MAY_HAVE_BEEN_SENT}`;
            body["reason"] = open && body["hash"] === undefined ? unanswered : said;
            flow.onReject?.(body);
            // A hash the flow did not take (malformed, or another step's) is no answer either.
            const reason = open && !flow.sends!.recorded(open.step) ? unanswered : said;
            dropAnswered();
            finishWhenIdle({ ok: false, reason });
            return json(res, 200, { ok: true });
          }
          if (body["notSent"] !== undefined) {
            // The owner looked in the wallet and says the earlier one was not sent: only the one this page showed them.
            if (!flow.sends || !earlier || body["notSent"] !== earlier.at) return json(res, 409, { ok: false, reason: "there is no such earlier transaction" });
            clearAsked(flow.sends.account);
            earlier = undefined;
            return json(res, 200, { ok: true });
          }
          if (body["dealtWith"] !== undefined) {
            // It was sent, and the owner has dealt with it. This run was prepared before that was known, so it ends here.
            if (!flow.sends || !earlier || body["dealtWith"] !== earlier.at) return json(res, 409, { ok: false, reason: "there is no such earlier transaction" });
            clearAsked(flow.sends.account);
            earlier = undefined;
            finishWhenIdle({ ok: false, reason: EARLIER_DEALT_WITH });
            return json(res, 200, { ok: true });
          }
          if (body["ask"] !== undefined || body["unask"] !== undefined) {
            const tab = body["tab"];
            if (typeof tab !== "string" || tab === "" || tab.length > 64) return json(res, 400, { ok: false, reason: "no tab named" });
            const open = outstanding();
            if (body["unask"] !== undefined) {
              if (open?.tab === tab && open.step === body["unask"]) {
                asked = undefined;
                clearAsked(flow.sends!.account);
              }
              return json(res, 200, { ok: true });
            }
            if (open || busy || deferred) return json(res, 409, { ok: false, asked: true, reason: "the wallet was already asked for this step" });
            // Read again now, not only when this page opened: another command may have asked the same wallet since.
            if (flow.sends) {
              try {
                earlier = readAsked(flow.sends.account);
              } catch (e) {
                return json(res, 500, { ok: false, reason: `your wallet was not asked: ${e instanceof Error ? e.message : String(e)}` });
              }
            }
            if (earlier) return json(res, 409, { ok: false, reason: "an earlier transaction your wallet was asked for has no answer yet; reload this page to deal with it first" });
            const step = flow.sends?.step();
            if (flow.sends === undefined || step === undefined || step !== body["ask"]) return json(res, 409, { ok: false, reason: "that step is not the one to send" });
            // On disk first: when it cannot be kept, this throws, and the page never asks the wallet.
            try {
              writeAsked(flow.sends.account, { at: new Date().toISOString(), where: flow.sends.where });
            } catch (e) {
              return json(res, 500, { ok: false, reason: `the note that your wallet is being asked could not be saved, so your wallet was not asked (${e instanceof Error ? e.message : String(e)})` });
            }
            asked = { step, tab };
            return json(res, 200, { ok: true });
          }
          // One result at a time: a double click must never hand the same call over twice.
          if (busy) return json(res, 409, { ok: false, reason: "already in progress" });
          busy = true;
          try {
            const r = await flow.accept(body, { nonce: secret, origin, ...(issued ? { message: issued.message, challengedAddress: issued.address } : {}) });
            if (!r.ok) {
              if (r.fatal) finish({ ok: false, reason: r.reason });
              return json(res, 400, { ok: false, reason: r.reason });
            }
            if (r.final) finish({ ok: true, value: r.value });
            return json(res, 200, { ok: true, ...r.reply });
          } finally {
            busy = false;
            dropAnswered();
            if (deferred) finish(deferred);
          }
        }
        return json(res, 405, { ok: false, reason: "method not allowed" });
      } catch (e) {
        return json(res, 400, { ok: false, reason: e instanceof Error ? e.message : "bad request" });
      }
    })();
  };
  // `localhost` can resolve to either loopback address, so both are held: a browser that tries
  // `::1` first must reach this server, never another process waiting on that address.
  let servers: http.Server[] = [];
  const closeAll = () => {
    for (const s of servers) {
      s.close();
      s.closeAllConnections();
    }
  };

  const finish = (r: Settled<T>) => {
    if (settled) return;
    settled = true;
    // Whatever ends the flow, a cancel in another tab or the time limit during a check included.
    dropAnswered();
    lock.release();
    resolveDone(r);
    // A short grace period lets the page receive its last answer before the socket closes.
    setTimeout(closeAll, 1500).unref();
  };
  /**
   * A cancel that arrives while a result is being checked waits for that check, so the command can
   * report its verdict — but never longer than the grace period. The time limit does not wait: the
   * transaction is already on record (`unverified`), and the command must return inside it.
   */
  const finishWhenIdle = (r: Settled<T>) => {
    if (!busy) return finish(r);
    if (deferred) return;
    deferred = r;
    setTimeout(() => finish(r), flow.cancelGraceMs ?? CANCEL_GRACE_MS).unref();
  };

  const listen = (server: http.Server, port: number, host: string, optional: boolean) =>
    new Promise<void>((resolve, reject) => {
      server.once("error", (e: NodeJS.ErrnoException) => {
        if (e.code === "EADDRINUSE") {
          return reject(Object.assign(new Error(`port ${port} is in use on ${host} by another program; close it, then retry`), { inUse: true }));
        }
        // A machine with IPv6 switched off has no `::1` for anyone to wait on.
        if (optional && (e.code === "EADDRNOTAVAIL" || e.code === "EAFNOSUPPORT")) return resolve();
        reject(e);
      });
      server.listen({ port, host, ipv6Only: host === "::1" }, () => resolve());
    });
  // Taken before any port is tried: a page this machine already has open is reported as that, and
  // never answered by opening a second one on the next port.
  const lock = await claimPageLock(flow.ttlMs + LOCK_MARGIN_MS);
  try {
    let busy: Error | undefined;
    let bound = false;
    for (const port of flow.ports) {
      origin = `http://localhost:${port}`;
      servers = [http.createServer(onRequest), http.createServer(onRequest)];
      try {
        await listen(servers[0]!, port, "127.0.0.1", false);
        await listen(servers[1]!, port, "::1", true);
        lock.setPort(port);
        bound = true;
        break;
      } catch (e) {
        closeAll();
        if (!(e as { inUse?: boolean }).inUse) throw e;
        busy = e as Error;
      }
    }
    if (!bound) {
      if (flow.ports.length === 1 && busy) throw busy;
      throw new Error(`ports ${flow.ports.join(", ")} are all in use by other programs; close one of them, then retry`);
    }
  } catch (e) {
    lock.release();
    throw e;
  }
  const timer = setTimeout(
    // A cancel still waiting on a check is the operator's reason; it wins over the clock.
    () => finish(deferred ?? { ok: false, reason: outstanding() ? `the ${Math.round(flow.ttlMs / 60_000)}-minute limit ran out; ${MAY_HAVE_BEEN_SENT}` : (flow.timeoutReason?.() ?? `nothing happened in the browser within ${Math.round(flow.ttlMs / 60_000)} minutes`) }),
    flow.ttlMs,
  );
  timer.unref();
  void done.then(() => clearTimeout(timer));
  return { url: `${origin}/${flow.mode}?s=${secret}`, port: Number(new URL(origin).port), done, close: () => finish({ ok: false, reason: "cancelled" }), settle: (r) => finish(r) };
}
