/**
 * `src/invest/page.ts`: the invest signing page's server side, played the way the browser bundle plays it, with a
 * throwaway key standing in for the owner's wallet. No network beyond this machine's loopback.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { readAsked } from "../src/connect/session.js";
import { openInvestPage, type StepView } from "../src/invest/page.js";

const owner = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const VIEW: StepView = { title: "Sign in", description: "Sign in to the Tempora API.", facts: [{ label: "Host", value: "api.staging.example" }] };
const TYPED = {
  domain: { name: "Example", version: "1", chainId: 56, verifyingContract: "0x1111111111111111111111111111111111111111" as const },
  types: { Thing: [{ name: "n", type: "uint256" }] },
  primaryType: "Thing" as const,
  message: { n: 1n },
};

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

let home: string;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "treasury-invest-page-"));
  process.env["TREASURY_CONNECT_HOME"] = home;
  process.env["TREASURY_CONNECT_PORT"] = String(await freePort());
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  delete process.env["TREASURY_CONNECT_HOME"];
  delete process.env["TREASURY_CONNECT_PORT"];
});

async function open() {
  let url = "";
  const page = await openInvestPage(owner.address, "Invest", { open: (u) => ((url = u), true), ttlMs: 60_000 });
  const u = new URL(url);
  const s = u.searchParams.get("s")!;
  const origin = u.origin;
  return {
    page,
    info: async () => (await fetch(`${origin}/info?s=${s}`)).json() as Promise<Record<string, unknown> & { step?: { index: number; ask: { kind: string } } }>,
    result: async (body: Record<string, unknown>) =>
      fetch(`${origin}/result`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ s, ...body }) }),
  };
}

describe("the invest page", () => {
  it("shows one step at a time and hands back the owner's signature, after checking it is the owner's", async () => {
    const p = await open();
    expect((await p.info()).step).toBeUndefined();
    const asked = p.page.ask(VIEW, { kind: "sign_text", message: "hello" });
    const info = await p.info();
    expect(info).toMatchObject({ mode: "invest", owner: owner.address, chainId: 56, step: { index: 0, view: VIEW, ask: { kind: "sign_text", message: "hello" } } });
    // Another wallet's signature is refused, and the step stays.
    const theirs = await stranger.signMessage({ message: "hello" });
    expect((await p.result({ index: 0, value: theirs })).status).toBe(400);
    expect((await p.info()).step?.index).toBe(0);
    const mine = await owner.signMessage({ message: "hello" });
    expect((await p.result({ index: 0, value: mine })).status).toBe(200);
    expect(await asked).toEqual({ kind: "answered", value: mine });
    expect((await p.info()).step).toBeUndefined();
    p.page.finish({ ok: true, text: "done" });
    await p.page.done;
  });

  it("checks raw bytes as bytes and typed data as typed data", async () => {
    const p = await open();
    const bytes = `0x${"ab".repeat(32)}` as const;
    const a = p.page.ask(VIEW, { kind: "sign_bytes", bytes });
    // A signature over the bytes' text is not a signature over the bytes.
    expect((await p.result({ index: 0, value: await owner.signMessage({ message: bytes }) })).status).toBe(400);
    const raw = await owner.signMessage({ message: { raw: bytes } });
    expect((await p.result({ index: 0, value: raw })).status).toBe(200);
    expect(await a).toEqual({ kind: "answered", value: raw });
    const t = p.page.ask(VIEW, { kind: "sign_typed", typedData: JSON.parse(JSON.stringify(TYPED, (_k, v) => (typeof v === "bigint" ? v.toString() : v))) });
    expect((await p.result({ index: 1, value: await stranger.signTypedData(TYPED) })).status).toBe(400);
    const sig = await owner.signTypedData(TYPED);
    expect((await p.result({ index: 1, value: sig })).status).toBe(200);
    expect(await t).toEqual({ kind: "answered", value: sig });
    p.page.finish({ ok: true, text: "done" });
    await p.page.done;
  });

  it("takes a transaction hash for a send, and refuses a result for a step that is not waiting", async () => {
    const p = await open();
    const s = p.page.ask(VIEW, { kind: "send", to: "0x55d398326f99059fF775485246999027B3197955", data: "0xa9059cbb", value: "0" });
    expect((await p.result({ index: 1, value: `0x${"1".repeat(64)}` })).status).toBe(400);
    expect((await p.result({ index: 0, value: "0x12" })).status).toBe(400);
    const hash = `0x${"2".repeat(64)}`;
    expect((await p.result({ index: 0, value: hash })).status).toBe(200);
    expect(await s).toEqual({ kind: "answered", value: hash });
    p.page.finish({ ok: true, text: "done" });
    await p.page.done;
  });

  describe("a send's ask is kept for the owner", () => {
    const SEND = { kind: "send", to: "0x55d398326f99059fF775485246999027B3197955", data: "0xa9059cbb", value: "0" } as const;
    const hash = `0x${"2".repeat(64)}`;
    const asked = async () => {
      const p = await open();
      const answer = p.page.ask(VIEW, SEND).catch((e: Error) => e);
      expect((await p.result({ ask: 0, tab: "a" })).status).toBe(200);
      expect(readAsked(owner.address)).toMatchObject({ where: "BNB Chain" });
      expect((await p.result({ ask: 0, tab: "b" })).status).toBe(409);
      return { p, answer };
    };

    it.each<[string, object]>([
      ["its hash", { index: 0, value: hash }],
      ["a hash the page could not hand over", { rejected: true, reason: "lost", index: 0, hash, tab: "a" }],
    ])("until %s is on record", async (_n, body) => {
      const { p, answer } = await asked();
      await p.result(body);
      expect(await answer).toMatchObject({ kind: expect.stringMatching(/^(answered|sent_unrecorded)$/) });
      expect(readAsked(owner.address)).toBeUndefined();
    });

    it.each<[string, object]>([
      ["no hash", {}],
      ["a hash that is not one", { index: 0, hash: "0x1234" }],
    ])("past an end with %s, which says it may have been sent", async (_n, more) => {
      const { p, answer } = await asked();
      await p.result({ rejected: true, reason: `${"x".repeat(290)}`, tab: "a", ...more });
      expect(String(await answer)).toMatch(/may have been sent.*do not start another deposit, withdrawal or plan/);
      expect(readAsked(owner.address)).toMatchObject({ where: "BNB Chain" });
    });
  });

  it("a decline in the browser fails the waiting step and ends the page", async () => {
    const p = await open();
    const a = expect(p.page.ask(VIEW, { kind: "sign_text", message: "hello" })).rejects.toThrow(/cancelled by the owner/);
    await p.result({ rejected: true, reason: "cancelled by the owner" });
    await a;
    expect(await p.page.done).toEqual({ ok: false, reason: "cancelled by the owner" });
  });

  it("a transaction the wallet sent but the page could not record comes back as sent, with its hash, never as a decline", async () => {
    const p = await open();
    const s = p.page.ask(VIEW, { kind: "send", to: "0x55d398326f99059fF775485246999027B3197955", data: "0xa9059cbb", value: "0" });
    const hash = `0x${"3".repeat(64)}`;
    await p.result({ rejected: true, reason: "the result could not be posted", hash, index: 0 });
    expect(await s).toEqual({ kind: "sent_unrecorded", hash, reason: "the result could not be posted" });
  });

  it.each([
    ["a signature step", { kind: "sign_text", message: "hello" }, `0x${"3".repeat(64)}`],
    ["a send whose reported hash is malformed", { kind: "send", to: "0x55d398326f99059fF775485246999027B3197955", data: "0xa9059cbb", value: "0" }, "0x1234"],
  ] as const)("a decline that reports a hash is still a decline for %s", async (_n, ask, hash) => {
    const p = await open();
    const a = expect(p.page.ask(VIEW, ask)).rejects.toThrow(/declined/);
    await p.result({ rejected: true, reason: "declined", hash, index: 0 });
    await a;
  });

  it("a report about another step than the waiting one does not answer the waiting one", async () => {
    const p = await open();
    const s = expect(p.page.ask(VIEW, { kind: "send", to: "0x55d398326f99059fF775485246999027B3197955", data: "0xa9059cbb", value: "0" })).rejects.toThrow(/another step/);
    await p.result({ rejected: true, reason: "stale tab", hash: `0x${"4".repeat(64)}`, index: 7 });
    await s;
  });

  it("a step asked after the page has ended is refused at once, whatever ended it", async () => {
    // A Cancel between two steps: no step is waiting, so the decline answers nothing, and the page ends.
    const p = await open();
    expect((await p.result({ rejected: true, reason: "cancelled in the browser" })).status).toBe(200);
    expect(await p.page.done).toEqual({ ok: false, reason: "cancelled in the browser" });
    const hung = Symbol("hung");
    const asked = p.page.ask(VIEW, { kind: "sign_text", message: "hello" }).then(
      () => "answered",
      (e: Error) => e.message,
    );
    const outcome = await Promise.race([asked, new Promise((r) => setTimeout(() => r(hung), 1000))]);
    expect(outcome).not.toBe(hung);
    expect(outcome).toMatch(/cancelled in the browser/);
  });

  it("tells the page how it ended before it closes", async () => {
    const p = await open();
    p.page.finish({ ok: false, reason: "the API refused the deposit" });
    expect((await p.info())["ending"]).toEqual({ ok: false, text: "the API refused the deposit" });
    expect(await p.page.done).toEqual({ ok: false, reason: "the API refused the deposit" });
  });
});
