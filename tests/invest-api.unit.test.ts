/**
 * `src/invest/api.ts` and `invest products`, against a stand-in client: no network, no wallet.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAddress } from "viem";
import type { Client } from "@temporalabs/client";
import { apiHost, apiUrl, asOwner, tokenKeyFor } from "../src/invest/api.js";
import { buildInvestCommands } from "../src/invest/commands.js";
import { run } from "../src/cli.js";
import { clearOwnerTokens, readOwnerToken, readSignInWait, writeSignInWait } from "../src/connect/owner-tokens.js";

const OWNER = getAddress("0x52908400098527886e0f7030069857d2e4169ee7");
const NOW = Date.parse("2026-11-14T00:00:00.000Z");
const HOST = "api.staging.example";
const iso = (ms: number) => new Date(ms).toISOString();
const message = (o: { host?: string; owner?: string; client?: string } = {}) =>
  [
    "Tempora sign-in",
    `Host: ${o.host ?? HOST}`,
    `Client: ${o.client ?? "treasury-cli"}`,
    `Owner: ${o.owner ?? OWNER}`,
    "Nonce: 0123456789abcdef0123456789abcdef",
    `Issued: ${iso(NOW)}   Expires: ${iso(NOW + 300_000)}`,
  ].join("\n");

type Calls = { challenges: number; verifies: { audience?: string }[]; positions: string[] };

/** A stand-in for the client: answers sign-in and `positions`, refusing a token it did not issue. */
function stub(o: { message?: string; issued?: string[] } = {}) {
  const calls: Calls = { challenges: 0, verifies: [], positions: [] };
  const issued = [...(o.issued ?? ["tok-1", "tok-2"])];
  const valid = new Set<string>();
  const client = {
    sign_in_challenge: async () => {
      calls.challenges += 1;
      return { ok: true, status: 200, body: { message: o.message ?? message(), nonce: "n", expiresAt: iso(NOW + 300_000) } };
    },
    sign_in_verify: async (input: { body: { audience?: string } }) => {
      calls.verifies.push({ audience: input.body.audience });
      const token = issued.shift()!;
      valid.add(token);
      return { ok: true, status: 200, body: { token, tokenType: "Bearer", expiresAt: iso(NOW + 12 * 3_600_000) } };
    },
    positions: async (_i: unknown, opts: { ownerToken?: string }) => {
      calls.positions.push(opts.ownerToken ?? "");
      return valid.has(opts.ownerToken ?? "")
        ? { ok: true, status: 200, body: { positions: [] } }
        : { ok: false, status: 401, error: { code: "wallet_proof_required", message: "Sign in with your wallet again.", outcome: "failed" } };
    },
  } as unknown as Client;
  return { client, calls, valid };
}

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "treasury-invest-"));
  process.env["TREASURY_CONNECT_HOME"] = home;
  process.env["TREASURY_API_URL"] = `https://${HOST}`;
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  delete process.env["TREASURY_CONNECT_HOME"];
  delete process.env["TREASURY_API_URL"];
});

describe("the API address", () => {
  it("is the pinned one unless TREASURY_API_URL names another, and the sign-in host follows it", () => {
    delete process.env["TREASURY_API_URL"];
    expect(apiUrl()).toBe("https://api.temporalabs.com");
    expect(apiHost()).toBe("api.temporalabs.com");
    process.env["TREASURY_API_URL"] = `https://${HOST}`;
    expect(apiHost()).toBe(HOST);
  });
});

describe("an owner call", () => {
  const signer = (signed: string[]) => async (_owner: string, m: string) => {
    signed.push(m);
    return "0xsig";
  };
  const positions = (c: Client, t: string) => c.positions({}, { ownerToken: t });

  it("signs in when no token is kept, asks for a token good on both doors, keeps it, and reuses it next time", async () => {
    const { client, calls } = stub();
    const signed: string[] = [];
    expect((await asOwner(OWNER, signer(signed), positions, { client, now: () => NOW })).ok).toBe(true);
    expect(signed).toHaveLength(1);
    expect(calls.verifies).toEqual([{ audience: "both" }]);
    expect(readOwnerToken(tokenKeyFor(OWNER), NOW)).toBe("tok-1");
    expect((await asOwner(OWNER, signer(signed), positions, { client, now: () => NOW })).ok).toBe(true);
    expect(signed).toHaveLength(1);
    expect(calls.positions).toEqual(["tok-1", "tok-1"]);
  });

  it("signs in once more when the API refuses the kept token, and keeps the new one", async () => {
    const first = stub();
    await asOwner(OWNER, signer([]), positions, { client: first.client, now: () => NOW });
    const second = stub({ issued: ["tok-9"] }); // a server that no longer knows tok-1
    const signed: string[] = [];
    expect((await asOwner(OWNER, signer(signed), positions, { client: second.client, now: () => NOW })).ok).toBe(true);
    expect(second.calls.positions).toEqual(["tok-1", "tok-9"]);
    expect(signed).toHaveLength(1);
    expect(readOwnerToken(tokenKeyFor(OWNER), NOW)).toBe("tok-9");
  });

  it("forgets a token the API refused, even when signing in again does not complete", async () => {
    await asOwner(OWNER, signer([]), positions, { client: stub().client, now: () => NOW });
    expect(readOwnerToken(tokenKeyFor(OWNER), NOW)).toBe("tok-1");
    // A server that no longer knows tok-1, whose new sign-in message names another host: nothing is signed.
    const { client } = stub({ message: message({ host: "api.example.com" }) });
    const r = await asOwner(OWNER, signer([]), positions, { client, now: () => NOW });
    expect(r).toMatchObject({ ok: false, error: { code: "challenge_refused" } });
    expect(readOwnerToken(tokenKeyFor(OWNER), NOW)).toBeUndefined();
  });

  it.each([
    ["another host", message({ host: "api.example.com" })],
    ["another owner", message({ owner: "0x0000000000000000000000000000000000000001" })],
    ["another client", message({ client: "acme" })],
  ])("never asks the wallet to sign a sign-in message naming %s", async (_n, m) => {
    const { client, calls } = stub({ message: m });
    const signed: string[] = [];
    const r = await asOwner(OWNER, signer(signed), positions, { client, now: () => NOW });
    expect(r).toMatchObject({ ok: false, error: { code: "challenge_refused" } });
    expect(signed).toEqual([]);
    expect(calls.verifies).toEqual([]);
    expect(readOwnerToken(tokenKeyFor(OWNER), NOW)).toBeUndefined();
  });
});

describe("a sign-in the API refuses as rate limited", () => {
  const signer = async () => "0xsig";
  const positions = (c: Client, t: string) => c.positions({}, { ownerToken: t });
  const limited = (status: number, code: string, retryAfter?: number) => {
    const s = stub();
    let asked = 0;
    (s.client as unknown as Record<string, unknown>)["sign_in_challenge"] = async () => {
      asked += 1;
      return { ok: false, status, error: { code, message: "Too many calls.", outcome: "failed" }, ...(retryAfter !== undefined && { retryAfter }) };
    };
    return { client: s.client, asked: () => asked };
  };

  it.each([
    ["the API's rate_limited", 429, "rate_limited"],
    ["a bare 429", 429, "unreadable_answer"],
  ])("is not sent again until its retryAfter has passed (%s)", async (_n, status, code) => {
    const first = limited(status, code, 60);
    expect(await asOwner(OWNER, signer, positions, { client: first.client, now: () => NOW })).toMatchObject({ ok: false, error: { code }, retryAfter: 60 });

    // The next command, 20 s later, calls nothing and says how long is left.
    const second = stub();
    const r = await asOwner(OWNER, signer, positions, { client: second.client, now: () => NOW + 20_000 });
    expect(r).toMatchObject({ ok: false, error: { code: "rate_limited", outcome: "failed" }, retryAfter: 40 });
    expect(second.calls.challenges).toBe(0);

    // Once it has passed, the sign-in goes out.
    expect((await asOwner(OWNER, signer, positions, { client: second.client, now: () => NOW + 60_000 })).ok).toBe(true);
    expect(second.calls.challenges).toBe(1);
  });

  it("holds every owner on that host, since the limit is not one wallet's, and no other host", async () => {
    await asOwner(OWNER, signer, positions, { client: limited(429, "rate_limited", 60).client, now: () => NOW });
    const other = getAddress("0x0000000000000000000000000000000000000001");
    const same = stub({ message: message({ owner: other }) });
    expect(await asOwner(other, signer, positions, { client: same.client, now: () => NOW })).toMatchObject({ ok: false, error: { code: "rate_limited" } });
    expect(same.calls.challenges).toBe(0);
    process.env["TREASURY_API_URL"] = "https://api.other.example";
    const elsewhere = stub({ message: message({ host: "api.other.example" }) });
    expect((await asOwner(OWNER, signer, positions, { client: elsewhere.client, now: () => NOW })).ok).toBe(true);
  });

  it("still lets a kept token be used while the wait runs", async () => {
    const good = stub();
    await asOwner(OWNER, signer, positions, { client: good.client, now: () => NOW });
    writeSignInWait(HOST, 60, NOW);
    expect((await asOwner(OWNER, signer, positions, { client: good.client, now: () => NOW })).ok).toBe(true);
    expect(good.calls.challenges).toBe(1);
    expect(readSignInWait(HOST, NOW)).toBe(60);
  });

  it.each([
    ["no retryAfter", 429, "rate_limited", undefined],
    ["another refusal that carries one", 503, "upstream_unavailable", 60],
  ])("keeps no wait for %s", async (_n, status, code, retryAfter) => {
    await asOwner(OWNER, signer, positions, { client: limited(status, code, retryAfter).client, now: () => NOW });
    expect(readSignInWait(HOST, NOW)).toBeUndefined();
  });

  it("keeps the wait through a disconnect, which forgets every token", async () => {
    await asOwner(OWNER, signer, positions, { client: stub().client, now: () => NOW });
    writeSignInWait(HOST, 60, NOW);
    expect(clearOwnerTokens(NOW)).toBe(true);
    expect(readOwnerToken(tokenKeyFor(OWNER), NOW)).toBeUndefined();
    expect(readSignInWait(HOST, NOW)).toBe(60);
    expect(clearOwnerTokens(NOW)).toBe(false);
  });
});

describe("invest products", () => {
  it("lists only the portfolios, with what the API says about each", async () => {
    const product = (id: string, kind: string) => ({ id, kind, name: id, status: "live", chains: ["eip155:56"], tokens: ["USDT"], minimum: { firstDepositUsd: "100", topUpUsd: "50" }, amountForms: { deposit: ["assets"], withdraw: ["all"] }, steps: { deposit: ["send_transaction"], withdraw: ["sign_typed_data+"] } });
    const client = { products: async () => ({ ok: true, status: 200, body: { products: [product("sg-1", "portfolio"), product("vault-1", "vault")] } }) } as unknown as Client;
    const out = JSON.parse(await buildInvestCommands({ client })["invest_products"]!.handler({} as never));
    expect(out.api).toBe(`https://${HOST}`);
    expect(out.portfolios.map((p: { id: string }) => p.id)).toEqual(["sg-1"]);
    expect(out.portfolios[0].minimum).toEqual({ firstDepositUsd: "100", topUpUsd: "50" });
  });

  it("reports an API refusal as an error, never as an empty list", async () => {
    const client = { products: async () => ({ ok: false, status: 503, error: { code: "upstream_unavailable", message: "down", outcome: "failed" }, retryAfter: 5 }) } as unknown as Client;
    await expect(buildInvestCommands({ client })["invest_products"]!.handler({} as never)).rejects.toThrow(/upstream_unavailable.*Try again in 5 s/);
  });
});

describe("invest withdraw on the command line", () => {
  it("`--all` is a switch: given bare, it reaches the command as true", async () => {
    const help = JSON.parse((await run(["invest", "--help"])).stdout!) as { commands: { tool: string; flags: { flag: string; type: string; takesValue?: boolean }[] }[] };
    const all = help.commands.find((c) => c.tool === "invest_withdraw")!.flags.find((f) => f.flag === "--all");
    expect(all).toMatchObject({ type: "boolean", takesValue: false });
    // The connect home is empty: the call parses, reaches the command, and stops at the missing wallet, before any API call.
    const r = await run(["invest", "withdraw", "--product", "smart-growth-20-beta", "--all"]);
    expect(r.code).toBe(1);
    expect((JSON.parse(r.stderr!) as { error: string }).error).toMatch(/^no wallet is connected/);
    const valued = await run(["invest", "withdraw", "--product", "smart-growth-20-beta", "--all", "true"]);
    expect((JSON.parse(valued.stderr!) as { error: string }).error).toMatch(/--all is a switch: give it for true, leave it out for false/);
  });
});
