/**
 * A vault the Tempora API does not list now (parked, or its status unread): its lookup answers 404 while the API still
 * prepares a withdrawal from it. A holder can leave it through every withdrawal command, held to the registry's own row
 * and to every check a listed vault's steps pass; nothing else treats it as a vault.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpClient } from "@temporalabs/client/mcp";
import { encodeFunctionData, getAddress, type Address, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { erc4626Abi } from "../src/abi/erc4626.js";
import { buildConnectCommands, type ConnectDeps } from "../src/connect/commands.js";
import { writeOwnerToken } from "../src/connect/owner-tokens.js";
import { writeSession } from "../src/connect/session.js";
import { buildCommands } from "../src/earn/commands.js";
import { tokenKeyFor } from "../src/invest/api.js";
import { defaultVault, listVaults } from "../src/registry.js";
import { keptTokenWallet, noHttp, standInApi, type StandIn } from "./fixtures/api.js";
import { asDotted } from "./fixtures/dotted.js";

const ACCOUNT = getAddress("0xabcdefabcdefabcdefabcdefabcdefabcdefabcd");
const STRANGER = getAddress("0x9999999999999999999999999999999999999999");
const listed = defaultVault();
const parked = listVaults().find((v) => v.chainId !== listed.chainId && v.depositOpen.open)!;
const caip10 = `eip155:${parked.chainId}:${parked.address}`;
const H = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const NOTE = /does not list .* now: it is parked, or its status could not be read\. It takes no deposits\. A withdrawal is still possible/;

let home: string;
let clock: Date;
let opened: string[];
let api: StandIn;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "treasury-unlisted-"));
  process.env["TREASURY_CONNECT_HOME"] = home;
  process.env["TREASURY_CONNECT_PORT"] = String(
    await new Promise<number>((resolve) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    }),
  );
  clock = new Date("2026-11-14T12:00:00Z");
  opened = [];
  api = standInApi({ owner: ACCOUNT, unlisted: [parked.symbol] });
  writeSession({ account: ACCOUNT, walletType: "external", connectedAtIso: "2026-11-14T11:59:00Z" });
  writeOwnerToken(tokenKeyFor(ACCOUNT), { token: "tok", expiresAtIso: "2026-11-15T00:00:00Z" }, clock.getTime());
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  delete process.env["TREASURY_CONNECT_HOME"];
  delete process.env["TREASURY_CONNECT_PORT"];
});

const earn = async (name: string, args: Record<string, unknown>, mcp: McpClient = api.mcp) => {
  const c = buildCommands({ mcp, client: noHttp, wallet: () => keptTokenWallet(), now: () => clock.getTime() })[name]!;
  return JSON.parse(await c.handler(c.inputSchema.parse(args) as never)) as Record<string, any>;
};
const connectDeps = (): ConnectDeps => ({ open: (u) => (opened.push(u), true), mcp: api.mcp, apiClient: noHttp, wallet: () => keptTokenWallet(), ttlMs: 3_000, legMinMs: 0, pollMs: 1, sleep: async () => undefined, now: () => clock });
const connect = async (name: string, args: Record<string, unknown>) => {
  const c = buildConnectCommands(connectDeps())[name]!;
  return JSON.parse(await c.handler(c.inputSchema.parse(args) as never)) as Record<string, any>;
};
const page = async (before = 0) => {
  for (let i = 0; i < 300 && opened.length <= before; i++) await new Promise((r) => setTimeout(r, 10));
  const u = new URL(opened.at(-1)!);
  const s = u.searchParams.get("s")!;
  return {
    info: async () => (await (await fetch(`${u.origin}/info?s=${s}`)).json()) as Record<string, any>,
    post: async (body: Record<string, unknown>) =>
      (await (await fetch(`${u.origin}/result`, { method: "POST", headers: { "content-type": "application/json", origin: u.origin }, body: JSON.stringify({ s, ...body }) })).json()) as Record<string, any>,
  };
};

describe("a withdrawal from a vault the API does not list", () => {
  it.each([
    ["its ticker", { vault: parked.symbol }],
    ["its address", { vault: parked.address }],
    ["its address in lower case, with its chain", { vault: parked.address.toLowerCase(), chain: "arbitrum" }],
    ["its CAIP-10 id", { vault: caip10 }],
  ])("is prepared, unsigned, by %s, and says the vault is not listed", async (_n, args) => {
    const r = await earn("earn_prepare_withdraw", { ...args, all: true });
    expect(r).toMatchObject({ requires_signature: true, status: "unsigned", chain: "arbitrum", chainId: parked.chainId, vault: parked.address, ticker: parked.symbol, account: ACCOUNT });
    expect(r["note"]).toMatch(NOTE);
    expect(r["steps"]).toHaveLength(1);
    expect(r["steps"][0]).toMatchObject({ to: parked.address, function: "redeem(uint256 shares, address receiver, address owner)", args: { receiver: ACCOUNT, owner: ACCOUNT } });
    expect(api.log).toContain("withdraw");
  });

  it("asks the API by the registry's own contract, and turns an amount into raw units by the registry's decimals", async () => {
    let asked: any;
    const mcp = asDotted<McpClient>(new Proxy(api.flat, { get: (t, n: string) => async (i: any, o: any) => ((asked = n === "withdraw" ? i.body : asked), (t as any)[n](i, o)) }));
    await earn("earn_prepare_withdraw", { vault: parked.symbol, amount_usdc: "1.5" }, mcp);
    expect(asked).toMatchObject({ product: caip10, amount: { kind: "assets", raw: "1500000" } });
  });

  const redeem = (receiver: Address, owner: Address) => encodeFunctionData({ abi: erc4626Abi, functionName: "redeem", args: [5n, receiver, owner] });
  it.each([
    ["pays another account", { data: redeem(STRANGER, ACCOUNT) }],
    ["takes another account's shares", { data: redeem(ACCOUNT, STRANGER) }],
    ["calls another contract", { to: listed.address }],
    ["carries value", { value: "1" }],
  ])("is refused when the step %s", async (_n, bad) => {
    api.bend = (r) => {
      Object.assign((r.steps[0] as any).payload, bad);
      return r;
    };
    await expect(earn("earn_prepare_withdraw", { vault: parked.symbol, all: true })).rejects.toThrow(/Nothing from request req_1 is handed out to sign/);
  });

  it("is refused when the step is on another chain", async () => {
    api.bend = (r) => (Object.assign(r.steps[0]!, { chainId: `eip155:${listed.chainId}` }), r);
    await expect(earn("earn_prepare_withdraw", { vault: parked.symbol, all: true })).rejects.toThrow(/Nothing from request req_1 is handed out to sign/);
  });

  it("is read again and submitted, checked against the same row", async () => {
    await earn("earn_prepare_withdraw", { vault: parked.symbol, all: true });
    const read = await earn("earn_request", { request_id: "req_1" });
    expect(read).toMatchObject({ checked: true, vault: parked.address, ticker: parked.symbol });
    expect(read["note"]).toMatch(NOTE);
    expect(await earn("earn_submit", { request_id: "req_1", step_id: "s1", tx_hash: H(1) })).toMatchObject({ state: "completed", vault: parked.address });
    // Read again, a step that pays someone else is refused, as when it was prepared.
    await earn("earn_prepare_withdraw", { vault: parked.symbol, all: true });
    api.bend = (r) => (Object.assign((r.steps[0] as any).payload, { data: redeem(STRANGER, ACCOUNT) }), r);
    await expect(earn("earn_request", { request_id: "req_2" })).rejects.toThrow(/Nothing from request req_2 is handed out to sign/);
  });

  it("a request read again for a contract that is no registry vault shows nothing to send", async () => {
    await earn("earn_prepare_withdraw", { vault: parked.symbol, all: true });
    api.bend = (r) => (Object.assign((r.steps[0] as any).payload, { to: STRANGER }), r);
    expect(await earn("earn_request", { request_id: "req_1" })).toMatchObject({ checked: false, vault: null });
  });

  it("a request read again whose step calls a vault the API does list shows nothing to send", async () => {
    await earn("earn_prepare_withdraw", { vault: parked.symbol, all: true });
    api.bend = (r) => (Object.assign(r.steps[0]!, { chainId: `eip155:${listed.chainId}` }), Object.assign((r.steps[0] as any).payload, { to: listed.address }), r);
    expect(await earn("earn_request", { request_id: "req_1" })).toMatchObject({ checked: false, vault: null });
  });

  it("runs through `connect withdraw`: the acknowledgement says so, then the page and its one step", async () => {
    const args = { receiver: ACCOUNT, vault: parked.symbol, all: true };
    const first = await connect("connect_withdraw", args);
    expect(first["status"]).toBe("needs_acknowledgement");
    expect(first["acknowledgement"]).toMatch(NOTE);
    const run = connect("connect_withdraw", { ...args, ack: first["ack"] });
    const p = await page();
    expect((await p.info())["calls"]).toMatchObject([{ kind: "redeem", to: parked.address }]);
    expect((await p.post({ index: 0, hash: H(1) }))["finished"]).toBe(true);
    expect(await run).toMatchObject({ status: "completed" });
  });

  it("runs as a leg of a plan", async () => {
    const made = await connect("connect_plan", { legs: `withdraw ${parked.symbol} all` });
    expect(made["status"]).toBe("needs_acknowledgement");
    expect(made["acknowledgement"]).toContain("does not list");
    await connect("connect_plan", { legs: `withdraw ${parked.symbol} all`, ack: made["ack"] });
    const run = connect("connect_plan", { run: true });
    const p = await page();
    await p.post({ start: 1 });
    expect(await p.post({ index: 0, hash: H(1) })).toMatchObject({ ok: true });
    expect(JSON.stringify(await run)).toContain(H(1));
  });
});

describe("nothing else treats it as a vault", () => {
  const still = /does not list tlCashPlus\w+ now: .* takes no deposits\. A withdrawal is still possible: `treasury earn quote --direction withdraw --vault tlCashPlus\w+ --chain arbitrum`/;
  it.each([
    ["earn_prepare_deposit", { amount_usdc: "1", terms_sha256: `0x${"0".repeat(64)}` }],
    ["earn_quote", { direction: "deposit", amount_usdc: "1" }],
    ["earn_terms", {}],
    ["earn_status", { account: ACCOUNT }],
    ["earn_balance", {}],
  ])("%s refuses it, and names the way out", async (name, args) => {
    await expect(earn(name, { vault: parked.symbol, ...args })).rejects.toThrow(still);
    expect(api.log).not.toContain("deposit");
  });

  it("`connect deposit` and a plan's deposit leg refuse it", async () => {
    await expect(connect("connect_deposit", { receiver: ACCOUNT, vault: parked.symbol, amount_usdc: "1" })).rejects.toThrow(still);
    await expect(connect("connect_plan", { legs: `deposit ${parked.symbol} 1` })).rejects.toThrow(still);
    expect(opened).toEqual([]);
  });

  it("a plan's deposit leg made while the vault was listed is refused when the plan runs after it is parked", async () => {
    api = standInApi({ owner: ACCOUNT });
    const legs = `deposit ${parked.symbol} 1`;
    const made = await connect("connect_plan", { legs });
    await connect("connect_plan", { legs, ack: made["ack"] });
    api = standInApi({ owner: ACCOUNT, unlisted: [parked.symbol] });
    await expect(connect("connect_plan", { run: true })).rejects.toThrow(/no vault the Tempora API lists has the address/);
    expect(opened).toEqual([]);
    expect(api.log).not.toContain("deposit");
  });

  it("a deposit request read again for it shows nothing to send", async () => {
    await earn("earn_prepare_withdraw", { vault: parked.symbol, all: true });
    api.bend = (r) => (Object.assign(r, { action: "deposit" }), r);
    expect(await earn("earn_request", { request_id: "req_1" })).toMatchObject({ checked: false, vault: null });
  });

  it("a withdrawal is refused from a vault with no registry row, on the wrong chain, or when the lookup fails another way", async () => {
    await expect(earn("earn_prepare_withdraw", { vault: STRANGER, all: true })).rejects.toThrow(/the Tempora API knows no vault/);
    await expect(earn("earn_prepare_withdraw", { vault: parked.symbol, chain: "base", all: true })).rejects.toThrow(/the Tempora API knows no vault/);
    const down = asDotted<McpClient>(
      new Proxy(api.flat, { get: (t, n: string) => (n === "product" ? async () => ({ ok: false, status: 503, error: { code: "unavailable", message: "down", outcome: "failed" } }) : (t as any)[n]) }),
    );
    await expect(earn("earn_prepare_withdraw", { vault: parked.symbol, all: true }, down)).rejects.toThrow(/could not be read from the Tempora API/);
    expect(api.log).not.toContain("withdraw");
  });

  it("a listed vault carries no such note", async () => {
    expect(await earn("earn_prepare_withdraw", { vault: listed.symbol, all: true })).not.toHaveProperty("note");
  });
});
