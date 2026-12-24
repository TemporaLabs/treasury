/**
 * The other tests answer for the API through a stand-in. These run the real `@temporalabs/client` against a `fetch` that
 * gives no answer, so a renamed tool, a renamed call, or a change in the client's own words fails here.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@temporalabs/client";
import { getAddress } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeOwnerToken } from "../src/connect/owner-tokens.js";
import { writeSession } from "../src/connect/session.js";
import { mcpClient } from "../src/earn/api.js";
import { buildCommands } from "../src/earn/commands.js";
import { apiSays, tokenKeyFor } from "../src/invest/api.js";
import { keptTokenWallet, noHttp } from "./fixtures/api.js";

const OWNER = getAddress("0xabcdefabcdefabcdefabcdefabcdefabcdefabcd");
const HASH = `0x${"1".repeat(64)}`;
const NOW = Date.parse("2026-11-14T12:00:00Z");
const path = { id: "p", product: "p", requestId: "r", stepId: "s" };

/** Every API call `src` makes, with the MCP tool and the HTTP route the real client must send for it. */
const CALLS: Record<string, [tool: string, route: string, input: object]> = {
  "products.list": ["products_list", "GET /v1/products", {}],
  "products.get": ["products_get", "GET /v1/products/p", { path }],
  "positions.list": ["positions_list", "GET /v1/positions", {}],
  "accounts.get": ["accounts_get", "GET /v1/accounts/p", { path }],
  "quotes.create": ["quotes_create", "POST /v1/quotes", { body: {} }],
  "deposits.prepare": ["deposits_prepare", "POST /v1/deposits", { body: {} }],
  "withdrawals.prepare": ["withdrawals_prepare", "POST /v1/withdrawals", { body: {} }],
  "requests.get": ["requests_get", "GET /v1/requests/r", { path }],
  "requests.lookup": ["requests_get", "GET /v1/requests", { query: { txHash: HASH } }],
  "requests.cancel": ["requests_cancel", "POST /v1/requests/r/cancel", { path }],
  "requests.steps.submit": ["requests_steps_submit", "POST /v1/requests/r/steps/s", { path, body: { kind: "transaction", txHash: HASH, wallet: null } }],
};

let home: string;
let sent: { method: string; url: URL; body: any }[];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "treasury-real-client-"));
  process.env["TREASURY_CONNECT_HOME"] = home;
  process.env["TREASURY_API_URL"] = "https://api.example";
  writeSession({ account: OWNER, walletType: "external", connectedAtIso: "2026-11-14T11:59:00Z" });
  writeOwnerToken(tokenKeyFor(OWNER), { token: "tok", expiresAtIso: "2026-11-15T00:00:00Z" }, NOW);
  sent = [];
  vi.stubGlobal("fetch", async (url: unknown, init?: { method?: string; body?: unknown }) => {
    sent.push({ method: init?.method ?? "GET", url: new URL(String(url)), body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    throw new TypeError("fetch failed");
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
  delete process.env["TREASURY_CONNECT_HOME"];
  delete process.env["TREASURY_API_URL"];
});

const at = (client: object, name: string) => name.split(".").reduce((o: any, k) => o[k], client) as (i: object, o: object) => Promise<any>;

describe("the real client", () => {
  it("is asked for no call missing from the table", () => {
    const dir = join(import.meta.dirname, "..", "src");
    const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    const groups = "products|positions|accounts|quotes|deposits|withdrawals|requests";
    const used = files.flatMap((f) => [...readFileSync(join(dir, f), "utf8").matchAll(new RegExp(`\\b(?:m|c|cl|mcp|mcp\\(\\)|client)\\.((?:${groups})(?:\\.[a-zA-Z]+)+)\\(`, "g"))].map((m) => m[1]!));
    expect([...new Set(used)].sort()).toEqual(Object.keys(CALLS).sort());
  });

  it.each(Object.entries(CALLS))("%s goes out under the tool and the route the API serves", async (name, [tool, route, input]) => {
    await at(mcpClient(), name)(input, { ownerToken: "tok" });
    expect(sent.map((s) => [s.method, s.url.href, s.body.method, s.body.params.name])).toEqual([["POST", "https://api.example/mcp", "tools/call", tool]]);
    sent = [];
    await at(createClient({ baseUrl: "https://api.example" }), name)(input, { ownerToken: "tok" });
    expect(sent.map((s) => `${s.method} ${s.url.pathname}`)).toEqual([route]);
  });
});

describe("a call that got no answer", () => {
  const AMBIGUOUS = /send it again/;

  it("the client's own line is the one this package rewords", async () => {
    const r = await at(mcpClient(), "requests.steps.submit")(CALLS["requests.steps.submit"]![2], { ownerToken: "tok" });
    expect(r.error.outcome).toBe("unknown");
    expect(r.error.message).toMatch(AMBIGUOUS);
    expect(apiSays(r.error)).toMatch(/^network_error: The requests\.steps\.submit call got no answer\. The API may still have received this call\.$/);
  });

  it("`earn submit` says what is not known, and never to send the transaction again", async () => {
    const c = buildCommands({ mcp: mcpClient(), client: noHttp, wallet: () => keptTokenWallet(), now: () => NOW })["earn_submit"]!;
    const e = (await c.handler(c.inputSchema.parse({ request_id: "r", step_id: "s", tx_hash: HASH }) as never).catch((x: Error) => x)) as Error;
    expect(e.message).toBe(
      `The API did not confirm that it recorded transaction ${HASH} for step s of request r: network_error: The requests.steps.submit call got no answer. The API may still have received this call. ` +
        "Do not send the transaction again: read the request with `treasury earn request --request_id r`",
    );
  });
});
