/**
 * `invest deposit`, `invest withdraw`, `invest balance` and `invest request`, against a stand-in API and a stand-in
 * wallet: no network, no browser. Each test keeps its own temporary connect directory, with a connected wallet and a
 * kept owner token, so no sign-in is asked for unless a test asks for one.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeFunctionData, erc20Abi, getAddress, hashTypedData, type Address, type TypedDataDefinition } from "viem";
import type { Client, Request } from "@temporalabs/client";
import { buildInvestCommands } from "../src/invest/commands.js";
import { ownerWallet, type OwnerWallet } from "../src/invest/flow.js";
import type { OnChain } from "../src/invest/account.js";
import { withDomainType, withIdleUsdt } from "../src/invest/withdraw.js";
import { tokenKeyFor } from "../src/invest/api.js";
import { writeOwnerToken } from "../src/connect/owner-tokens.js";
import { writeSession } from "../src/connect/session.js";
import { BNB_USDT, BNB_USDT_ASSET_ID } from "../src/invest/chain.js";
import { INVEST } from "../src/config/invest.js";
import type { Answer, StepView, WalletAsk } from "../src/invest/page.js";
import { asDotted } from "./fixtures/dotted.js";
import { withNext } from "./fixtures/next.js";

const OWNER = getAddress("0x52908400098527886e0f7030069857d2e4169ee7");
/** OWNER's account number 5, as the account factory's own `getAddress` gives it. */
const ACCOUNT = getAddress("0x2b503b1873babD94c5807e8332b44Ede9E5b18DC");
const STRANGER = getAddress("0x9999999999999999999999999999999999999999");
const STOCK = "eip155:56/erc20:0x3333333333333333333333333333333333333333";
const NOW = Date.parse("2026-11-14T00:00:00.000Z");
const STEP_EXPIRES = new Date(NOW + 600_000).toISOString();
const HOST = "api.staging.example";
const PRODUCT = "smart-growth-20";
const RAW_100 = 100n * 10n ** 18n;
const ENROL_BYTES = `0x${"ab".repeat(32)}`;
const HASH = `0x${"7".repeat(64)}`;

const transferData = (to: Address, raw: bigint) => encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, raw] });

const product = { id: PRODUCT, kind: "portfolio", name: "Smart Growth 20", status: "live", terms: { swapFeePct: 0.3, platformFeeConfirmed: false }, chains: ["eip155:56"], tokens: ["USDT"], minimum: { firstDepositUsd: "100", topUpUsd: "50" } };

function request(o: Partial<Request> & { steps: Request["steps"] }): Request {
  return { requestId: "req_1", action: "deposit", state: "requires_action", chose: { product: PRODUCT }, expiresAt: new Date(NOW + 3_600_000).toISOString(), ...o } as Request;
}
const enrol = (state = "ready") => ({ stepId: "s1", chainId: "eip155:56", state, checks: [], kind: "sign_message", purpose: "enrol", payload: { generation: 1, expiresAt: STEP_EXPIRES, bytes: ENROL_BYTES } });
const transfer = (o: { state?: string; to?: string; data?: string; value?: string; payload?: boolean } = {}) => ({
  stepId: "s2",
  chainId: "eip155:56",
  state: o.state ?? "ready",
  checks: [],
  kind: "send_transaction",
  purpose: "deposit",
  ...(o.payload !== false && { payload: { generation: 1, expiresAt: STEP_EXPIRES, to: o.to ?? BNB_USDT.address, data: o.data ?? transferData(ACCOUNT, RAW_100), value: o.value ?? "0" } }),
});

type Log = string[];

/** A stand-in API: answers each operation from the test's own table, and logs every call. */
function api(log: Log, handlers: Partial<Record<string, (input: any) => unknown>>): Client {
  const ok = (body: unknown) => ({ ok: true, status: 200, body });
  return asDotted<Client>(new Proxy({}, {
    get: (_t, name: string) => async (input: any) => {
      log.push(`api:${name}${input?.path?.stepId ? `:${input.path.stepId}` : ""}`);
      if (name === "products" && !handlers[name]) return ok({ products: [product, { ...product, id: "a-vault", kind: "vault" }] });
      const h = handlers[name];
      if (!h) throw new Error(`unexpected call ${name}`);
      const v = h(input) as any;
      return v && v.ok === false ? v : ok(withNext(v, NOW));
    },
  }));
}

/** A stand-in wallet: logs what it is asked, answers from the test's own function. */
function wallet(log: Log, answer: (a: WalletAsk) => Answer | Promise<Answer>, seen: { view: StepView; ask: WalletAsk }[] = []): OwnerWallet {
  return {
    signIn: async () => {
      log.push("wallet:sign-in");
      return "0xsig";
    },
    ask: async (view, a) => {
      log.push(`wallet:${a.kind}`);
      seen.push({ view, ask: a });
      return answer(a);
    },
    finish: async () => undefined,
    url: () => undefined,
    showTerms: (t) => void log.push(`page:terms:${t.length}`),
  };
}

const signs = (a: WalletAsk): Answer => ({ kind: "answered", value: a.kind === "send" ? HASH : `0x${"5".repeat(130)}` });

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "treasury-invest-flow-"));
  process.env["TREASURY_CONNECT_HOME"] = home;
  process.env["TREASURY_API_URL"] = `https://${HOST}`;
  writeSession({ account: OWNER, walletType: "external", connectedAtIso: new Date(NOW).toISOString() });
  writeOwnerToken(tokenKeyFor(OWNER), { token: "tok", expiresAtIso: new Date(NOW + 3_600_000).toISOString() }, NOW);
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  delete process.env["TREASURY_CONNECT_HOME"];
  delete process.env["TREASURY_API_URL"];
});

/** A clock that moves only when the command waits, so a watch that runs out does so after one read. */
const ROOT = "0x015c97aa67ba578e3c54ec5942a7563ea9130e4f5f" as const;
/** What the chain says of any account here: deployed, and OWNER's. A test that needs another answer replaces it. */
let readAccount: (a: Address) => Promise<OnChain>;
beforeEach(() => void (readAccount = async () => ({ deployed: true, rootValidator: ROOT, owner: OWNER })));
const commands = (client: Client, w: OwnerWallet, readUsdt?: (a: Address) => Promise<bigint>) => {
  let t = NOW;
  return buildInvestCommands({ client, wallet: () => w, readAccount: (a) => readAccount(a), readUsdt: readUsdt ?? (async () => { throw new Error("unexpected chain read in a unit test"); }), now: () => t, sleep: async (ms) => void (t += ms + 1), watchMs: 1, pollMs: 0 });
};
const run = async (client: Client, w: OwnerWallet, name: string, args: Record<string, unknown>, readUsdt?: (a: Address) => Promise<bigint>) =>
  JSON.parse(await commands(client, w, readUsdt)[name]!.handler(args as never));

describe("invest deposit", () => {
  it("enrols, then sends exactly the asked transfer to the smart account, and hands each result to the API", async () => {
    const log: Log = [];
    const bodies: unknown[] = [];
    const client = api(log, {
      deposit: (i) => (bodies.push(i.body), request({ steps: [enrol(), transfer({ state: "waiting", payload: false })] as never })),
      submit: (i) => {
        bodies.push(i.body);
        return i.path.stepId === "s1"
          ? request({ smartAccount: ACCOUNT, steps: [enrol("completed"), transfer()] as never })
          : request({ state: "completed", smartAccount: ACCOUNT, steps: [enrol("completed"), transfer({ state: "landed" })] as never });
      },
    });
    const seen: { view: StepView; ask: WalletAsk }[] = [];
    const out = await run(client, wallet(log, signs, seen), "invest_deposit", { product: PRODUCT, amount_usdt: "100" });
    expect(log).toEqual(["api:products", "page:terms:5", "api:deposit", "wallet:sign_bytes", "api:submit:s1", "wallet:send", "api:submit:s2"]);
    expect(bodies[0]).toEqual({ product: PRODUCT, amount: { kind: "assets", assetId: BNB_USDT_ASSET_ID, raw: RAW_100.toString() }, chain: "eip155:56", token: "USDT" });
    expect(bodies[2]).toEqual({ kind: "transaction", txHash: HASH, wallet: null });
    expect(seen[0]!.ask).toEqual({ kind: "sign_bytes", bytes: ENROL_BYTES });
    expect(seen[0]!.view.warning).toMatch(/cannot be read on its own/);
    expect(seen[1]!.ask).toEqual({ kind: "send", to: BNB_USDT.address, data: transferData(ACCOUNT, RAW_100), value: "0" });
    expect(out).toMatchObject({ settled: true, request: { requestId: "req_1", state: "completed" }, acted: [{ stepId: "s1" }, { stepId: "s2", value: HASH }] });
  });

  describe("a request's lifecycle", () => {
    const past = new Date(NOW - 1000).toISOString();
    const asked = (log: Log) => log.filter((l) => l.startsWith("wallet:"));
    const start = (log: Log, extra: Record<string, unknown>, steps: unknown[] = [enrol(), transfer({ state: "waiting", payload: false })]) =>
      api(log, { deposit: () => request({ steps: steps as never, ...extra } as never) });

    it("asks the wallet nothing for a request that has expired, though its step still reads ready", async () => {
      const log: Log = [];
      await expect(run(start(log, { expiresAt: past }), wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" })).rejects.toThrow(/ran out/);
      expect(asked(log)).toEqual([]);
    });

    it("asks the wallet nothing for a step whose own authorization has lapsed", async () => {
      const log: Log = [];
      const lapsed = { ...enrol(), payload: { ...enrol().payload, expiresAt: past } };
      await expect(run(start(log, {}, [lapsed, transfer({ state: "waiting", payload: false })]), wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" })).rejects.toThrow(/ran out/);
      expect(asked(log)).toEqual([]);
    });

    it.each([
      ["expired", { kind: "expired" }, /ran out/],
      ["missing, though a step reads ready", undefined, /did not say what comes next for request req_1; nothing is sent/],
      ["hand_back", { kind: "hand_back", stepId: "s2" }, /treasury invest request/],
      ["a kind this client does not know", { kind: "teleport" }, /does not know/],
    ])("asks the wallet nothing when the API's next action is %s", async (_n, next, why) => {
      const log: Log = [];
      await expect(run(start(log, { next }), wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" })).rejects.toThrow(why);
      expect(asked(log)).toEqual([]);
    });

    it("asks the wallet nothing for a ready step the API's next action does not name", async () => {
      const log: Log = [];
      const next = { kind: "sign", stepIds: ["s9"] };
      const client = api(log, {
        deposit: () => request({ steps: [enrol(), transfer({ state: "waiting", payload: false })] as never, next } as never),
        status: () => request({ steps: [enrol(), transfer({ state: "waiting", payload: false })] as never, next } as never),
      });
      const out = await run(client, wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" });
      expect(asked(log)).toEqual([]);
      expect(out.settled).toBe(false);
    });

    it("asks the wallet nothing for a step at another generation than the one the API's next action names", async () => {
      const log: Log = [];
      const next = { kind: "sign_again", stepId: "s1", generation: 2 };
      const client = api(log, {
        deposit: () => request({ steps: [enrol(), transfer({ state: "waiting", payload: false })] as never, next } as never),
        status: () => request({ steps: [enrol(), transfer({ state: "waiting", payload: false })] as never, next } as never),
      });
      const out = await run(client, wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" });
      expect(asked(log)).toEqual([]);
      expect(out.settled).toBe(false);
    });

    it("asks the wallet for the step the API's next action names", async () => {
      const log: Log = [];
      const client = api(log, {
        deposit: () => request({ steps: [enrol(), transfer({ state: "waiting", payload: false })] as never, next: { kind: "sign", stepIds: ["s1"] } } as never),
        submit: () => request({ state: "completed", smartAccount: ACCOUNT, steps: [enrol("completed"), transfer({ state: "landed" })] as never }),
      });
      await run(client, wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" });
      expect(asked(log)).toEqual(["wallet:sign_bytes"]);
    });
  });

  it.each([
    ["another amount", { data: transferData(ACCOUNT, RAW_100 + 1n) }, /amount/],
    ["another recipient", { data: transferData(STRANGER, RAW_100) }, /not the smart account/],
    ["another token contract", { to: STRANGER }, /deposit token's contract/],
    ["value attached", { value: "1" }, /sends value/],
  ])("refuses a transfer with %s before the wallet sees it, and sends nothing", async (_n, t, why) => {
    const log: Log = [];
    const client = api(log, {
      deposit: () => request({ steps: [enrol(), transfer({ state: "waiting", payload: false })] as never }),
      submit: () => request({ smartAccount: ACCOUNT, steps: [enrol("completed"), transfer(t)] as never }),
    });
    await expect(run(client, wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" })).rejects.toThrow(why);
    expect(log).not.toContain("wallet:send");
  });

  it("refuses a transfer when the request names no smart account to pay", async () => {
    const log: Log = [];
    const client = api(log, { deposit: () => request({ steps: [transfer()] as never }) });
    await expect(run(client, wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" })).rejects.toThrow(/names no smart account/);
    expect(log.filter((l) => l.startsWith("wallet:"))).toEqual([]);
  });

  it("refuses an amount with more than six places, or zero, before anything is asked", async () => {
    const log: Log = [];
    const client = api(log, {});
    await expect(run(client, wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "1.0000001" })).rejects.toThrow(/at most 6/);
    await expect(run(client, wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "0" })).rejects.toThrow(/above zero/);
    expect(log).toEqual([]);
  });

  it("refuses a product that is not a portfolio", async () => {
    const log: Log = [];
    await expect(run(api(log, {}), wallet(log, signs), "invest_deposit", { product: "a-vault", amount_usdt: "100" })).rejects.toThrow(/not a portfolio/);
  });

  it("a transfer the page could not record is still handed to the API by its hash, and never sent again", async () => {
    const log: Log = [];
    const bodies: unknown[] = [];
    const client = api(log, {
      deposit: () => request({ smartAccount: ACCOUNT, steps: [transfer()] as never }),
      submit: (i) => (bodies.push(i.body), request({ state: "processing", smartAccount: ACCOUNT, steps: [transfer({ state: "confirming" })] as never })),
      status: () => request({ state: "completed", smartAccount: ACCOUNT, steps: [transfer({ state: "landed" })] as never }),
    });
    const out = await run(client, wallet(log, () => ({ kind: "sent_unrecorded", hash: HASH, reason: "the result could not be posted" })), "invest_deposit", { product: PRODUCT, amount_usdt: "100" });
    expect(log.filter((l) => l === "wallet:send")).toHaveLength(1);
    expect(bodies).toEqual([{ kind: "transaction", txHash: HASH, wallet: null }]);
    expect(out.request.state).toBe("completed");
  });

  it("a sent transfer the API refused to record stops the command with its hash, and is not sent again", async () => {
    const log: Log = [];
    const client = api(log, {
      deposit: () => request({ smartAccount: ACCOUNT, steps: [transfer()] as never }),
      submit: () => ({ ok: false, status: 503, error: { code: "upstream_unavailable", message: "down", outcome: "unknown" } }),
    });
    await expect(run(client, wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" })).rejects.toThrow(new RegExp(`${HASH}.*Do not send it again`));
    expect(log.filter((l) => l === "wallet:send")).toHaveLength(1);
  });

  const reissued = () => ({ ...transfer(), payload: { ...(transfer().payload as object), generation: 2 } });
  it("a transfer the API asks for again after its answer to the send is refused, and never sent twice", async () => {
    const log: Log = [];
    const client = api(log, {
      deposit: () => request({ smartAccount: ACCOUNT, steps: [transfer()] as never }),
      submit: () => request({ smartAccount: ACCOUNT, steps: [reissued()] as never }),
    });
    await expect(run(client, wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" })).rejects.toThrow(
      new RegExp(`asks for transfer s2 again after a transfer was sent \\(transaction ${HASH}\\); not sent twice.*req_1`),
    );
    expect(log.filter((l) => l === "wallet:send")).toHaveLength(1);
  });

  it("a transfer re-issued in a later read of the request, after the send was recorded, is refused too", async () => {
    const log: Log = [];
    const client = api(log, {
      deposit: () => request({ smartAccount: ACCOUNT, steps: [transfer()] as never }),
      submit: () => request({ state: "processing", smartAccount: ACCOUNT, steps: [transfer({ state: "confirming" })] as never }),
      status: () => request({ smartAccount: ACCOUNT, steps: [reissued()] as never }),
    });
    await expect(run(client, wallet(log, () => ({ kind: "sent_unrecorded", hash: HASH, reason: "x" })), "invest_deposit", { product: PRODUCT, amount_usdt: "100" })).rejects.toThrow(/not sent twice/);
    expect(log.filter((l) => l === "wallet:send")).toHaveLength(1);
  });

  it("a signature asked for again under a new generation is given again", async () => {
    const log: Log = [];
    const enrol2 = () => ({ ...enrol(), payload: { ...(enrol().payload as object), generation: 2 } });
    let n = 0;
    const client = api(log, {
      deposit: () => request({ steps: [enrol(), transfer({ state: "waiting", payload: false })] as never }),
      submit: () =>
        ++n === 1
          ? request({ steps: [enrol2(), transfer({ state: "waiting", payload: false })] as never })
          : request({ state: "cancelled", steps: [enrol("completed"), transfer({ state: "cancelled", payload: false })] as never }),
    });
    await run(client, wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" });
    expect(log.filter((l) => l === "wallet:sign_bytes")).toHaveLength(2);
  });

  it("a send that ended without a hash names the request to read before anything is retried", async () => {
    const log: Log = [];
    const client = api(log, { deposit: () => request({ smartAccount: ACCOUNT, steps: [transfer()] as never }) });
    const failing = wallet(log, () => {
      throw new Error("not confirmed sent: network error. Check your wallet's activity on BNB Chain before trying again");
    });
    await expect(run(client, failing, "invest_deposit", { product: PRODUCT, amount_usdt: "100" })).rejects.toThrow(/not confirmed sent.*request req_1: check the wallet's activity on BNB Chain and read it with .*before trying again/);
    expect(log).not.toContain("api:submit:s2");
  });

  it("checks the whole request again before every step reaches the wallet", async () => {
    const log: Log = [];
    let checks = 0;
    const client = api(log, {
      deposit: () => request({ steps: [enrol(), transfer({ state: "waiting", payload: false })] as never }),
      // The second answer changes the enrolment step too: the second check sees it before the transfer is asked.
      submit: () => request({ smartAccount: ACCOUNT, steps: [{ ...enrol("completed"), purpose: "other" }, transfer()] as never }),
    });
    const w = wallet(log, (a) => (checks++, signs(a)));
    await expect(run(client, w, "invest_deposit", { product: PRODUCT, amount_usdt: "100" })).rejects.toThrow(/not the enrol signature/);
    expect(checks).toBe(1);
    expect(log).not.toContain("wallet:send");
  });

  it("reports a request still settling when the watch runs out, without failing it", async () => {
    const log: Log = [];
    const client = api(log, {
      deposit: () => request({ smartAccount: ACCOUNT, steps: [transfer()] as never }),
      submit: () => request({ state: "processing", smartAccount: ACCOUNT, steps: [transfer({ state: "confirming" })] as never }),
      status: () => request({ state: "processing", smartAccount: ACCOUNT, steps: [transfer({ state: "confirming" })] as never }),
    });
    const out = await run(client, wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" });
    expect(out).toMatchObject({ settled: false, request: { state: "processing" } });
  });
});

describe("a deposit's fee and terms", () => {
  it("are on the page before the first thing the wallet is asked", async () => {
    const log: Log = [];
    const client = api(log, {
      deposit: () => request({ smartAccount: ACCOUNT, steps: [transfer()] as never }),
      submit: () => request({ state: "completed", smartAccount: ACCOUNT, steps: [transfer({ state: "landed" })] as never }),
    });
    await run(client, wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" });
    const terms = log.findIndex((l) => l.startsWith("page:terms:"));
    expect(terms).toBeGreaterThanOrEqual(0);
    expect(terms).toBeLessThan(log.indexOf("api:deposit"));
    expect(terms).toBeLessThan(log.findIndex((l) => l.startsWith("wallet:")));
  });

  it("stop the deposit when they cannot be read: no request is made and the wallet is asked nothing", async () => {
    const log: Log = [];
    const client = api(log, { products: () => ({ products: [{ ...product, terms: undefined }] }) });
    await expect(run(client, wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" })).rejects.toThrow(/could not be read/);
    expect(log).toEqual(["api:products"]);
  });

  it("stay on every step the page shows, the sign-in included, and on none before they are given", async () => {
    const views: StepView[] = [];
    const w = ownerWallet(OWNER, "t", {
      now: () => NOW,
      openPage: (async () => ({ url: "u", opened: true, done: Promise.resolve(), finish: () => undefined, ask: async (view: StepView) => (views.push(view), { kind: "answered", value: "0xsig" }) })) as never,
    });
    const message = ["Tempora sign-in", `Host: ${HOST}`, "Client: treasury-cli", `Owner: ${OWNER}`, "Nonce: 0123456789abcdef0123456789abcdef", `Issued: ${new Date(NOW).toISOString()}   Expires: ${new Date(NOW + 300_000).toISOString()}`].join("\n");
    await w.signIn(OWNER, message);
    w.showTerms(["a", "b"]);
    await w.signIn(OWNER, message);
    await w.ask({ title: "t", description: "d", facts: [] }, { kind: "sign_bytes", bytes: "0x00" });
    expect(views.map((v) => v.terms)).toEqual([undefined, ["a", "b"], ["a", "b"]]);
  });
});

describe("the smart account's owner", () => {
  const deposit = async (account: string) => {
    const log: Log = [];
    const data = transferData(getAddress(account), RAW_100);
    const client = api(log, {
      deposit: () => request({ smartAccount: account, steps: [transfer({ data })] as never }),
      submit: () => request({ state: "completed", smartAccount: account, steps: [transfer({ data, state: "landed" })] as never }),
    });
    const out = await run(client, wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" }).catch((e: Error) => e);
    return { out, asked: log.filter((l) => l.startsWith("wallet:")) };
  };

  it("a deposit goes to the owner's own account, on chain or not yet", async () => {
    expect((await deposit(ACCOUNT)).asked).toEqual(["wallet:send"]);
    readAccount = async () => ({ deployed: false });
    expect((await deposit(ACCOUNT)).asked).toEqual(["wallet:send"]);
  });

  it("a deposit is refused before the wallet is asked: another account, another owner now, another guard, or no answer from the chain", async () => {
    const refused = async (account: string, why: RegExp) => {
      const { out, asked } = await deposit(account);
      expect((out as Error).message).toMatch(why);
      expect((out as Error).message).toMatch(/This command sent no USDT \(request req_1\)/);
      expect((out as Error).message).not.toMatch(/enrolment|authorized/);
      expect(asked).toEqual([]);
    };
    await refused(STRANGER, /could not verify that smart account .* Nothing is wrong with your wallet.*you may be able to withdraw it with `treasury invest withdraw`/);
    readAccount = async () => ({ deployed: true, rootValidator: ROOT, owner: STRANGER });
    await refused(ACCOUNT, /does not show the connected wallet .* as the owner/);
    readAccount = async () => ({ deployed: true, rootValidator: `0x01${"99".repeat(20)}`, owner: OWNER });
    await refused(ACCOUNT, /does not show the connected wallet .* as the owner/);
    readAccount = async () => { throw new Error("HTTP 503 from the node"); };
    await refused(ACCOUNT, /could not be read from BNB Chain/);
  }, 60_000);
});

describe("a transfer the API gave no answer about", () => {
  it("a first deposit stopped after its transfer says both: the transfer was sent, and the enrolment was signed", async () => {
    readAccount = async () => ({ deployed: false });
    const client = api([], {
      deposit: () => request({ steps: [enrol(), transfer({ state: "waiting", payload: false })] as never }),
      submit: (i) =>
        i.path.stepId === enrol().stepId
          ? request({ smartAccount: ACCOUNT, steps: [enrol("completed"), transfer()] as never })
          : request({ smartAccount: ACCOUNT, state: "processing", steps: [enrol("completed"), transfer({ state: "submitted", payload: false })] as never }),
      status: () => ({ ok: false, status: 503, error: { code: "upstream_unavailable", message: "Try again shortly.", outcome: "failed" } }),
    });
    const e = (await run(client, wallet([], signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" }).catch((x: Error) => x)) as Error;
    expect(e.message).toContain(`The transfer was sent from your wallet (transaction ${HASH}). Do not send it again`);
    expect(e.message).toContain("You did sign the enrolment just now.");
    expect(e.message).not.toMatch(/sent no USDT|try again|run the command again/i);
  });

  it("says it may be recorded, and only ever not to send it again", async () => {
    readAccount = async () => ({ deployed: false });
    const client = api([], {
      deposit: () => request({ smartAccount: ACCOUNT, steps: [transfer()] as never }),
      submit: () => ({ ok: false, status: 0, error: { code: "network_error", message: "The requests.steps.submit call got no answer. It may have gone through: check before you send it again.", outcome: "unknown" } }),
    });
    const e = (await run(client, wallet([], signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" }).catch((x: Error) => x)) as Error;
    expect(e.message).toMatch(/was sent from your wallet .*, but the API did not confirm that it recorded it \(network_error\)\. Do not send it again\. Check the transaction on BNB Chain/);
    expect(e.message).not.toContain("before you send it again");
  });

  const recorded = () => request({ smartAccount: ACCOUNT, state: "processing", steps: [transfer({ state: "submitted", payload: false })] as never });
  it.each<[string, () => unknown, RegExp]>([
    ["the request cannot be read", () => ({ ok: false, status: 503, error: { code: "rate_limited", message: "Too many calls. Try again shortly.", outcome: "failed" }, retryAfter: 5 }), /could not be read \(rate_limited\)$/],
    ["the request runs out", () => ({ ...recorded(), next: { kind: "expired" } }), /request req_1 ran out before it was finished; nothing more is sent for it\.$/],
    ["the API answers something unknown", () => ({ ...recorded(), next: { kind: "novel" } }), /does not know \(novel\)/],
    ["the request no longer matches the deposit", () => request({ smartAccount: ACCOUNT, steps: [transfer({ data: transferData(STRANGER, RAW_100) })] as never }), /refused.*not the smart account/],
  ])("sent and recorded, then %s: names the transaction, and never says to run the command again", async (_n, status, why) => {
    readAccount = async () => ({ deployed: false });
    const client = api([], { deposit: () => request({ smartAccount: ACCOUNT, steps: [transfer()] as never }), submit: recorded, status });
    const e = (await run(client, wallet([], signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" }).catch((x: Error) => x)) as Error;
    expect(e.message).toContain(`The transfer was sent from your wallet (transaction ${HASH}). Do not send it again, and do not start the deposit again: read request req_1 with \`treasury invest request\`.`);
    expect(e.message).toMatch(why);
    expect(e.message).not.toMatch(/try again|run the command again/i);
  });

  it.each(["request_expired", "rate_limited"])("sent, then a signature the API asked for again is refused (%s): its code only, and never to run the command again", async (code) => {
    readAccount = async () => ({ deployed: false });
    const again = { ...enrol(), payload: { ...(enrol().payload as object), generation: 2 } };
    let signatures = 0;
    const client = api([], {
      deposit: () => request({ steps: [enrol(), transfer({ state: "waiting", payload: false })] as never }),
      submit: (i) => {
        if (i.path.stepId === "s2") return request({ smartAccount: ACCOUNT, steps: [again, transfer({ state: "submitted", payload: false })] as never });
        return ++signatures === 1
          ? request({ smartAccount: ACCOUNT, steps: [enrol("completed"), transfer()] as never })
          : { ok: false, status: 410, error: { code, message: "Try again: run the command again.", outcome: "failed" }, retryAfter: 5, traceId: "t1" };
      },
    });
    const e = (await run(client, wallet([], signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" }).catch((x: Error) => x)) as Error;
    expect(signatures).toBe(2);
    expect(e.message).toContain(`The transfer was sent from your wallet (transaction ${HASH}). Do not send it again`);
    expect(e.message).toContain(`did not take step s1 of request req_1 (${code}, trace t1)`);
    expect(e.message).not.toMatch(/try again|run the command again/i);
  });
});

describe("a first deposit refused after the enrolment was signed", () => {
  it.each([
    ["the chain cannot be read", ACCOUNT, async () => { throw new Error("503"); }],
    ["the chain shows another owner", ACCOUNT, async () => ({ deployed: true, rootValidator: ROOT, owner: STRANGER }) as OnChain],
    ["the account was not made for this owner", STRANGER, async () => ({ deployed: false }) as OnChain],
  ])("says this command sent no USDT, and that the enrolment was signed: %s", async (_n, account, read) => {
    readAccount = read;
    const log: Log = [];
    const client = api(log, {
      deposit: () => request({ steps: [enrol(), transfer({ state: "waiting", payload: false })] as never }),
      submit: () => request({ smartAccount: account, steps: [enrol("completed"), transfer({ data: transferData(account, RAW_100) })] as never }),
    });
    const e = await run(client, wallet(log, signs), "invest_deposit", { product: PRODUCT, amount_usdt: "100" }).catch((x: Error) => x);
    expect((e as Error).message).toMatch(/^refused: .*This command sent no USDT \(request req_1\).*You did sign the enrolment just now\. It is meant to open your account.*Treasury cannot read the code you signed\.$/);
    expect((e as Error).message).not.toMatch(/authorized|nothing was signed/i);
    expect(log.filter((l) => l.startsWith("wallet:"))).toEqual(["wallet:sign_bytes"]);
  }, 60_000);

  const SIGNED = /You did sign the enrolment just now\. .*Treasury cannot read the code you signed\.$/;
  const stopped = async (submit: () => unknown, answers = signs) => {
    readAccount = async () => ({ deployed: false });
    const log: Log = [];
    const client = api(log, { deposit: () => request({ steps: [enrol(), transfer({ state: "waiting", payload: false })] as never }), submit: submit as never });
    const e = (await run(client, wallet(log, answers), "invest_deposit", { product: PRODUCT, amount_usdt: "100" }).catch((x: Error) => x)) as Error;
    return { message: e.message, asked: log.filter((l) => l.startsWith("wallet:")) };
  };
  const taken = (o: Record<string, unknown> = {}) => request({ smartAccount: ACCOUNT, steps: [enrol("completed"), transfer()] as never, ...o } as never);

  it.each([
    ["a later check is refused", () => request({ smartAccount: ACCOUNT, steps: [{ ...enrol("completed"), purpose: "other" }, transfer()] as never })],
    ["the request ran out", () => taken({ next: { kind: "expired" } })],
    ["the API did not take the signature", () => { throw new Error("connection reset"); }],
  ])("says both for any other stop before the transfer is asked: %s", async (_n, submit) => {
    const { message, asked } = await stopped(submit);
    expect(message).toMatch(SIGNED);
    expect(message.match(/This command sent no USDT/g)).toHaveLength(1);
    expect(asked).toEqual(["wallet:sign_bytes"]);
  });

  it("names the enrolment, and claims nothing about the transfer, once the wallet was asked to send it", async () => {
    const { message, asked } = await stopped(() => taken(), (a) => {
      if (a.kind === "send") throw new Error("declined in the browser");
      return signs(a);
    });
    expect(message).toMatch(/declined in the browser; request req_1/);
    expect(message).toMatch(SIGNED);
    expect(message).not.toContain("sent no USDT");
    expect(asked).toEqual(["wallet:sign_bytes", "wallet:send"]);
  });
});

describe("invest withdraw", () => {
  const expiresAt = Math.floor(NOW / 1000) + 600;
  const typed = (o: { sale: boolean; assets: { assetId: string; amountRaw: string }[]; recipient?: string; account?: string; chainId?: number }) => ({
    domain: { name: "Glider Withdrawal Authorization", version: o.sale ? "2" : "1", chainId: o.chainId ?? 56, verifyingContract: o.account ?? ACCOUNT },
    types: {
      Withdrawal: [
        { name: "portfolioId", type: "string" },
        { name: "recipientAccountId", type: "string" },
        { name: "assets", type: "WithdrawalAsset[]" },
        { name: "nonce", type: "bytes32" },
        { name: "expiresAt", type: "uint256" },
        ...(o.sale
          ? [
              { name: "liquidate", type: "bool" },
              { name: "settlementAssetId", type: "string" },
            ]
          : []),
      ],
      WithdrawalAsset: [
        { name: "assetId", type: "string" },
        { name: "amountRaw", type: "string" },
      ],
    },
    primaryType: "Withdrawal",
    message: {
      portfolioId: "pf_1",
      recipientAccountId: `eip155:56:${o.recipient ?? OWNER}`,
      assets: o.assets,
      nonce: `0x${(o.sale ? "2" : "1").repeat(64)}`,
      expiresAt,
      ...(o.sale && { liquidate: true, settlementAssetId: BNB_USDT_ASSET_ID }),
    },
  });
  const batch = (i: number, t: ReturnType<typeof typed>) => ({
    stepId: `b${i}`,
    chainId: "eip155:56",
    state: "ready",
    checks: [],
    kind: "sign_typed_data",
    manifest: { index: i, of: 2 },
    plan: { liquidate: t.message.liquidate === true, assets: t.message.assets },
    payload: { generation: 1, expiresAt: STEP_EXPIRES, typedData: t },
  });
  const idle = [{ assetId: BNB_USDT_ASSET_ID, amountRaw: "5000000000000000000" }];
  const stock = [{ assetId: STOCK, amountRaw: "7" }];
  const positions = (account: string = ACCOUNT) => ({
    positions: [
      {
        product: PRODUCT,
        kind: "portfolio",
        stage: "invested",
        smartAccount: account,
        value: { usd: 12, state: "read", asOf: null },
        balances: [
          { assetId: BNB_USDT_ASSET_ID, raw: "5000000000000000000", decimals: 18 },
          { assetId: STOCK, raw: "7", decimals: 0 },
        ],
        idleUsd: 5,
        pnlUsd: null,
        driftPct: null,
      },
    ],
  });
  const withdrawal = (batches: ReturnType<typeof batch>[], portfolioId: string | undefined = "pf_1") => ({ ...request({ action: "withdraw", smartAccount: ACCOUNT, steps: batches as never }), ...(portfolioId !== "" && { portfolioId }) }) as Request;

  it("refuses a request asking for more than the step limit, before anything is signed", async () => {
    const log: Log = [];
    // One more authorization than the limit allows, each a valid one for one unit of a holding the account has plenty of.
    const many = Array.from({ length: INVEST.maxSteps + 1 }, (_, i) => batch(i, typed({ sale: true, assets: [{ assetId: STOCK, amountRaw: "1" }] })));
    const rich = { positions: [{ ...positions().positions[0]!, balances: [{ assetId: STOCK, raw: "100", decimals: 0 }], idleUsd: null }] };
    const client = api(log, { positions: () => rich, withdraw: () => withdrawal(many) });
    await expect(run(client, wallet(log, signs), "invest_withdraw", { product: PRODUCT, all: true })).rejects.toThrow(new RegExp(`more than ${INVEST.maxSteps} steps`));
    expect(log.filter((l) => l.startsWith("wallet:"))).toEqual([]);
  });

  it("signs each checked authorization with its domain type added, and hands each signature to the API", async () => {
    const log: Log = [];
    const bodies: unknown[] = [];
    const t1 = typed({ sale: false, assets: idle });
    const t2 = typed({ sale: true, assets: stock });
    let signed = 0;
    const client = api(log, {
      positions: () => positions(),
      withdraw: (i) => (bodies.push(i.body), withdrawal([batch(0, t1), batch(1, t2)])),
      submit: () => {
        signed++;
        return signed === 1
          ? withdrawal([{ ...batch(0, t1), state: "completed" }, batch(1, t2)])
          : { ...withdrawal([{ ...batch(0, t1), state: "completed" }, { ...batch(1, t2), state: "completed" }]), state: "completed" };
      },
    });
    const seen: { view: StepView; ask: WalletAsk }[] = [];
    const out = await run(client, wallet(log, signs, seen), "invest_withdraw", { product: PRODUCT, all: true });
    expect(bodies[0]).toEqual({ product: PRODUCT, amount: { kind: "all" } });
    // Both authorizations are ready together: both are signed first, then handed back one after another.
    expect(log).toEqual(["api:products", "api:positions", "api:withdraw", "wallet:sign_typed", "wallet:sign_typed", "api:submit:b0", "api:submit:b1"]);
    for (const s of seen) {
      const td = (s.ask as { typedData: { types: Record<string, unknown> } }).typedData;
      expect(td.types["EIP712Domain"]).toEqual([
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ]);
    }
    expect(seen[0]!.view.facts).toContainEqual({ label: "Move", value: "5 USDT" });
    expect(seen[1]!.view.facts).toContainEqual({ label: "Paid to your wallet", value: OWNER });
    expect(out).toMatchObject({ settled: true, request: { state: "completed" } });
  });

  it.each([
    ["pays another wallet", [batch(0, typed({ sale: false, assets: idle, recipient: STRANGER }))], /would pay/],
    ["debits another account", [batch(0, typed({ sale: false, assets: idle, account: STRANGER }))], /would take funds from/],
    ["is for another chain", [batch(0, typed({ sale: false, assets: idle, chainId: 1 }))], /chain/],
    ["asks for more than the account holds", [batch(0, typed({ sale: true, assets: [{ assetId: STOCK, amountRaw: "8" }] }))], /more than the account holds/],
  ])("refuses an authorization that %s before the wallet sees it", async (_n, batches, why) => {
    const log: Log = [];
    const client = api(log, { positions: () => positions(), withdraw: () => withdrawal(batches) });
    await expect(run(client, wallet(log, signs), "invest_withdraw", { product: PRODUCT, all: true })).rejects.toThrow(why);
    expect(log.filter((l) => l.startsWith("wallet:"))).toEqual([]);
  });

  // Funded, not yet rebalanced: the API lists the idle USDT in `idleUsd` only, and `balances` is empty (treasury #275).
  const unrebalanced = () => ({ positions: [{ ...positions().positions[0]!, stage: "awaiting_first_rebalance", balances: [], idleUsd: 5 }] });

  it("withdraws from an account that has not rebalanced, bounding the transfer by the USDT the chain holds", async () => {
    const log: Log = [];
    const t1 = typed({ sale: false, assets: idle });
    const client = api(log, {
      positions: () => unrebalanced(),
      withdraw: () => withdrawal([batch(0, t1)]),
      submit: () => ({ ...withdrawal([{ ...batch(0, t1), state: "completed" }]), state: "completed" }),
    });
    const asked: string[] = [];
    const out = await run(client, wallet(log, signs), "invest_withdraw", { product: PRODUCT, all: true }, async (a) => (asked.push(a), 5_000_000_000_000_000_000n));
    expect(asked).toEqual([ACCOUNT]);
    expect(out).toMatchObject({ settled: true, request: { state: "completed" } });
  });

  it("still refuses an account that has not rebalanced when the transfer asks for more than the chain holds", async () => {
    const log: Log = [];
    const client = api(log, { positions: () => unrebalanced(), withdraw: () => withdrawal([batch(0, typed({ sale: false, assets: [{ assetId: BNB_USDT_ASSET_ID, amountRaw: "5100000000000000000" }] }))]) });
    await expect(run(client, wallet(log, signs), "invest_withdraw", { product: PRODUCT, all: true }, async () => 5_000_000_000_000_000_000n)).rejects.toThrow(/more than the account holds/);
    expect(log.filter((l) => l.startsWith("wallet:"))).toEqual([]);
  });

  it("refuses, before asking the API for a withdrawal, when the chain and the API disagree about the idle USDT", async () => {
    const log: Log = [];
    const client = api(log, { positions: () => unrebalanced(), withdraw: () => withdrawal([batch(0, typed({ sale: false, assets: idle }))]) });
    await expect(run(client, wallet(log, signs), "invest_withdraw", { product: PRODUCT, all: true }, async () => 9_000_000_000_000_000_000n)).rejects.toThrow(/the chain holds 9/);
    expect(log).not.toContain("api:withdraw");
  });

  it("does not trust an idle figure that is not a finite number, so the chain is not read and the transfer is refused", async () => {
    const log: Log = [];
    const client = api(log, {
      positions: () => ({ positions: [{ ...unrebalanced().positions[0]!, idleUsd: Number.POSITIVE_INFINITY }] }),
      withdraw: () => withdrawal([batch(0, typed({ sale: false, assets: idle }))]),
    });
    const asked: string[] = [];
    await expect(run(client, wallet(log, signs), "invest_withdraw", { product: PRODUCT, all: true }, async (a) => (asked.push(a), 5_000_000_000_000_000_000n))).rejects.toThrow(/the smart account does not hold/);
    expect(asked).toEqual([]);
    expect(log.filter((l) => l.startsWith("wallet:"))).toEqual([]);
  });

  it("withIdleUsdt adds no holding for an idle figure that is not finite, whatever the chain holds", () => {
    const h = { smartAccount: ACCOUNT, holdings: {}, decimals: {} } as Parameters<typeof withIdleUsdt>[0];
    for (const bad of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN]) expect(withIdleUsdt(h, bad, 5_000_000_000_000_000_000n)).toBe(h);
  });

  it("does not read the chain when the API already lists the idle USDT", async () => {
    const log: Log = [];
    const t1 = typed({ sale: false, assets: idle });
    const client = api(log, { positions: () => positions(), withdraw: () => withdrawal([batch(0, t1)]), submit: () => ({ ...withdrawal([{ ...batch(0, t1), state: "completed" }]), state: "completed" }) });
    await run(client, wallet(log, signs), "invest_withdraw", { product: PRODUCT, all: true }, async () => { throw new Error("must not read"); });
  });

  it("starts only for an account that is the owner's: read on chain, or derived when it is not there yet", async () => {
    const go = async (account: string) => {
      const log: Log = [];
      const e = await run(api(log, { positions: () => positions(account), withdraw: () => { throw new Error("started"); } }), wallet(log, signs), "invest_withdraw", { product: PRODUCT, all: true }).catch((x: Error) => x);
      expect(log.includes("api:withdraw")).toBe(/started/.test((e as Error).message));
      return (e as Error).message;
    };
    expect(await go(STRANGER)).toMatch(/started/); // on chain, and OWNER's there: its number may be past the search
    readAccount = async () => ({ deployed: true, rootValidator: ROOT, owner: STRANGER });
    expect(await go(ACCOUNT)).toMatch(/does not show the connected wallet/);
    readAccount = async () => ({ deployed: false });
    expect(await go(ACCOUNT)).toMatch(/started/);
    expect(await go(STRANGER)).toMatch(/not on BNB Chain yet, and Treasury could not verify/);
    readAccount = async () => { throw new Error("no answer"); };
    expect(await go(ACCOUNT)).toMatch(/could not be read from BNB Chain/);
  }, 60_000);

  it("holds the authorizations to the request's own portfolio id, before anything is signed", async () => {
    const log: Log = [];
    // Both authorizations agree with each other, and not with the request.
    const client = api(log, { positions: () => positions(), withdraw: () => withdrawal([batch(0, typed({ sale: false, assets: idle })), batch(1, typed({ sale: true, assets: stock }))], "pf_2") });
    await expect(run(client, wallet(log, signs), "invest_withdraw", { product: PRODUCT, all: true })).rejects.toThrow(/another portfolio/);
    expect(log.filter((l) => l.startsWith("wallet:"))).toEqual([]);
  });

  it("keeps the first answer's portfolio id: a later answer that names another is refused, and one that leaves it out is not", async () => {
    const t1 = typed({ sale: false, assets: idle });
    const t2 = typed({ sale: true, assets: stock });
    const done = (id: string) => ({ ...withdrawal([{ ...batch(0, t1), state: "completed" }, { ...batch(1, t2), state: "completed" }], id), state: "completed" });
    const go = (id: string) => run(api([], { positions: () => positions(), withdraw: () => withdrawal([batch(0, t1), batch(1, t2)]), submit: () => done(id) }), wallet([], signs), "invest_withdraw", { product: PRODUCT, all: true });
    await expect(go("pf_2")).rejects.toThrow(/names another portfolio than when it started/);
    expect(await go("")).toMatchObject({ settled: true });
  });

  it("a request with no portfolio id: nothing signed yet says start a new one; already signed says check it, and never start another", async () => {
    const t = typed({ sale: false, assets: idle });
    const say = async (r: Request) => {
      const log: Log = [];
      const e = (await run(api(log, { positions: () => positions(), withdraw: () => r }), wallet(log, signs), "invest_withdraw", { product: PRODUCT, all: true }).catch((x: unknown) => x)) as Error;
      expect(log.filter((l) => l.startsWith("wallet:"))).toEqual([]);
      return e.message;
    };
    const fresh = await say(withdrawal([batch(0, t)], ""));
    expect(await say({ ...withdrawal([batch(0, t)]), portfolioId: "" } as Request)).toBe(fresh); // an empty id is no id
    expect(fresh).toMatch(/names no portfolio.*Nothing was signed.*cancel it.*--request_id req_1 --cancel.*start a new withdrawal/s);
    for (const r of [withdrawal([{ ...batch(0, t), state: "confirming" }], ""), withdrawal([{ ...batch(0, t), state: "completed" }, batch(1, t)], ""), { ...withdrawal([batch(0, t)], ""), state: "processing" } as Request]) {
      const begun = await say(r);
      expect(begun).toMatch(/names no portfolio.*may already be signed.*Do not start another.*treasury invest request --request_id req_1`/s);
      expect(begun).not.toMatch(/start a new withdrawal|--cancel/);
    }
  });

  it("refuses a withdrawal whose second authorization names another portfolio, before anything is signed", async () => {
    const log: Log = [];
    const other = { ...typed({ sale: true, assets: stock }), message: { ...typed({ sale: true, assets: stock }).message, portfolioId: "pf_2" } };
    const client = api(log, { positions: () => positions(), withdraw: () => withdrawal([batch(0, typed({ sale: false, assets: idle })), batch(1, other as never)]) });
    await expect(run(client, wallet(log, signs), "invest_withdraw", { product: PRODUCT, all: true })).rejects.toThrow(/another portfolio/);
    expect(log.filter((l) => l.startsWith("wallet:"))).toEqual([]);
  });

  it("shows what the withdrawal leaves in the account before the first signature, and reports it", async () => {
    const log: Log = [];
    const seen: { view: StepView; ask: WalletAsk }[] = [];
    const left = [{ assetId: STOCK, raw: "1", valueUsd: 0.4, reason: "below the swap minimum" }];
    const client = api(log, {
      positions: () => positions(),
      withdraw: () => ({ ...withdrawal([batch(0, typed({ sale: false, assets: idle }))]), leftBehind: left }),
      submit: () => ({ ...withdrawal([{ ...batch(0, typed({ sale: false, assets: idle })), state: "completed" }]), state: "completed", leftBehind: left }),
    });
    const out = await run(client, wallet(log, signs, seen), "invest_withdraw", { product: PRODUCT, all: true });
    expect(seen[0]!.view.warning).toMatch(/leaves these in your account.*1 of eip155:56\/erc20:0x3333.*below the swap minimum/);
    expect(out.request.leftBehind).toEqual(left);
  });

  it("says to run the command again when the request expired before it was signed", async () => {
    const log: Log = [];
    const client = api(log, {
      positions: () => positions(),
      withdraw: () => withdrawal([batch(0, typed({ sale: false, assets: idle }))]),
      submit: () => ({ ok: false, status: 410, error: { code: "request_expired", message: "This request has expired.", outcome: "failed" } }),
    });
    await expect(run(client, wallet(log, signs), "invest_withdraw", { product: PRODUCT, all: true })).rejects.toThrow(/request_expired.*run the command again/);
  });

  // The API gives the first authorization now and the second later, so the request is checked again between the two.
  const inTurns = (second: ReturnType<typeof typed>) => {
    const log: Log = [];
    const t1 = typed({ sale: false, assets: idle });
    const { payload: _none, ...waiting } = batch(1, typed({ sale: true, assets: stock }));
    const client = api(log, {
      positions: () => positions(),
      withdraw: () => withdrawal([batch(0, t1), { ...waiting, state: "waiting" } as never]),
      submit: () => withdrawal([{ ...batch(0, t1), state: "completed" }, batch(1, second)]),
    });
    return { log, go: run(client, wallet(log, signs), "invest_withdraw", { product: PRODUCT, all: true }).catch((e: Error) => e.message) };
  };
  const withNonce = (t: ReturnType<typeof typed>, digit: string) => ({ ...t, message: { ...t.message, nonce: `0x${digit.repeat(64)}` } });

  it("counts what was already signed: a holding asked for again in a later step is refused, and the wallet is not asked", async () => {
    // The API now shows only the new authorization, for the USDT the first one already moves in full.
    const log: Log = [];
    const t1 = typed({ sale: false, assets: idle });
    const client = api(log, {
      positions: () => positions(),
      withdraw: () => withdrawal([batch(0, t1)]),
      submit: () => withdrawal([batch(1, withNonce(t1, "7"))]),
    });
    await expect(run(client, wallet(log, signs), "invest_withdraw", { product: PRODUCT, all: true })).rejects.toThrow(/more than the account holds/);
    expect(log.filter((l) => l.startsWith("wallet:"))).toEqual(["wallet:sign_typed"]);
  });

  it("refuses a later authorization that reuses the nonce of one already signed and says something else", async () => {
    const { log, go } = inTurns(withNonce(typed({ sale: true, assets: stock }), "1"));
    expect(await go).toMatch(/nonce/);
    expect(log.filter((l) => l.startsWith("wallet:"))).toEqual(["wallet:sign_typed"]);
  });

  it("still signs a second authorization that comes later, for what the first did not move", async () => {
    const { log, go } = inTurns(typed({ sale: true, assets: stock }));
    await go;
    expect(log.filter((l) => l.startsWith("wallet:"))).toEqual(["wallet:sign_typed", "wallet:sign_typed"]);
  });

  it("a withdrawal that stops after a signature was handed over says until when it may still be used", async () => {
    const until = new Date(expiresAt * 1000).toISOString();
    const { go } = inTurns(withNonce(typed({ sale: true, assets: stock }), "1"));
    expect(await go).toContain(until);
    expect(await go).toMatch(/do not start another withdrawal before then.*treasury invest balance/s);
    // Refused before anything was signed: nothing to wait for.
    const none = await run(api([], { positions: () => positions(), withdraw: () => withdrawal([batch(0, typed({ sale: false, assets: idle, recipient: STRANGER }))]) }), wallet([], signs), "invest_withdraw", { product: PRODUCT, all: true }).catch((e: Error) => e.message);
    expect(none).not.toMatch(/do not start another withdrawal/);
    // Declined on the second: the first signature never left the command.
    let n = 0;
    const declined = await run(api([], { positions: () => positions(), withdraw: () => withdrawal([batch(0, typed({ sale: false, assets: idle })), batch(1, typed({ sale: true, assets: stock }))]) }), wallet([], (a) => { if (++n === 2) throw new Error("declined"); return signs(a); }), "invest_withdraw", { product: PRODUCT, all: true }).catch((e: Error) => e.message);
    expect(declined).toMatch(/declined/);
    expect(declined).not.toMatch(/do not start another withdrawal/);
  });

  it("when a request expires after signatures were handed over, says to wait for the last of them, and never to run the command again at once", async () => {
    const t1 = typed({ sale: false, assets: idle });
    const t2 = typed({ sale: true, assets: stock });
    const later = { ...t2, message: { ...t2.message, expiresAt: expiresAt + 300 } };
    let n = 0;
    const client = api([], {
      positions: () => positions(),
      withdraw: () => withdrawal([batch(0, t1), batch(1, later)]),
      submit: () => (++n === 1 ? withdrawal([{ ...batch(0, t1), state: "completed" }, batch(1, later)]) : { ok: false, status: 410, error: { code: "request_expired", message: "This request has expired.", outcome: "failed" } }),
    });
    const why = await run(client, wallet([], signs), "invest_withdraw", { product: PRODUCT, all: true }).catch((e: Error) => e.message);
    expect(why).toMatch(/request_expired/);
    expect(why).toContain(`until ${new Date((expiresAt + 300) * 1000).toISOString()}`);
    expect(why).not.toMatch(/before the API took the signature: run the command again/);
  });

  describe("a withdrawal that ends after a signature was handed over", () => {
    const t1 = typed({ sale: false, assets: idle });
    const until = new Date(expiresAt * 1000).toISOString();
    const end = async (state: string, o: { late?: boolean } = {}) => {
      const pages: string[] = [];
      const w = { ...wallet([], signs), finish: async (f: unknown) => void pages.push(JSON.stringify(f)) } as OwnerWallet;
      const answer = () => ({ ...withdrawal([{ ...batch(0, t1), state: state === "completed" ? "completed" : "confirming" }]), state });
      let t = NOW;
      const client = api([], { positions: () => positions(), withdraw: () => withdrawal([batch(0, t1)]), submit: () => ((t = o.late ? (expiresAt + 1) * 1000 : NOW), answer()), status: answer });
      const c = buildInvestCommands({ client, wallet: () => w, readAccount: (x) => readAccount(x), now: () => t, sleep: async (ms) => void (t += ms + 1), watchMs: 1, pollMs: 0 });
      return { out: JSON.parse(await c["invest_withdraw"]!.handler({ product: PRODUCT, all: true } as never)), page: pages.join("\n") };
    };

    it.each([["failed", true], ["partial", true], ["cancelled", true], ["processing", false]])("and reads %s says until when it may still be used, in the answer and on the page", async (state, settled) => {
      const { out, page } = await end(state);
      expect(out).toMatchObject({ settled, request: { state } });
      for (const said of [out.warning, page]) {
        expect(said).toContain(until);
        expect(said).toMatch(/do not start another withdrawal before then.*treasury invest balance/s);
      }
    });

    it("says nothing of it when the withdrawal completed", async () => {
      const { out, page } = await end("completed");
      expect(out).toMatchObject({ settled: true, request: { state: "completed" } });
      expect(out.warning).toBeUndefined();
      expect(page).not.toMatch(/another withdrawal/);
    });

    it("once the last signature has expired, says only to read the balance first", async () => {
      const { out } = await end("failed", { late: true });
      expect(out.warning).toMatch(/^Before you start another withdrawal, read `treasury invest balance`/);
      expect(out.warning).not.toMatch(/may still be used/);
    });

    it("never prints a signature, whatever the ending", async () => {
      for (const state of ["completed", "failed"]) {
        const { out } = await end(state);
        expect(out.acted).toEqual([{ stepId: "b0", kind: "sign_typed" }]);
        expect(JSON.stringify(out)).not.toContain("5".repeat(130));
      }
    });
  });

  it("refuses a request that debits another smart account than the positions name", async () => {
    const log: Log = [];
    const client = api(log, { positions: () => positions(STRANGER), withdraw: () => withdrawal([batch(0, typed({ sale: false, assets: idle }))]) });
    await expect(run(client, wallet(log, signs), "invest_withdraw", { product: PRODUCT, all: true })).rejects.toThrow(/your positions name/);
    expect(log.filter((l) => l.startsWith("wallet:"))).toEqual([]);
  });

  it("refuses when the wallet has no position in the portfolio, before a withdrawal is started", async () => {
    const log: Log = [];
    const client = api(log, { positions: () => ({ positions: [] }) });
    await expect(run(client, wallet(log, signs), "invest_withdraw", { product: PRODUCT, all: true })).rejects.toThrow(/no position/);
    expect(log).not.toContain("api:withdraw");
  });
});

describe("the domain type added to an authorization", () => {
  const td = (chainId: number, account: string) => ({
    domain: { name: "Glider Withdrawal Authorization", version: "1", chainId, verifyingContract: account },
    types: { Thing: [{ name: "n", type: "uint256" }] },
    primaryType: "Thing",
    message: { n: 1n },
  });
  const hash = (t: Record<string, unknown>) => hashTypedData(t as unknown as TypedDataDefinition);

  it("binds the signature to the chain and the account, which an empty domain type (what eth_signTypedData_v4 signs when the type is missing) does not", () => {
    const a = td(56, ACCOUNT);
    const b = td(1, STRANGER);
    // The wallet's behaviour, reproduced: with the type missing it signs an empty domain, the same for any chain and account.
    const asWalletWithoutType = (t: Record<string, unknown>) => hash({ ...t, types: { ...(t["types"] as object), EIP712Domain: [] } });
    expect(asWalletWithoutType(a)).toBe(asWalletWithoutType(b));
    // With the type added, the two differ, and the hash is the one the API's own checks compute.
    expect(hash(withDomainType(a))).not.toBe(hash(withDomainType(b)));
    expect(hash(withDomainType(a))).toBe(hash(a));
  });

  it("keeps a domain type already present", () => {
    const t = { ...td(56, ACCOUNT), types: { Thing: [], EIP712Domain: [{ name: "name", type: "string" }] } };
    expect((withDomainType(t)["types"] as Record<string, unknown>)["EIP712Domain"]).toEqual([{ name: "name", type: "string" }]);
  });
});

describe("invest balance and invest request", () => {
  it("reads the positions with the kept token, and opens no page when nothing needs signing", async () => {
    const log: Log = [];
    let opened = 0;
    const client = api(log, { positions: () => ({ positions: [{ product: PRODUCT, kind: "portfolio" }, { product: "v", kind: "vault" }] }) });
    const cmds = buildInvestCommands({
      client,
      now: () => NOW,
      walletDeps: {
        openPage: (async () => {
          opened++;
          throw new Error("no page in this test");
        }) as never,
      },
    });
    const out = JSON.parse(await cmds["invest_balance"]!.handler({} as never));
    expect(out.positions).toEqual([{ product: PRODUCT, kind: "portfolio" }]);
    expect(opened).toBe(0);
  });

  it("reads a request by id or by hash, cancels only by id, and takes exactly one of them", async () => {
    const log: Log = [];
    const client = api(log, {
      status: () => request({ steps: [] as never }),
      status_lookup: (i) => (log.push(`hash:${i.query.txHash}`), request({ steps: [] as never })),
      cancel: () => request({ state: "cancelled", steps: [] as never }),
    });
    const w = wallet(log, signs);
    expect((await run(client, w, "invest_request", { request_id: "req_1" })).request.state).toBe("requires_action");
    expect((await run(client, w, "invest_request", { tx_hash: HASH })).request.requestId).toBe("req_1");
    expect((await run(client, w, "invest_request", { request_id: "req_1", cancel: true })).request.state).toBe("cancelled");
    await expect(run(client, w, "invest_request", {})).rejects.toThrow(/exactly one/);
    await expect(run(client, w, "invest_request", { request_id: "req_1", tx_hash: HASH })).rejects.toThrow(/exactly one/);
    await expect(run(client, w, "invest_request", { tx_hash: HASH, cancel: true })).rejects.toThrow(/needs --request_id/);
    expect(log).toContain(`hash:${HASH}`);
  });

  it("refuses with no connected wallet", async () => {
    rmSync(join(home, "connect-session.json"));
    await expect(run(api([], {}), wallet([], signs), "invest_balance", {})).rejects.toThrow(/no wallet is connected/);
  });
});

describe("where the wallet is asked", () => {
  it("only the flow puts anything to the wallet: every step goes through the request's check first", () => {
    const dir = join(__dirname, "..", "src", "invest");
    const askers = readdirSync(dir).filter((f) => /\.ask\(/.test(readFileSync(join(dir, f), "utf8")));
    expect(askers.sort()).toEqual(["flow.ts"]);
    const flow = readFileSync(join(dir, "flow.ts"), "utf8");
    const driveBody = flow.slice(flow.indexOf("export async function drive"));
    // In `drive`, the check comes before the step is prepared, and the step is prepared before the wallet is asked.
    const check = driveBody.indexOf("o.check(request, signed)");
    const prepare = driveBody.indexOf("o.prepare(request, step)");
    const ask = driveBody.indexOf("deps.wallet.ask(");
    expect(check).toBeGreaterThan(0);
    expect(prepare).toBeGreaterThan(check);
    expect(ask).toBeGreaterThan(prepare);
  });

  it("the sign-in shows facts read from the checked message, and refuses one for another owner", async () => {
    process.env["TREASURY_API_URL"] = `https://${HOST}`;
    const asks: { view: StepView; ask: WalletAsk }[] = [];
    const w = ownerWallet(OWNER, "t", {
      now: () => NOW,
      openPage: (async () => ({ url: "u", opened: true, done: Promise.resolve(), finish: () => undefined, ask: async (view: StepView, ask: WalletAsk) => (asks.push({ view, ask }), { kind: "answered", value: "0xsig" }) })) as never,
    });
    const msg = (owner: string) =>
      ["Tempora sign-in", `Host: ${HOST}`, "Client: treasury-cli", `Owner: ${owner}`, "Nonce: 0123456789abcdef0123456789abcdef", `Issued: ${new Date(NOW).toISOString()}   Expires: ${new Date(NOW + 300_000).toISOString()}`].join("\n");
    expect(await w.signIn(OWNER, msg(OWNER))).toBe("0xsig");
    expect(asks[0]!.view.facts).toContainEqual({ label: "API", value: HOST });
    await expect(w.signIn(OWNER, msg(STRANGER))).rejects.toThrow(/refused/);
    expect(asks).toHaveLength(1);
  });
});
