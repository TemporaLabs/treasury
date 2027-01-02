import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { getAddress, type Hex } from "viem";
import { buildConnectCommands, type ConnectDeps } from "../src/connect/commands.js";
import { clearSession, pendingAckPath, planPath, readAsked, readPlan, writeSession, writeSolanaSession } from "../src/connect/session.js";
import { PLAN_MAX_LEGS, PLAN_TTL_MS, operatorWarning } from "../src/connect/ack.js";
import { DISCLOSURES } from "../src/disclosures.js";
import { defaultVault, listSolanaVaults, listVaults } from "../src/registry.js";
import { getBase58Decoder } from "@solana/kit";
import { associatedTokenAccount } from "../src/solana/kvault.js";
import { writeOwnerToken } from "../src/connect/owner-tokens.js";
import { tokenKeyFor } from "../src/invest/api.js";
import { EXTRA_TO, keptTokenWallet, noHttp, standInApi, type StandIn } from "./fixtures/api.js";
import { asDotted } from "./fixtures/dotted.js";
import type { McpClient } from "@temporalabs/client/mcp";

/**
 * `connect plan` (#155): one acknowledgement for several deposits and withdrawals, then each leg run in order
 * through the same page and gate as a single acknowledgement. Offline: the tests play the page over its HTTP
 * protocol and stub the chain reads, as `connect.unit.test.ts` does.
 */

const ACCOUNT = getAddress("0xabcdefabcdefabcdefabcdefabcdefabcdefabcd");
const SOL_ACCOUNT = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const vault = defaultVault();
const other = listVaults().find((v) => v.chainId !== vault.chainId && v.depositOpen.open)!;
const sol = listSolanaVaults()[0]!;

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });

let home: string;
let clock: Date;
let opened: string[];
/** What `balanceOf` returns for an account's vault shares (an EVM `withdraw … all` leg reads it). */
let shares: bigint;
/** The Solana share account's raw balance (a Solana `withdraw … all` leg reads it). */
let solShares: bigint;
/** The Tempora API, for the EVM legs: its products mirror the registry's EVM rows. */
let api: StandIn;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "treasury-plan-"));
  process.env["TREASURY_CONNECT_HOME"] = home;
  process.env["TREASURY_CONNECT_PORT"] = String(await freePort());
  clock = new Date("2026-10-13T12:00:00Z");
  opened = [];
  shares = 5n * 10n ** BigInt(other.shareDecimals);
  solShares = 3_000_000n;
  api = standInApi({ owner: ACCOUNT, shares: () => shares });
  writeSession({ account: ACCOUNT, walletType: "external", connectedAtIso: "2026-10-13T11:59:00Z" });
  writeOwnerToken(tokenKeyFor(ACCOUNT), { token: "tok", expiresAtIso: "2026-10-14T00:00:00Z" }, clock.getTime());
  writeFileSync(join(home, "connect-session-solana.json"), JSON.stringify({ account: SOL_ACCOUNT, walletType: "external", connectedAtIso: "2026-10-13T11:59:00Z" }));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  delete process.env["TREASURY_CONNECT_HOME"];
  delete process.env["TREASURY_CONNECT_PORT"];
});

const tokenAccount = (amount: bigint) => {
  const b = Buffer.alloc(165);
  b.writeBigUInt64LE(amount, 64);
  return [b.toString("base64"), "base64"];
};
const deps = (over: Partial<ConnectDeps> = {}): ConnectDeps => ({
  open: (u) => (opened.push(u), true),
  solanaRpc: { getAccountInfo: () => ({ send: async () => ({ value: { data: tokenAccount(solShares) } }) }) } as never,
  ttlMs: 150,
  verifyOpts: { attempts: 1, delayMs: 1 },
  now: () => clock,
  mcp: api.mcp,
  apiClient: noHttp,
  wallet: () => keptTokenWallet(),
  pollMs: 1,
  sleep: async () => undefined,
  ...over,
});
const cmd = async (name: string, args: Record<string, unknown>, d: ConnectDeps = deps()) => {
  const c = buildConnectCommands(d)[name]!;
  return JSON.parse(await c.handler(c.inputSchema.parse(args) as never)) as Record<string, unknown>;
};
const plan = (args: Record<string, unknown>, d?: ConnectDeps) => cmd("connect_plan", args, d);

/** The stand-in API, with one tool held at a gate: how a test catches the flow mid-call. */
const gatedApi = (hold: (name: string, input: any) => boolean, gate: Promise<void>, onHold?: () => void) =>
  asDotted<McpClient>(
    new Proxy(api.flat, {
      get: (t, name: string) => async (input: any, opts: any) => {
        if (hold(name, input)) {
          onHold?.();
          await gate;
        }
        return (t as any)[name](input, opts);
      },
    }),
  );

/** Runs a leg's command, as `connect plan` gave it, through the command it names. */
const runLeg = async (command: string, d?: ConnectDeps) => {
  const t = command.split(" ");
  const args: Record<string, unknown> = {};
  for (let i = 2; i < t.length; i++) {
    const flag = t[i]!.replace(/^--/, "");
    if (flag === "all") args["all"] = true;
    else args[flag] = flag === "leg" ? Number(t[++i]) : t[++i];
  }
  return cmd(`connect_${t[1]}`, args, d);
};

/** Plays the confirm page: waits for a page beyond the `before` already opened, then reports each hash in order. */
async function play(hashes: Hex[], before = 0) {
  for (let i = 0; i < 100 && opened.length <= before; i++) await new Promise((r) => setTimeout(r, 10));
  const u = new URL(opened.at(-1)!);
  for (const [index, hash] of hashes.entries()) {
    await fetch(`${u.origin}/result`, { method: "POST", headers: { "content-type": "application/json", origin: u.origin }, body: JSON.stringify({ s: u.searchParams.get("s"), index, hash }) });
  }
}

const LEGS = `deposit ${vault.symbol} 1; withdraw ${other.symbol} all; deposit ${sol.symbol} 2.5`;

describe("connect plan without --ack: one acknowledgement for every leg, and nothing opens", () => {
  it("names every leg in order, the totals, each warning once, the disclosures once, and the closing question", async () => {
    const r = await plan({ legs: LEGS });
    expect(r["status"]).toBe("needs_acknowledgement");
    expect(r["opened"]).toBe(false);
    expect(opened).toEqual([]);
    expect(r["ack"]).toMatch(/^[0-9a-f]{8}$/);
    expect(r["expiresAtIso"]).toBe(new Date(clock.getTime() + PLAN_TTL_MS).toISOString());
    const text = String(r["acknowledgement"]);
    const i1 = text.indexOf(`1. Deposit: 1 ${vault.asset.symbol}`);
    const i2 = text.indexOf(`2. Withdraw: your whole position in ${other.symbol}`);
    const i3 = text.indexOf(`3. Deposit: 2.5 ${sol.asset.symbol}`);
    expect(i1).toBeGreaterThan(-1);
    expect(i2).toBeGreaterThan(i1);
    expect(i3).toBeGreaterThan(i2);
    expect(text).toContain(`Vault: ${vault.name} (${vault.symbol})`);
    expect(text).toContain(`Vault: ${sol.name} (${sol.symbol})`);
    expect(text).toContain(`Shares go to: ${ACCOUNT} (the connected wallet)`);
    expect(text).toContain(`Shares go to: ${SOL_ACCOUNT} (the connected wallet)`);
    expect(text).toContain("Chain: Solana (mainnet-beta)");
    expect(text).toContain("In total: deposit");
    expect(text).toContain("withdraw the whole position in 1 vault");
    expect(text).toContain(`WARNING (${vault.symbol}`);
    expect(text).toContain(operatorWarning(other.warning, "withdraw"));
    // Three vaults: the fee sentence speaks of all of them, once; every other disclosure appears once as written.
    const fees = DISCLOSURES.plain.deposit.find((d) => d.startsWith("Tempora Labs runs this vault"))!;
    expect(text).not.toContain(fees);
    expect(text.split(DISCLOSURES.plain.feesSeveral).length - 1).toBe(1);
    for (const d of [...DISCLOSURES.plain.deposit, ...DISCLOSURES.plain.always].filter((d) => d !== fees)) expect(text.split(d).length - 1).toBe(1);
    expect(text).toContain("If a leg does not complete, the legs after it do not run.");
    expect(text).toContain("The plan lasts 60 minutes: a leg not started by then does not run, and connecting a wallet again cancels it.");
    // An EVM withdraw-all leg is the whole position when it runs (the API reads it then), and never the single
    // acknowledgement's "not checked here".
    expect(text).toContain(`2. Withdraw: your whole position in ${other.symbol}, as it stands when the withdrawal runs`);
    expect(text).not.toContain("not checked here");
    // One warning for the family, naming all three vaults, with the deposit advice named for the deposits only.
    const warningLines = text.split("\n").filter((l) => l.startsWith("WARNING"));
    expect(warningLines).toEqual([`WARNING (${vault.symbol}, ${other.symbol}, ${sol.symbol}): ${operatorWarning(other.warning, "withdraw")}`]);
    expect(text).toContain(`  For the deposits (${vault.symbol}, ${sol.symbol}): Deposit only`);
    expect(text.trimEnd().endsWith("for exactly these 3 legs, run one leg at a time? Reply yes or no.")).toBe(true);
  });

  it("records the plan as pending, unacknowledged, and leaves a single acknowledgement untouched", async () => {
    const single = await cmd("connect_deposit", { vault: vault.symbol, amount_usdc: "1", receiver: ACCOUNT });
    const r = await plan({ legs: LEGS });
    const p = readPlan()!;
    expect(p.code).toBe(r["ack"]);
    expect(p.acknowledged).toBe(false);
    expect(p.legs.map((l) => [l.leg, l.action, l.vault, l.status])).toEqual([
      // An EVM leg keeps the vault's contract address, which its own run picks the API's vault by again.
      [1, "deposit", vault.address, "pending"],
      [2, "withdraw", other.address, "pending"],
      [3, "deposit", sol.symbol, "pending"],
    ]);
    expect(JSON.parse(readFileSync(pendingAckPath(), "utf8")).code).toBe(single["ack"]);
  });

  it("the acknowledgement says the plan runs on one signing page, with or without a Solana leg (#184)", async () => {
    const evm = String((await plan({ legs: `deposit ${vault.symbol} 1; withdraw ${other.symbol} all` }))["acknowledgement"]);
    const mixed = String((await plan({ legs: LEGS }))["acknowledgement"]);
    for (const [text, n] of [[evm, 2], [mixed, 3]] as const) {
      expect(text).toMatch(/run in this order on one signing page/);
      expect(text).toMatch(/stop the plan on the signing page/);
      expect(text).toMatch(new RegExp(`want the signing page opened for exactly these ${n} legs`));
      expect(text).not.toMatch(/its own signing page|signing pages/);
    }
  });

  it("a plan on one vault keeps the fee sentence as a single acknowledgement words it", async () => {
    const r = await plan({ legs: `deposit ${vault.symbol} 1; withdraw ${vault.symbol} 0.5` });
    const text = String(r["acknowledgement"]);
    expect(text).toContain(DISCLOSURES.plain.deposit.find((d) => d.startsWith("Tempora Labs runs this vault"))!);
    expect(text).not.toContain(DISCLOSURES.plain.feesSeveral);
  });

  it("withdraw … all: on an EVM chain the whole position when the leg runs (--all alone); on Solana the share balance read now", async () => {
    await plan({ legs: `withdraw ${other.symbol} all; withdraw ${sol.symbol} all` });
    expect(readPlan()!.legs.map((l) => l.command)).toEqual([expect.stringContaining("--all --receiver "), expect.stringContaining("--all --shares_exact 3 ")]);
  });

  const refused: [string, string, RegExp][] = [
    ["an empty plan", " ; ", /names no leg/],
    ["an unknown action", `swap ${vault.symbol} 1`, /"deposit" or "withdraw"/],
    ["a deposit of all", `deposit ${vault.symbol} all`, /a deposit takes an amount/],
    ["an amount that is not a plain decimal", `deposit ${vault.symbol} 1e3`, /not a plain decimal/],
    ["a leg with a missing amount", `deposit ${vault.symbol}`, /write each leg as/],
    ["a vault the API does not know", `deposit tlNOPE 1`, /the Tempora API knows no vault "tlNOPE"/],
    ["an address the API knows as no vault", `deposit 0x${"ab".repeat(20)} 1`, /the Tempora API knows no vault "0x(ab){20}"/],
    ["a withdraw-all of a vault an earlier leg deposits into", `deposit ${vault.symbol} 1; withdraw ${vault.symbol} all`, /an earlier leg deposits into/],
    ["a withdraw-all of a vault an earlier leg withdraws from", `withdraw ${other.symbol} 1; withdraw ${other.symbol} all`, /an earlier leg withdraws from/],
    ["two withdraw-alls of one vault", `withdraw ${other.symbol} all; withdraw ${other.symbol} all`, /an earlier leg withdraws from/],
    ["a leg on a vault after a withdraw-all of it", `withdraw ${other.symbol} all; deposit ${other.symbol} 1`, /an earlier leg withdraws in full/],
    ["more legs than a plan holds", Array.from({ length: PLAN_MAX_LEGS + 1 }, () => `deposit ${vault.symbol} 1`).join(";"), /at most/],
  ];
  for (const [what, legs, why] of refused) {
    it(`refuses ${what}, writing no plan`, async () => {
      await expect(plan({ legs })).rejects.toThrow(why);
      expect(existsSync(planPath())).toBe(false);
    });
  }

  it("refuses a withdraw-all of a Solana position that holds no shares (an EVM one is the API's to read when it runs)", async () => {
    solShares = 0n;
    await expect(plan({ legs: `withdraw ${sol.symbol} all` })).rejects.toThrow(/holds no shares/);
  });

  it("refuses a leg on a chain family whose wallet is not connected", async () => {
    rmSync(join(home, "connect-session-solana.json"));
    await expect(plan({ legs: LEGS })).rejects.toThrow(/no Solana wallet is connected/);
  });
});

describe("connect plan --ack: records the operator's yes, opens nothing", () => {
  it("the plan's code acknowledges it and returns each leg's exact command", async () => {
    const { ack } = await plan({ legs: LEGS });
    const r = await plan({ legs: LEGS, ack });
    expect(r["status"]).toBe("acknowledged");
    expect(opened).toEqual([]);
    const legs = r["legs"] as { leg: number; command: string }[];
    expect(legs.map((l) => l.command)).toEqual([
      `connect deposit --vault ${vault.address} --amount_usdc 1 --receiver ${ACCOUNT} --plan ${ack} --leg 1`,
      `connect withdraw --vault ${other.address} --all --receiver ${ACCOUNT} --plan ${ack} --leg 2`,
      `connect deposit --vault ${sol.symbol} --amount_usdc 2.5 --receiver ${SOL_ACCOUNT} --plan ${ack} --leg 3`,
    ]);
    expect(String(r["next_step"])).toContain("do not ask again between legs");
    // A Solana leg runs on the same page as the EVM legs (#184): the plan points at `--run`.
    expect(String(r["next_step"])).toContain("Run `connect plan --run`");
    expect(String(r["next_step"])).not.toContain("Start with leg 1");
    expect(readPlan()!.acknowledged).toBe(true);
  });

  it("a plan of EVM legs points at `connect plan --run`, one page for every leg", async () => {
    const evm = `deposit ${vault.symbol} 1; withdraw ${other.symbol} all`;
    const { ack } = await plan({ legs: evm });
    const r = await plan({ legs: evm, ack });
    expect(String(r["next_step"])).toContain("Run `connect plan --run`");
    expect(String(r["next_step"])).not.toContain("Start with leg 1");
    expect(opened).toEqual([]);
  });

  const cases: [string, (ack: string) => Promise<unknown>, RegExp][] = [
    ["a code that is not the plan's", () => plan({ legs: LEGS, ack: "00000000" }), /not the pending plan's code/],
    ["different legs", (ack) => plan({ legs: LEGS.replace("2.5", "3"), ack }), /not the ones the operator acknowledged/],
    ["the same legs in another order", (ack) => plan({ legs: LEGS.split(";").reverse().join(";"), ack }), /not the ones the operator acknowledged/],
    ["an expired plan", (ack) => ((clock = new Date(clock.getTime() + PLAN_TTL_MS + 1)), plan({ legs: LEGS, ack })), /expired/],
  ];
  for (const [what, run, why] of cases) {
    it(`refuses ${what}`, async () => {
      const { ack } = await plan({ legs: LEGS });
      await expect(run(String(ack))).rejects.toThrow(why);
      expect(readPlan()!.acknowledged).toBe(false);
    });
  }

  it("refuses a Solana share balance that moved since the plan was made", async () => {
    const legs = `withdraw ${sol.symbol} all`;
    const { ack } = await plan({ legs });
    solShares = 4_000_000n;
    await expect(plan({ legs, ack })).rejects.toThrow(/not the ones the operator acknowledged/);
    expect(readPlan()!.acknowledged).toBe(false);
  });

  it("refuses a second --ack of the same plan", async () => {
    const { ack } = await plan({ legs: LEGS });
    await plan({ legs: LEGS, ack });
    await expect(plan({ legs: LEGS, ack })).rejects.toThrow(/already acknowledged/);
  });

  it("refuses with no plan pending", async () => {
    await expect(plan({ legs: LEGS, ack: "0123abcd" })).rejects.toThrow(/no plan is pending/);
  });

  it("a newer plan replaces the older one, whose code then acknowledges nothing", async () => {
    const first = await plan({ legs: LEGS });
    clock = new Date(clock.getTime() + 1_000);
    await plan({ legs: LEGS });
    await expect(plan({ legs: LEGS, ack: first["ack"] })).rejects.toThrow(/not the pending plan's code/);
  });
});

describe("a plan's legs: in order, each held to what was acknowledged, and a leg that does not complete ends the plan", () => {
  async function acknowledged(legs = LEGS) {
    const { ack } = await plan({ legs });
    const r = await plan({ legs, ack });
    return { code: String(ack), commands: (r["legs"] as { command: string }[]).map((l) => l.command) };
  }

  it("refuses a leg before the plan is acknowledged, and opens nothing", async () => {
    const { ack } = await plan({ legs: LEGS });
    await expect(cmd("connect_deposit", { vault: vault.symbol, amount_usdc: "1", receiver: ACCOUNT, plan: ack, leg: 1 })).rejects.toThrow(/has not been acknowledged/);
    expect(opened).toEqual([]);
  });

  it("refuses leg 2 before leg 1 has run", async () => {
    const { commands } = await acknowledged();
    await expect(runLeg(commands[1]!)).rejects.toThrow(/legs run in order, and leg 1 has not completed/);
    expect(opened).toEqual([]);
  });

  it("refuses a leg whose amount, vault or receiver is not the one acknowledged", async () => {
    const { commands } = await acknowledged();
    await expect(runLeg(commands[0]!.replace("--amount_usdc 1", "--amount_usdc 2"))).rejects.toThrow(/not leg 1 as the operator acknowledged it/);
    await expect(runLeg(commands[0]!.replace(`--vault ${vault.address}`, `--vault ${listVaults().find((v) => v.chainId === vault.chainId && v.symbol !== vault.symbol && v.depositOpen.open)!.symbol}`))).rejects.toThrow(
      /not leg 1 as the operator acknowledged it/,
    );
    await expect(runLeg(commands[0]!.replace(`--receiver ${ACCOUNT}`, "--receiver 0x2222222222222222222222222222222222222222"))).rejects.toThrow(/not the connected account/);
    expect(opened).toEqual([]);
  });

  it("refuses a leg run under another plan's code, or a leg the plan does not have", async () => {
    const { commands } = await acknowledged();
    await expect(runLeg(commands[0]!.replace(/--plan \w+/, "--plan 00000000"))).rejects.toThrow(/not the pending plan's code/);
    await expect(runLeg(commands[0]!.replace("--leg 1", "--leg 9"))).rejects.toThrow(/has no leg 9/);
  });

  it("refuses --plan with --ack, and --plan without --leg", async () => {
    const { code } = await acknowledged();
    await expect(cmd("connect_deposit", { vault: vault.symbol, amount_usdc: "1", receiver: ACCOUNT, plan: code, leg: 1, ack: "0123abcd" })).rejects.toThrow(/not both/);
    await expect(cmd("connect_deposit", { vault: vault.symbol, amount_usdc: "1", receiver: ACCOUNT, plan: code })).rejects.toThrow(/go together/);
  });

  it("refuses a leg that has not started by the plan's expiry", async () => {
    const { commands } = await acknowledged();
    clock = new Date(clock.getTime() + PLAN_TTL_MS + 1);
    await expect(runLeg(commands[0]!)).rejects.toThrow(/expired/);
    expect(opened).toEqual([]);
  });

  it("a leg whose page reports nothing ends the plan: it is not_reported, and no later leg runs", async () => {
    const { commands } = await acknowledged();
    const r = await runLeg(commands[0]!);
    expect(opened).toHaveLength(1);
    expect(r["status"]).toBe("not_reported");
    expect(r["plan"]).toMatchObject({ leg: 1, of: 3 });
    expect(String(r["next_step"])).toMatch(/^The plan ended at leg 1 of 3/);
    expect(readPlan()!.legs.map((l) => l.status)).toEqual(["not_reported", "pending", "pending"]);
    await expect(runLeg(commands[1]!)).rejects.toThrow(/the plan ended at leg 1/);
    await expect(runLeg(commands[0]!)).rejects.toThrow(/already run/);
    expect(opened).toHaveLength(1);
  });

  it("a leg whose page never opens sent nothing: it stays pending, and the plan stands", async () => {
    const { commands } = await acknowledged();
    // A sign-in page holds this machine's page lock, so the leg's page cannot open.
    const holder = cmd("connect_wallet", {}, deps({ ttlMs: 1000 })).catch(() => undefined);
    for (let i = 0; i < 100 && opened.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    await expect(runLeg(commands[0]!)).rejects.toThrow(/no page opened and nothing was sent; leg 1 of the plan can run again/);
    expect(readPlan()!.legs[0]!.status).toBe("pending");
    await holder;
  });

  it("a leg that fails AFTER its page opened is not_reported, never put back to pending", async () => {
    const { commands } = await acknowledged();
    const d = deps({ open: (u) => (opened.push(u), (() => { throw new Error("the browser could not be started"); })()) });
    await expect(runLeg(commands[0]!, d)).rejects.toThrow(/the browser could not be started/);
    expect(opened).toHaveLength(1);
    expect(readPlan()!.legs[0]).toMatchObject({ status: "not_reported", reason: "the browser could not be started" });
    await expect(runLeg(commands[0]!)).rejects.toThrow(/already run/);
  });

  it("a leg is marked running before its page opens: it cannot be started twice, and no later leg starts meanwhile", async () => {
    const { commands } = await acknowledged();
    const first = runLeg(commands[0]!, deps({ ttlMs: 400 }));
    for (let i = 0; i < 100 && opened.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(readPlan()!.legs[0]!.status).toBe("running");
    await expect(runLeg(commands[0]!)).rejects.toThrow(/leg 1 has already run \(running\)/);
    await expect(runLeg(commands[1]!)).rejects.toThrow(/leg 1 is still running/);
    expect((await first)["status"]).toBe("not_reported");
    expect(opened).toHaveLength(1);
  });

  it("two EVM legs run end to end: each page, each receipt matched, the plan completed, then nothing reruns", async () => {
    const legs = `deposit ${vault.symbol} 0.6; withdraw ${vault.symbol} 0.25`;
    const { commands } = await acknowledged(legs);
    const [h1, h2, h3] = ([1, 2, 3] as const).map((n) => `0x${String(n).padStart(2, "0").repeat(32)}` as Hex);
    const d = deps({ ttlMs: 5_000 });
    const leg1 = runLeg(commands[0]!, d);
    await play([h1, h2]);
    const r1 = await leg1;
    expect(r1["status"]).toBe("completed");
    expect(String(r1["next_step"])).toContain(commands[1]!);
    // A real leg runs in its own process after the last one exited; here the first page's server may still hold its port.
    process.env["TREASURY_CONNECT_PORT"] = String(await freePort());
    const leg2 = runLeg(commands[1]!, d);
    await play([h3], 1);
    const r2 = await leg2;
    expect(r2["status"]).toBe("completed");
    expect(r2["plan"]).toMatchObject({ leg: 2, of: 2 });
    expect(String(r2["next_step"])).toContain("the whole plan");
    const status = await plan({ status: true });
    expect((status["legs"] as { status: string; txs: { hash: string; verified: string }[] }[]).map((l) => [l.status, l.txs.map((t) => [t.hash, t.verified])])).toEqual([
      ["completed", [[h1, "matched"], [h2, "matched"]]],
      ["completed", [[h3, "matched"]]],
    ]);
    await expect(runLeg(commands[1]!, d)).rejects.toThrow(/already run/);
    expect(opened).toHaveLength(2);
  });

  it("a Solana leg runs under the plan, held to its acknowledged intent; a changed amount is refused before anything opens", async () => {
    const { commands } = await acknowledged(`deposit ${sol.symbol} 2.5`);
    await expect(runLeg(commands[0]!.replace("--amount_usdc 2.5", "--amount_usdc 3"))).rejects.toThrow(/not leg 1 as the operator acknowledged it/);
    expect(opened).toEqual([]);
    // Past the plan's check the flow goes on to read the vault, which this stub RPC cannot serve (as in the single
    // acknowledgement's Solana tests): the leg was accepted, and failed before any page opened.
    const err = await runLeg(commands[0]!).then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/^kamino: VaultState is .*\(no page opened and nothing was sent; leg 1 of the plan can run again\)$/);
    // Nothing could have been sent, so the leg is pending again, never left "running", and the plan stands.
    expect(readPlan()!.legs[0]!.status).toBe("pending");
    expect(readPlan()!.legs[0]!.reason).toBeUndefined();
  });

  it("a leg that lands but does not match (here, reverted) is stopped, and ends the plan: the next leg never runs", async () => {
    const legs = `withdraw ${vault.symbol} 0.25; deposit ${vault.symbol} 0.6`;
    const { commands } = await acknowledged(legs);
    const h = `0x${"07".repeat(32)}` as Hex;
    api.landing[h] = "reverted";
    const leg1 = runLeg(commands[0]!, deps({ ttlMs: 5_000 }));
    await play([h]);
    const r1 = await leg1;
    expect(r1["status"]).toBe("stopped");
    expect(String(r1["next_step"])).toMatch(/^The plan ended at leg 1 of 2/);
    expect(readPlan()!.legs.map((l) => l.status)).toEqual(["stopped", "pending"]);
    process.env["TREASURY_CONNECT_PORT"] = String(await freePort());
    await expect(runLeg(commands[1]!)).rejects.toThrow(/the plan ended at leg 1 \(stopped\), so no later leg runs; check what it sent \(`connect plan --status`\) before you acknowledge a new plan/);
    expect(opened).toHaveLength(1);
  });

  it("an expiry that cannot be read counts as expired, for the leg and for the acknowledgement", async () => {
    const { commands } = await acknowledged();
    writeFileSync(planPath(), JSON.stringify({ ...readPlan()!, expiresAtIso: "not a date" }));
    await expect(runLeg(commands[0]!)).rejects.toThrow(/expired/);
    const { ack } = await plan({ legs: LEGS });
    writeFileSync(planPath(), JSON.stringify({ ...readPlan()!, expiresAtIso: "not a date" }));
    await expect(plan({ legs: LEGS, ack })).rejects.toThrow(/expired/);
    expect(opened).toEqual([]);
  });

  it("a plan file with a leg that does not read back whole is no plan", async () => {
    const { commands } = await acknowledged();
    const p = readPlan()!;
    writeFileSync(planPath(), JSON.stringify({ ...p, legs: [{ ...p.legs[0]!, digest: undefined }, ...p.legs.slice(1)] }));
    expect(readPlan()).toBeUndefined();
    await expect(runLeg(commands[0]!)).rejects.toThrow(/no plan is pending/);
  });

  it("reconnecting the Solana wallet voids the plan too", async () => {
    await acknowledged();
    writeSolanaSession({ account: SOL_ACCOUNT, walletType: "external", connectedAtIso: "2026-10-13T12:01:00Z" });
    expect(existsSync(planPath())).toBe(false);
  });

  it("disconnecting voids the plan", async () => {
    await acknowledged();
    clearSession();
    expect(existsSync(planPath())).toBe(false);
  });

  it("reconnecting a wallet voids the plan", async () => {
    const { commands } = await acknowledged();
    writeSession({ account: ACCOUNT, walletType: "external", connectedAtIso: "2026-10-13T12:01:00Z" });
    expect(existsSync(planPath())).toBe(false);
    await expect(runLeg(commands[0]!)).rejects.toThrow(/no plan is pending/);
    expect(opened).toEqual([]);
  });

  it("a single acknowledgement still works beside a plan, and cannot run a plan's leg", async () => {
    const { code } = await acknowledged();
    const single = await cmd("connect_deposit", { vault: vault.symbol, amount_usdc: "7", receiver: ACCOUNT });
    expect(single["status"]).toBe("needs_acknowledgement");
    await expect(cmd("connect_deposit", { vault: vault.symbol, amount_usdc: "7", receiver: ACCOUNT, ack: code })).rejects.toThrow(/not the pending acknowledgement's code/);
    expect(readPlan()!.legs.every((l) => l.status === "pending")).toBe(true);
  });
});

describe("connect plan --status", () => {
  it("reports no plan, then the pending plan and its legs", async () => {
    expect((await plan({ status: true }))["status"]).toBe("none");
    const { ack } = await plan({ legs: LEGS });
    const s = await plan({ status: true });
    expect(s).toMatchObject({ status: "needs_acknowledgement", code: ack });
    expect((s["legs"] as unknown[]).length).toBe(3);
  });

  it("takes no other flag", async () => {
    await expect(plan({ status: true, legs: LEGS })).rejects.toThrow(/takes no other flag/);
  });
});

describe("connect plan --run: one page for every leg (#174)", () => {
  const EVM_LEGS = `deposit ${vault.symbol} 0.6; withdraw ${vault.symbol} 0.25`;
  const [h1, h2, h3] = ([1, 2, 3] as const).map((n) => `0x${String(n).padStart(2, "0").repeat(32)}` as Hex);
  async function acked(legs = EVM_LEGS) {
    const { ack } = await plan({ legs });
    await plan({ legs, ack });
  }
  /** The plan page this run opened (or the one already open): where to post, and its secret. */
  async function pageOf(before = 0) {
    for (let i = 0; i < 200 && opened.length <= before; i++) await new Promise((r) => setTimeout(r, 10));
    const u = new URL(opened.at(-1)!);
    return { u, s: u.searchParams.get("s")! };
  }
  const send = async (u: URL, s: string, body: Record<string, unknown>) =>
    (await fetch(`${u.origin}/result`, { method: "POST", headers: { "content-type": "application/json", origin: u.origin }, body: JSON.stringify({ s, ...body }) })).json() as Promise<Record<string, unknown>>;
  const info = async (u: URL, s: string) => (await fetch(`${u.origin}/info?s=${s}`)).json() as Promise<Record<string, unknown>>;

  it("walks every leg on ONE page: each leg started in order, each call checked from its receipt, the plan completed", async () => {
    await acked();
    const run = plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 0 }));
    const { u, s } = await pageOf();
    expect(u.pathname).toBe("/plan");
    // Leg 2 cannot start before leg 1.
    expect((await send(u, s, { start: 2 }))["ok"]).toBe(false);
    expect(await send(u, s, { start: 1 })).toMatchObject({ ok: true, started: 1 });
    const i1 = await info(u, s);
    expect((i1["current"] as { leg: number; calls: unknown[] }).leg).toBe(1);
    expect((i1["current"] as { calls: unknown[] }).calls).toHaveLength(2);
    expect(await send(u, s, { index: 0, hash: h1 })).toMatchObject({ ok: true, next: 1 });
    expect(await send(u, s, { index: 1, hash: h2 })).toMatchObject({ ok: true, finished: true, legDone: true });
    expect(await send(u, s, { start: 2 })).toMatchObject({ ok: true, started: 2 });
    expect(await send(u, s, { index: 0, hash: h3 })).toMatchObject({ ok: true, finished: true, planDone: true });
    const r = await run;
    expect(r["status"]).toBe("completed");
    expect((r["legs"] as { status: string }[]).map((l) => l.status)).toEqual(["completed", "completed"]);
    expect(opened).toHaveLength(1);
    // Nothing is left to run: a second --run opens nothing.
    expect((await plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 0 })))["status"]).toBe("completed");
    expect(opened).toHaveLength(1);
  });

  it("a leg whose request ends with a step that did not land ends the plan, never as completed", async () => {
    await acked();
    api.bend = (r, event) => {
      if (event === "start") return r;
      Object.assign(r.steps[0] as any, { state: "landed" });
      Object.assign(r.steps[1] as any, { state: "reverted" });
      return Object.assign(r, { state: "completed", next: { kind: "done", outcome: "completed" } }) as typeof r;
    };
    const run = plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 0 }));
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    expect(await send(u, s, { index: 0, hash: h1 })).toMatchObject({ stop: true });
    expect((await run)["status"]).toBe("stopped");
    expect(readPlan()!.legs.map((l) => l.status)).toEqual(["stopped", "pending"]);
  });

  it("once the plan is over, its page can still read how each leg ended, and nothing can be started", async () => {
    await acked();
    const run = plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 0 }));
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    await send(u, s, { index: 0, hash: h1 });
    await send(u, s, { index: 1, hash: h2 });
    await send(u, s, { start: 2 });
    expect(await send(u, s, { index: 0, hash: h3 })).toMatchObject({ planDone: true });
    const over = await info(u, s);
    expect(over["current"]).toBeNull();
    expect((over["legs"] as { status: string }[]).map((l) => l.status)).toEqual(["completed", "completed"]);
    expect(await send(u, s, { start: 1 })).toMatchObject({ ok: false, reason: "already finished" });
    await run;
  });

  it("a leg the wallet declined, then stopped on the page, ends the plan: nothing sent for it, later legs never run", async () => {
    await acked();
    const run = plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 0 }));
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    await send(u, s, { rejected: true, declined: true, reason: "declined in the wallet; the operator stopped the plan" });
    const r = await run;
    expect(r["status"]).toBe("stopped");
    expect(readPlan()!.legs.map((l) => [l.status, l.reason ?? ""])).toEqual([
      ["stopped", "declined in the wallet; the operator stopped the plan"],
      ["pending", ""],
    ]);
    expect((await plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 0 })))["status"]).toBe("stopped");
    expect(opened).toHaveLength(1);
  });

  it("a hash the page could not hand over leaves its leg 'may have been sent' (not_reported), never 'nothing sent'", async () => {
    await acked();
    const run = plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 0 }));
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    await send(u, s, { rejected: true, reason: "the page lost its connection", hash: h1, index: 0 });
    const r = await run;
    expect(r["status"]).toBe("not_reported");
    const leg1 = readPlan()!.legs[0]!;
    expect(leg1.status).toBe("not_reported");
    expect(leg1.reason).toMatch(/^may have been sent/);
    expect(leg1.txs).toEqual([{ hash: h1, verified: "unverified" }]);
  });

  it("one leg at a time: no second start while a leg is in the wallet; a page that ends the leg without a decline is not_reported", async () => {
    await acked();
    const run = plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 0 }));
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    expect(await send(u, s, { start: 1 })).toMatchObject({ ok: false, reason: expect.stringMatching(/already in progress/) });
    // No declined flag and no hash: the page cannot say the wallet sent nothing, so the leg is not "stopped".
    await send(u, s, { rejected: true, reason: "the page was closed" });
    expect((await run)["status"]).toBe("not_reported");
    expect(readPlan()!.legs.map((l) => [l.status, l.reason ?? ""])).toEqual([
      ["not_reported", "the page was closed"],
      ["pending", ""],
    ]);
  });

  it("a leg that finishes near the time limit hands over: the run returns in_progress before the next leg starts", async () => {
    await acked();
    const run = plan({ run: true }, deps({ ttlMs: 20_000, legMinMs: 19_000 }));
    const { u, s } = await pageOf();
    expect(await send(u, s, { start: 1 })).toMatchObject({ ok: true, started: 1 });
    await send(u, s, { index: 0, hash: h1 });
    await new Promise((r) => setTimeout(r, 1200));
    expect(await send(u, s, { index: 1, hash: h2 })).toMatchObject({ ok: true, legDone: true, paused: true });
    expect((await run)["status"]).toBe("in_progress");
    expect(readPlan()!.legs.map((l) => l.status)).toEqual(["completed", "pending"]);
  });

  it("a stop that arrives while a step's receipt is being read: the step is refused plainly, the leg stays 'may have been sent'", async () => {
    await acked();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // The API is still recording h2 when the page stops the plan.
    const d = deps({ ttlMs: 10_000, legMinMs: 0, mcp: gatedApi((n, i) => n === "submit" && i.body.txHash === h2, gate) });
    const run = plan({ run: true }, d);
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    await send(u, s, { index: 0, hash: h1 });
    const inFlight = send(u, s, { index: 1, hash: h2 }); // the server is now handing h2 to the API
    await new Promise((r) => setTimeout(r, 100));
    // A second tab, or the first POST dropped: the page stops the plan with the hash it holds.
    await send(u, s, { rejected: true, reason: "the page lost its connection", hash: h2, index: 1 });
    release();
    expect(await inFlight).toEqual({ ok: false, reason: "the plan was stopped on the page while this step was being checked" });
    expect((await run)["status"]).toBe("not_reported");
    const leg1 = readPlan()!.legs[0]!;
    expect(leg1.status).toBe("not_reported");
    expect(leg1.reason).toMatch(/^may have been sent/);
    expect(leg1.txs).toEqual([{ hash: h1, verified: "matched" }, { hash: h2, verified: "matched" }]);
    expect(readPlan()!.legs[1]!.status).toBe("pending");
  });

  it("stopping between legs ends the plan before the next leg", async () => {
    await acked();
    const run = plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 0 }));
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    await send(u, s, { index: 0, hash: h1 });
    await send(u, s, { index: 1, hash: h2 });
    await send(u, s, { rejected: true, reason: "the operator stopped the plan after the previous step" });
    expect((await run)["status"]).toBe("stopped");
    expect(readPlan()!.legs.map((l) => l.status)).toEqual(["completed", "stopped"]);
    expect(readPlan()!.legs[1]!.reason).toMatch(/^the operator stopped the plan before this leg/);
  });

  it("near the time limit no leg starts: the run returns in_progress, and the next run serves the same page", async () => {
    await acked();
    const run1 = plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 60_000 }));
    const { u, s } = await pageOf();
    expect(await send(u, s, { start: 1 })).toMatchObject({ ok: true, paused: true });
    const r1 = await run1;
    expect(r1["status"]).toBe("in_progress");
    expect(String(r1["next_step"])).toMatch(/run `connect plan --run` again/);
    expect(readPlan()!.legs.map((l) => l.status)).toEqual(["pending", "pending"]);
    expect(readPlan()!.page).toEqual({ secret: s, port: Number(u.port) });
    // The second run serves the same secret on the same port, and opens no second tab.
    await new Promise((r) => setTimeout(r, 1600));
    const run2 = plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 0 }));
    let ok = false;
    for (let i = 0; i < 200 && !ok; i++) {
      ok = await fetch(`${u.origin}/info?s=${s}`).then((r) => r.ok, () => false);
      if (!ok) await new Promise((r) => setTimeout(r, 20));
    }
    expect(ok).toBe(true);
    expect(opened).toHaveLength(1);
    await send(u, s, { start: 1 });
    await send(u, s, { rejected: true, declined: true, reason: "declined" });
    expect((await run2)["status"]).toBe("stopped");
  });

  it("refuses before the plan is acknowledged, and a leg that no longer rebuilds to what was acknowledged", async () => {
    await plan({ legs: EVM_LEGS });
    await expect(plan({ run: true })).rejects.toThrow(/has not been acknowledged/);
    await acked();
    const p = readPlan()!;
    writeFileSync(planPath(), JSON.stringify({ ...p, legs: p.legs.map((l, i) => (i === 1 ? { ...l, args: { ...l.args!, amount_usdc: "9" } } : l)) }));
    await expect(plan({ run: true })).rejects.toThrow(/leg 2 is not what the operator acknowledged/);
    expect(opened).toEqual([]);
  });

  it("once an earlier leg ran, a run refused before its page opens says so, and never to start the whole plan again", async () => {
    await plan({ legs: EVM_LEGS });
    await acked();
    const p = readPlan()!;
    const ran = (edit: (l: (typeof p.legs)[number], i: number) => object) => writeFileSync(planPath(), JSON.stringify({ ...p, legs: p.legs.map((l, i) => ({ ...l, ...(i === 0 ? { status: "completed" } : {}), ...edit(l, i) })) }));
    ran((l, i) => (i === 1 ? { args: { ...l.args!, amount_usdc: "9" } } : {}));
    await expect(plan({ run: true })).rejects.toThrow(/leg 2 is not what .*; an earlier leg already ran, so make a new plan only for what is left, with `connect plan --legs`/);
    ran(() => ({}));
    api.positionsRefused = true;
    await expect(plan({ run: true })).rejects.toThrow(/nothing was sent by this run; an earlier leg already ran, so do not start the plan again: `connect plan --status` lists what each leg did\)$/);
    expect(opened).toEqual([]);
  });

  it("a plan replaced while a leg is in the wallet: the outcome stays on the run's own plan, and the newer plan is untouched", async () => {
    await acked();
    const run = plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 0 }));
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    await send(u, s, { index: 0, hash: h1 });
    // Another shell issues a different plan while the deposit is still in the wallet.
    const newer = await plan({ legs: `withdraw ${vault.symbol} 0.3; deposit ${vault.symbol} 0.7` });
    const t0 = Date.now();
    expect(await send(u, s, { index: 1, hash: h2 })).toMatchObject({ ok: true, legDone: true });
    const r = await run;
    // The run ends at once (the page's limit is 10 s): nothing more can run on a plan that is gone.
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r["status"]).toBe("stopped");
    const legs = r["legs"] as { status: string; reason?: string; txs: unknown[] }[];
    expect(legs[0]).toMatchObject({ status: "completed", txs: [{ hash: h1, verified: "matched" }, { hash: h2, verified: "matched" }] });
    expect(legs[1]).toMatchObject({ status: "stopped", reason: expect.stringMatching(/replaced or cleared by another command/) });
    // The newer plan carries nothing of the older plan's run.
    const p = readPlan()!;
    expect(p.code).toBe(newer["ack"]);
    expect(p.legs.map((l) => [l.status, l.txs ?? []])).toEqual([
      ["pending", []],
      ["pending", []],
    ]);
  });

  it("a plan cleared by `connect disconnect` mid-leg: the run still reports the transactions that landed", async () => {
    await acked();
    const run = plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 0 }));
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    await send(u, s, { index: 0, hash: h1 });
    clearSession();
    const t0 = Date.now();
    expect(await send(u, s, { index: 1, hash: h2 })).toMatchObject({ ok: true, legDone: true });
    const r = await run;
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r["status"]).toBe("stopped");
    expect((r["legs"] as { status: string; txs: unknown[] }[]).map((l) => [l.status, l.txs.length])).toEqual([
      ["completed", 2],
      ["stopped", 0],
    ]);
    expect(readPlan()).toBeUndefined();
  });

  it("a start after the plan was replaced is refused and ends the run; so is a start after the plan expired", async () => {
    await acked();
    const run = plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 0 }));
    const { u, s } = await pageOf();
    await plan({ legs: `deposit ${vault.symbol} 0.9` });
    let t0 = Date.now();
    expect(await send(u, s, { start: 1 })).toMatchObject({ ok: false, reason: expect.stringMatching(/replaced or cleared/) });
    expect((await run)["status"]).toBe("stopped");
    expect(Date.now() - t0).toBeLessThan(5000);

    await acked();
    await new Promise((r) => setTimeout(r, 1600));
    const run2 = plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 0 }));
    const page2 = await pageOf(opened.length);
    clock = new Date(Date.parse(readPlan()!.expiresAtIso) + 1000);
    t0 = Date.now();
    expect(await send(page2.u, page2.s, { start: 1 })).toMatchObject({ ok: false, reason: expect.stringMatching(/expired/) });
    expect((await run2)["status"]).toBe("expired");
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(readPlan()!.legs.map((l) => l.status)).toEqual(["pending", "pending"]);
  });

  it("a leg another shell's `--plan --leg` run has marked running is not started on the page", async () => {
    await acked();
    const run = plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 0 }));
    const { u, s } = await pageOf();
    // As `--plan --leg 1` does in another shell, before its own page opens.
    const p = readPlan()!;
    writeFileSync(planPath(), JSON.stringify({ ...p, legs: p.legs.map((l, i) => (i === 0 ? { ...l, status: "running" } : l)) }));
    expect(await send(u, s, { start: 1 })).toMatchObject({ ok: false, reason: expect.stringMatching(/leg 1 is running, or has run, elsewhere/) });
    await send(u, s, { rejected: true, reason: "done" });
    await run;
    expect(readPlan()!.legs[0]!.status).toBe("running");
  });

  it("by default no leg starts with less than 5 minutes of the run left", async () => {
    await acked();
    // 4.5 minutes of page time: more than 3, less than 5.
    const run = plan({ run: true }, deps({ ttlMs: 270_000 }));
    const { u, s } = await pageOf();
    expect(await send(u, s, { start: 1 })).toMatchObject({ ok: true, paused: true });
    expect((await run)["status"]).toBe("in_progress");
    expect(readPlan()!.legs.map((l) => l.status)).toEqual(["pending", "pending"]);
  });

  it("a plan replaced while a leg is being prepared: the start is refused and the leg never runs", async () => {
    await acked();
    let reading!: () => void;
    const inRead = new Promise<void>((r) => (reading = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // The leg's request is being started at the API when another command replaces the plan.
    const d = deps({ ttlMs: 10_000, legMinMs: 0, mcp: gatedApi((n) => n === "deposit", gate, reading) });
    const run = plan({ run: true }, d);
    const { u, s } = await pageOf();
    const start = send(u, s, { start: 1 });
    await inRead; // the start is past its first checks, inside the leg's start at the API
    const newer = await plan({ legs: `deposit ${vault.symbol} 0.9` });
    release();
    expect(await start).toMatchObject({ ok: false, reason: expect.stringMatching(/replaced/) });
    await send(u, s, { rejected: true, reason: "done" });
    await run;
    expect(readPlan()!.code).toBe(newer["ack"]);
    expect(readPlan()!.legs.map((l) => l.status)).toEqual(["pending"]);
    // The request it started, with nothing sent for it, is withdrawn at the API.
    expect(api.log).toContain("cancel");
  });

  it("an expired plan opens no page", async () => {
    await acked();
    clock = new Date(Date.parse(readPlan()!.expiresAtIso) + 1000);
    expect((await plan({ run: true }))["status"]).toBe("expired");
    expect(opened).toEqual([]);
  });

  it("a receipt that arrives after the time limit ended its leg cannot overwrite the leg's not_reported", async () => {
    await acked();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // The API answers for h2 only after the page's time limit has ended the leg.
    const d = deps({ ttlMs: 1500, legMinMs: 0, mcp: gatedApi((n, i) => n === "submit" && i.body.txHash === h2, gate) });
    const run = plan({ run: true }, d);
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    await send(u, s, { index: 0, hash: h1 });
    const late = send(u, s, { index: 1, hash: h2 }).catch(() => undefined);
    expect((await run)["status"]).toBe("not_reported");
    release();
    await late;
    await new Promise((r) => setTimeout(r, 50));
    expect(readPlan()!.legs.map((l) => l.status)).toEqual(["not_reported", "pending"]);
  });

  it("a page whose port is taken by the next run moves to another port with a NEW secret", async () => {
    await acked();
    const first = Number(process.env["TREASURY_CONNECT_PORT"]);
    const r1 = await (async () => {
      const run1 = plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 60_000 }));
      const { u, s } = await pageOf();
      await send(u, s, { start: 1 });
      return { r: await run1, s };
    })();
    expect(r1.r["status"]).toBe("in_progress");
    await new Promise((r) => setTimeout(r, 1600));
    // Something else now listens on the page's old port; the next run is configured for another.
    const squat = createServer();
    await new Promise<void>((r) => squat.listen(first, "127.0.0.1", () => r()));
    process.env["TREASURY_CONNECT_PORT"] = String(await freePort());
    try {
      const run2 = plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 0 }));
      const { u, s } = await pageOf(1);
      expect(Number(u.port)).not.toBe(first);
      expect(s).not.toBe(r1.s);
      expect(readPlan()!.page).toEqual({ secret: s, port: Number(u.port) });
      await send(u, s, { rejected: true, reason: "done" });
      await run2;
    } finally {
      await new Promise<void>((r) => squat.close(() => r()));
    }
  });

  it("keeps what else the wallet moved (`alsoMoved`) on a leg's transaction", async () => {
    await acked();
    const stranger = EXTRA_TO;
    // The API read h2 as having also moved 5 units of the asset to a stranger.
    api.landing[h2] = "extra";
    const run = plan({ run: true }, deps({ ttlMs: 10_000, legMinMs: 0 }));
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    await send(u, s, { index: 0, hash: h1 });
    await send(u, s, { index: 1, hash: h2 });
    await send(u, s, { rejected: true, reason: "the operator stopped the plan after the previous step" });
    await run;
    expect(readPlan()!.legs[0]!.txs![1]).toEqual({ hash: h2, verified: "extra_transfer", alsoMoved: [{ to: stranger, amountRaw: "5" }] });
  });

  it("takes no other flag", async () => {
    await expect(plan({ run: true, status: true })).rejects.toThrow(/--run takes no other flag/);
  });
});

describe("connect plan --run with Solana legs: the same page, each Solana leg held to its own run's checks (#184)", () => {
  const snapshot = JSON.parse(readFileSync(new URL("./fixtures/solana/vault-snapshot.json", import.meta.url), "utf8")) as { slot: number; accounts: Record<string, { data: string }> };
  const BLOCKHASH = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn";
  /** The stub chain hands out a new blockhash on every read, as a real one does once a slot passes, so each build of
   * each leg is told apart; `sameBlockhash` makes every read return BLOCKHASH instead (two builds in one slot). */
  let reads: number;
  let sameBlockhash: boolean;
  let lastBlockhash: string;
  const SIG = getBase58Decoder().decode(new Uint8Array(64).fill(7));
  const [h1, h2, h3] = ([1, 2, 3] as const).map((n) => `0x${String(n).padStart(2, "0").repeat(32)}` as Hex);
  const bal = (accountIndex: number, owner: string, mint: string, amount: bigint) => ({ accountIndex, owner, mint, uiTokenAmount: { amount: amount.toString() } });

  /** What the stub chain does this test: how many simulations pass, what a withdrawal's simulation burns, and what landed. */
  let sim: { failAfter: number; builds: number; burn?: bigint };
  let landed: { err?: unknown; blockhash?: string; pre: ReturnType<typeof bal>[]; post: ReturnType<typeof bal>[] };
  let sharesAta: string;
  let tokenAta: string;

  const solanaRpc = () =>
    ({
      getAccountInfo: (a: string) => ({
        send: async () => ({ value: snapshot.accounts[String(a)] ? { data: [snapshot.accounts[String(a)]!.data, "base64"] } : { data: tokenAccount(String(a) === sharesAta ? solShares : 0n) }, context: { slot: BigInt(snapshot.slot) } }),
      }),
      getMultipleAccounts: (ks: string[]) => ({ send: async () => ({ value: ks.map((k) => ({ data: [snapshot.accounts[String(k)]!.data, "base64"] })), context: { slot: BigInt(snapshot.slot) } }) }),
      getLatestBlockhash: () => ({
        send: async () => {
          lastBlockhash = sameBlockhash ? BLOCKHASH : getBase58Decoder().decode(new Uint8Array(32).fill(++reads));
          return { value: { blockhash: lastBlockhash, lastValidBlockHeight: 1150n } };
        },
      }),
      getBlockHeight: () => ({ send: async () => 1000n }),
      getBalance: () => ({ send: async () => ({ value: 10_000_000n }) }),
      simulateTransaction: (_tx: string, cfg?: { accounts?: { addresses: string[] } }) => ({
        send: async () => {
          sim.builds++;
          const err = sim.builds > sim.failAfter ? { InstructionError: [1, { Custom: 6001 }] } : null;
          const accounts = (cfg?.accounts?.addresses ?? []).map((k) => ({ data: tokenAccount(k === sharesAta ? solShares - (sim.burn ?? 0n) : k === tokenAta ? (sim.burn ?? 0n) : 0n) }));
          return { context: { slot: BigInt(snapshot.slot) }, value: { err, logs: err ? ["Program log: Error Message: the vault refused it"] : [], unitsConsumed: 100_000n, accounts } };
        },
      }),
      getSignatureStatuses: () => ({ send: async () => ({ value: [landed.err ? { err: landed.err, confirmationStatus: "confirmed" } : { confirmationStatus: "confirmed" }] }) }),
      getTransaction: () => ({
        send: async () => ({ transaction: { message: { recentBlockhash: landed.blockhash ?? lastBlockhash, accountKeys: [SOL_ACCOUNT] } }, meta: { err: landed.err ?? null, preTokenBalances: landed.pre, postTokenBalances: landed.post } }),
      }),
    }) as never;

  /** A Solana deposit of 2.5 USDC that lands as built (on the last blockhash handed out): the asset falls by exactly
   * 2.5, and shares arrive. */
  const depositLanded = () => ({ pre: [bal(1, SOL_ACCOUNT, sol.asset.address, 5_000_000n)], post: [bal(1, SOL_ACCOUNT, sol.asset.address, 2_500_000n), bal(2, SOL_ACCOUNT, sol.sharesMint, 2_400_000n)] });
  const d = (over: Partial<ConnectDeps> = {}) => deps({ ttlMs: 10_000, legMinMs: 0, solanaRpc: solanaRpc(), ...over });

  beforeEach(async () => {
    sim = { failAfter: Infinity, builds: 0 };
    reads = 0;
    sameBlockhash = false;
    landed = depositLanded();
    sharesAta = String(await associatedTokenAccount(SOL_ACCOUNT, sol.sharesMint));
    tokenAta = String(await associatedTokenAccount(SOL_ACCOUNT, sol.asset.address));
  });

  async function acked(legs: string) {
    const { ack } = await plan({ legs }, d());
    await plan({ legs, ack }, d());
  }
  async function pageOf(before = 0) {
    for (let i = 0; i < 300 && opened.length <= before; i++) await new Promise((r) => setTimeout(r, 10));
    const u = new URL(opened.at(-1)!);
    return { u, s: u.searchParams.get("s")! };
  }
  const send = async (u: URL, s: string, body: Record<string, unknown>) =>
    (await fetch(`${u.origin}/result`, { method: "POST", headers: { "content-type": "application/json", origin: u.origin }, body: JSON.stringify({ s, ...body }) })).json() as Promise<Record<string, unknown>>;
  const info = async (u: URL, s: string) => (await fetch(`${u.origin}/info?s=${s}`)).json() as Promise<Record<string, unknown>>;

  const MIXED = `deposit ${vault.symbol} 0.6; deposit ${sol.symbol} 2.5; withdraw ${vault.symbol} 0.25`;

  it("EVM → Solana → EVM on ONE page: in order, the Solana leg built at its press and checked from what landed, the third leg only after it matched", async () => {
    await acked(MIXED);
    const run = plan({ run: true }, d());
    const { u, s } = await pageOf();
    const i0 = await info(u, s);
    expect(i0).toMatchObject({ account: ACCOUNT, solanaAccount: SOL_ACCOUNT, solanaWalletType: "external" });
    expect((i0["legs"] as Record<string, unknown>[]).map((l) => [l["family"], l["chainId"], l["receiver"]])).toEqual([
      ["evm", vault.chainId, ACCOUNT],
      ["solana", null, SOL_ACCOUNT],
      ["evm", vault.chainId, ACCOUNT],
    ]);
    // Leg 2 (Solana) cannot start before leg 1.
    expect((await send(u, s, { start: 2 }))["ok"]).toBe(false);
    await send(u, s, { start: 1 });
    await send(u, s, { index: 0, hash: h1 });
    expect(await send(u, s, { index: 1, hash: h2 })).toMatchObject({ ok: true, legDone: true });
    expect(await send(u, s, { start: 2 })).toMatchObject({ ok: true, started: 2 });
    const i2 = await info(u, s);
    expect(i2["current"]).toMatchObject({ leg: 2, chain: "solana", next: 0, kind: "deposit", account: SOL_ACCOUNT });
    // Leg 3 waits for the Solana leg's verdict.
    expect(await send(u, s, { start: 3 })).toMatchObject({ ok: false, reason: expect.stringMatching(/already in progress/) });
    const built = await send(u, s, { build: true });
    expect(built).toMatchObject({ ok: true, blockhash: lastBlockhash });
    expect(String(built["wire"]).length).toBeGreaterThan(0);
    expect(await send(u, s, { hash: SIG })).toMatchObject({ ok: true, finished: true, legDone: true, verdict: { verified: "matched" } });
    expect(await send(u, s, { start: 3 })).toMatchObject({ ok: true, started: 3 });
    expect(await send(u, s, { index: 0, hash: h3 })).toMatchObject({ ok: true, finished: true, planDone: true });
    const r = await run;
    expect(r["status"]).toBe("completed");
    expect((r["legs"] as { status: string; txs: { hash: string; verified: string }[] }[]).map((l) => [l.status, l.txs.map((t) => t.verified)])).toEqual([
      ["completed", ["matched", "matched"]],
      ["completed", ["matched"]],
      ["completed", ["matched"]],
    ]);
    expect(readPlan()!.legs[1]!.txs).toEqual([{ hash: SIG, verified: "matched" }]);
    expect(opened).toHaveLength(1);
  });

  it("a Solana-only plan runs on the page with only the Solana wallet connected", async () => {
    clearSession();
    writeFileSync(join(home, "connect-session-solana.json"), JSON.stringify({ account: SOL_ACCOUNT, walletType: "external", connectedAtIso: "2026-10-13T11:59:00Z" }));
    await acked(`deposit ${sol.symbol} 2.5`);
    const run = plan({ run: true }, d());
    const { u, s } = await pageOf();
    const i0 = await info(u, s);
    expect(i0["account"]).toBeUndefined();
    expect(i0["solanaAccount"]).toBe(SOL_ACCOUNT);
    await send(u, s, { start: 1 });
    await send(u, s, { build: true });
    expect(await send(u, s, { hash: SIG })).toMatchObject({ ok: true, finished: true, planDone: true });
    expect((await run)["status"]).toBe("completed");
  });

  const TWO_SOLANA = `deposit ${sol.symbol} 2.5; deposit ${sol.symbol} 2.5`;
  const SIG2 = getBase58Decoder().decode(new Uint8Array(64).fill(8));

  it("a transaction built for an earlier Solana leg does not complete a later one: its blockhash was never handed to that leg", async () => {
    await acked(TWO_SOLANA);
    const run = plan({ run: true }, d());
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    const first = String((await send(u, s, { build: true }))["blockhash"]);
    expect(await send(u, s, { hash: SIG })).toMatchObject({ ok: true, finished: true, legDone: true });
    await send(u, s, { start: 2 });
    expect((await send(u, s, { build: true }))["blockhash"]).not.toBe(first);
    // Another signature, for a transaction built with leg 1's blockhash: an older one of the same shape.
    landed = { ...depositLanded(), blockhash: first };
    const r2 = await send(u, s, { hash: SIG2 });
    expect(r2).toMatchObject({ ok: true, stop: true, verdict: { verified: "mismatch" } });
    expect(String((r2["verdict"] as { detail: string }).detail)).toMatch(/blockhash is not one handed to the page/);
    expect((await run)["status"]).toBe("stopped");
    expect(readPlan()!.legs.map((l) => [l.status, (l.txs ?? []).map((t) => [t.hash, t.verified])])).toEqual([
      ["completed", [[SIG, "matched"]]],
      ["stopped", [[SIG2, "mismatch"]]],
    ]);
  });

  it("two identical Solana legs built in one slot: the signature already on leg 1 does not complete leg 2", async () => {
    sameBlockhash = true;
    await acked(TWO_SOLANA);
    const run = plan({ run: true }, d());
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    await send(u, s, { build: true });
    expect(await send(u, s, { hash: SIG })).toMatchObject({ ok: true, finished: true, legDone: true });
    await send(u, s, { start: 2 });
    expect(await send(u, s, { build: true })).toMatchObject({ ok: true, blockhash: BLOCKHASH });
    // Same blockhash, same transaction: what landed on chain matches leg 2 byte for byte, but it is leg 1's.
    const r2 = await send(u, s, { hash: SIG });
    expect(r2).toMatchObject({ ok: true, stop: true, verdict: { verified: "mismatch" } });
    expect(String((r2["verdict"] as { detail: string }).detail)).toMatch(/is the transaction of an earlier step of this plan/);
    expect((await run)["status"]).toBe("stopped");
    expect(readPlan()!.legs.map((l) => [l.status, (l.txs ?? []).map((t) => [t.hash, t.verified])])).toEqual([
      ["completed", [[SIG, "matched"]]],
      ["stopped", [[SIG, "mismatch"]]],
    ]);
  });

  it("run leg by leg, two identical Solana legs built in one slot: the signature already on leg 1 does not complete leg 2", async () => {
    sameBlockhash = true;
    const { ack } = await plan({ legs: TWO_SOLANA }, d());
    const commands = ((await plan({ legs: TWO_SOLANA, ack }, d()))["legs"] as { command: string }[]).map((l) => l.command);
    const leg1 = runLeg(commands[0]!, d());
    const p1 = await pageOf();
    await send(p1.u, p1.s, { build: true });
    await send(p1.u, p1.s, { hash: SIG });
    expect((await leg1)["status"]).toBe("completed");
    // A real leg runs in its own process after the last one exited; here the first page's server may still hold its port.
    process.env["TREASURY_CONNECT_PORT"] = String(await freePort());
    const leg2 = runLeg(commands[1]!, d());
    const p2 = await pageOf(1);
    expect(await send(p2.u, p2.s, { build: true })).toMatchObject({ ok: true, blockhash: BLOCKHASH });
    const r2 = await send(p2.u, p2.s, { hash: SIG });
    expect(r2).toMatchObject({ ok: true, stop: true, verdict: { verified: "mismatch" } });
    expect(String((r2["verdict"] as { detail: string }).detail)).toMatch(/is the transaction of an earlier step of this plan/);
    expect((await leg2)["status"]).toBe("stopped");
    expect(readPlan()!.legs.map((l) => [l.status, (l.txs ?? []).map((t) => [t.hash, t.verified])])).toEqual([
      ["completed", [[SIG, "matched"]]],
      ["stopped", [[SIG, "mismatch"]]],
    ]);
  });

  it("refuses before any page opens when the plan has a Solana leg and no Solana wallet is connected", async () => {
    await acked(MIXED);
    rmSync(join(home, "connect-session-solana.json"));
    await expect(plan({ run: true }, d())).rejects.toThrow(/no Solana wallet is connected/);
    expect(opened).toEqual([]);
  });

  it("a Solana leg that fails on chain (the wallet's own compute limit ran out) is stopped as failed, and ends the plan", async () => {
    await acked(`deposit ${sol.symbol} 2.5; deposit ${vault.symbol} 0.6`);
    landed = { ...depositLanded(), err: { InstructionError: [3, "ComputationalBudgetExceeded"] } };
    const run = plan({ run: true }, d());
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    await send(u, s, { build: true });
    const r1 = await send(u, s, { hash: SIG });
    expect(r1).toMatchObject({ ok: true, stop: true, verdict: { verified: "reverted" } });
    expect(String((r1["verdict"] as { detail: string }).detail)).toMatch(/ComputationalBudgetExceeded/);
    const r = await run;
    expect(r["status"]).toBe("stopped");
    expect(readPlan()!.legs.map((l) => [l.status, (l.txs ?? []).map((t) => t.verified)])).toEqual([
      ["stopped", ["reverted"]],
      ["pending", []],
    ]);
    expect(readPlan()!.legs[0]!.reason).toMatch(/the deposit is reverted/);
  });

  it("a Solana leg whose transaction is refused at its own build press sent nothing; stopped there, the plan ends", async () => {
    await acked(`deposit ${sol.symbol} 2.5; deposit ${vault.symbol} 0.6`);
    // The start's gate simulation passes; the one at the operator's press fails.
    sim.failAfter = 1;
    const run = plan({ run: true }, d());
    const { u, s } = await pageOf();
    expect(await send(u, s, { start: 1 })).toMatchObject({ ok: true, started: 1 });
    expect(await send(u, s, { build: true })).toMatchObject({ ok: false, reason: expect.stringMatching(/the simulated deposit fails/) });
    // Nothing was handed to the wallet: the page's "Stop the plan here".
    await send(u, s, { rejected: true, declined: true, reason: "not prepared: this page could not prepare the step (the simulated deposit fails); the operator stopped the plan" });
    expect((await run)["status"]).toBe("stopped");
    expect(readPlan()!.legs.map((l) => [l.status, l.txs ?? []])).toEqual([
      ["stopped", []],
      ["pending", []],
    ]);
    expect(readPlan()!.legs[0]!.reason).toMatch(/^not prepared/);
  });

  it("a Solana withdrawal whose simulation would land partial is refused when its leg starts, before the wallet is asked", async () => {
    await acked(`withdraw ${sol.symbol} all`);
    // The whole position is 3 shares; the simulation burns 2.
    sim.burn = 2_000_000n;
    const run = plan({ run: true }, d());
    const { u, s } = await pageOf();
    expect(await send(u, s, { start: 1 })).toMatchObject({ ok: false, reason: expect.stringMatching(/^refused: the simulated withdrawal .* partial withdrawal/) });
    expect(readPlan()!.legs[0]!.status).toBe("pending");
    await send(u, s, { rejected: true, declined: true, reason: "not prepared: this page could not prepare the step; the operator stopped the plan" });
    await run;
    expect(readPlan()!.legs.map((l) => [l.status, l.txs ?? []])).toEqual([["stopped", []]]);
  });

  it("refuses before any page opens a Solana leg that no longer rebuilds to what was acknowledged: an amount, or a receiver", async () => {
    await acked(MIXED);
    const p = readPlan()!;
    writeFileSync(planPath(), JSON.stringify({ ...p, legs: p.legs.map((l, i) => (i === 1 ? { ...l, args: { ...l.args!, amount_usdc: "2.6" } } : l)) }));
    await expect(plan({ run: true }, d())).rejects.toThrow(/leg 2 is not what the operator acknowledged for the connected account 9xQe/);
    writeFileSync(planPath(), JSON.stringify({ ...p, legs: p.legs.map((l, i) => (i === 1 ? { ...l, args: { ...l.args!, receiver: "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T" } } : l)) }));
    await expect(plan({ run: true }, d())).rejects.toThrow(/leg 2 pays 4Nd1.*not the connected Solana account/);
    expect(opened).toEqual([]);
  });

  it("the Solana check at Start failed (another wallet, or no Solana account): leg 1 is stopped as not prepared, and nothing runs", async () => {
    await acked(MIXED);
    const run = plan({ run: true }, d());
    const { u, s } = await pageOf();
    await send(u, s, { rejected: true, unprepared: true, reason: "the Solana wallet check before the plan started: Rabby shows no Solana account on this page" });
    expect((await run)["status"]).toBe("stopped");
    const legs = readPlan()!.legs;
    expect(legs.map((l) => l.status)).toEqual(["stopped", "pending", "pending"]);
    expect(legs[0]!.reason).toBe("not prepared: the Solana wallet check before the plan started: Rabby shows no Solana account on this page");
    expect(legs[0]!.txs ?? []).toEqual([]);
  });

  it("a wallet error with no signature on a Solana leg leaves it 'may have been sent' (not_reported), never 'nothing sent'", async () => {
    await acked(`deposit ${sol.symbol} 2.5`);
    const run = plan({ run: true }, d());
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    await send(u, s, { build: true });
    await send(u, s, { rejected: true, reason: "the wallet returned an error without a transaction hash; it may or may not have been sent: Internal error" });
    expect((await run)["status"]).toBe("not_reported");
    expect(readPlan()!.legs[0]!.status).toBe("not_reported");
  });

  it("a single Solana deposit's ask is kept for the Solana account until its signature is on record", async () => {
    const args = { vault: sol.symbol, amount_usdc: "2.5", receiver: SOL_ACCOUNT };
    const first = await cmd("connect_deposit", args, d());
    const run = cmd("connect_deposit", { ...args, ack: first["ack"] }, d());
    const { u, s } = await pageOf();
    await send(u, s, { ask: 0, tab: "a" });
    expect(readAsked(SOL_ACCOUNT)).toMatchObject({ where: "Solana" });
    expect(await send(u, s, { ask: 0, tab: "b" }), "a reload or a second tab").toMatchObject({ ok: false, asked: true });
    await send(u, s, { build: true });
    expect(readAsked(SOL_ACCOUNT), "building the transaction answers nothing").toMatchObject({ where: "Solana" });
    await send(u, s, { rejected: true, reason: "the page lost its connection", hash: SIG, index: 0, tab: "a" });
    await run;
    expect(readAsked(SOL_ACCOUNT)).toBeUndefined();
  });

  it("a signature the page could not hand over is kept on the Solana leg as unverified", async () => {
    await acked(`deposit ${sol.symbol} 2.5`);
    const run = plan({ run: true }, d());
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    await send(u, s, { build: true });
    await send(u, s, { rejected: true, reason: "the page lost its connection", hash: SIG, index: 0 });
    expect((await run)["status"]).toBe("not_reported");
    const leg = readPlan()!.legs[0]!;
    expect(leg.reason).toMatch(/^may have been sent/);
    expect(leg.txs).toEqual([{ hash: SIG, verified: "unverified" }]);
  });

  it("the time limit while a Solana transaction is in the wallet: not_reported, and a signature that arrives later cannot overwrite it", async () => {
    await acked(`deposit ${sol.symbol} 2.5`);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const rpc = solanaRpc() as unknown as Record<string, unknown>;
    const slow = { ...rpc, getSignatureStatuses: () => ({ send: async () => (await gate, { value: [{ confirmationStatus: "confirmed" }] }) }) };
    const run = plan({ run: true }, d({ ttlMs: 1500, solanaRpc: slow as never }));
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    await send(u, s, { build: true });
    const late = send(u, s, { hash: SIG }).catch(() => undefined);
    expect((await run)["status"]).toBe("not_reported");
    release();
    await late;
    await new Promise((r) => setTimeout(r, 50));
    expect(readPlan()!.legs.map((l) => l.status)).toEqual(["not_reported"]);
  });

  it("a plan replaced while a Solana transaction is in the wallet: the outcome stays on the run's own plan, and the newer plan is untouched", async () => {
    await acked(`deposit ${sol.symbol} 2.5; deposit ${vault.symbol} 0.6`);
    const run = plan({ run: true }, d());
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    await send(u, s, { build: true });
    const newer = await plan({ legs: `deposit ${vault.symbol} 0.7` }, d());
    expect(await send(u, s, { hash: SIG })).toMatchObject({ ok: true, legDone: true });
    const r = await run;
    expect(r["status"]).toBe("stopped");
    expect((r["legs"] as { status: string; txs: unknown[] }[]).map((l) => [l.status, l.txs])).toEqual([
      ["completed", [{ hash: SIG, verified: "matched" }]],
      ["stopped", []],
    ]);
    const p = readPlan()!;
    expect(p.code).toBe(newer["ack"]);
    expect(p.legs.map((l) => [l.status, l.txs ?? []])).toEqual([["pending", []]]);
  });

  it("a plan cleared by disconnecting while a Solana transaction is in the wallet: the run still reports what landed", async () => {
    await acked(`deposit ${sol.symbol} 2.5; deposit ${vault.symbol} 0.6`);
    const run = plan({ run: true }, d());
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    await send(u, s, { build: true });
    clearSession();
    expect(await send(u, s, { hash: SIG })).toMatchObject({ ok: true, legDone: true });
    const r = await run;
    expect((r["legs"] as { status: string; txs: unknown[] }[]).map((l) => [l.status, l.txs.length])).toEqual([
      ["completed", 1],
      ["stopped", 0],
    ]);
    expect(readPlan()).toBeUndefined();
  });

  it("a build still running when the page stops the leg is refused: no transaction reaches a stopped leg", async () => {
    await acked(`deposit ${sol.symbol} 2.5; deposit ${vault.symbol} 0.6`);
    let reading!: () => void;
    const inBuild = new Promise<void>((r) => (reading = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const rpc = solanaRpc() as unknown as Record<string, () => { send: () => Promise<unknown> }>;
    let blockhashReads = 0;
    // The start's gate reads a blockhash first; the operator's press reads the second, which waits here.
    const slow = { ...rpc, getLatestBlockhash: () => ({ send: async () => (++blockhashReads > 1 && (reading(), await gate), rpc["getLatestBlockhash"]!().send()) }) };
    const run = plan({ run: true }, d({ solanaRpc: slow as never }));
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    const build = send(u, s, { build: true });
    await inBuild;
    await send(u, s, { rejected: true, declined: true, reason: "declined in the wallet; the operator stopped the plan" });
    release();
    expect(await build).toEqual({ ok: false, reason: "the plan was stopped on the page while this step was being prepared" });
    await run;
    expect(readPlan()!.legs.map((l) => l.status)).toEqual(["stopped", "pending"]);
  });

  it("a plan file whose Solana leg names an EVM vault is refused before any page opens, saying so", async () => {
    await acked(MIXED);
    const p = readPlan()!;
    writeFileSync(planPath(), JSON.stringify({ ...p, legs: p.legs.map((l, i) => (i === 1 ? { ...l, args: { ...l.args!, vault: vault.symbol } } : l)) }));
    await expect(plan({ run: true }, d())).rejects.toThrow(new RegExp(`leg 2 names ${vault.symbol}, which is not a vault on Solana`));
    expect(opened).toEqual([]);
  });

  it("a leg stopped on the page before its transaction was asked for: stopped, nothing built for the wallet, the next leg never runs", async () => {
    await acked(`deposit ${sol.symbol} 2.5; deposit ${vault.symbol} 0.6`);
    const run = plan({ run: true }, d());
    const { u, s } = await pageOf();
    await send(u, s, { start: 1 });
    await send(u, s, { rejected: true, declined: true, reason: "declined in the wallet; the operator stopped the plan" });
    await run;
    expect(readPlan()!.legs.map((l) => l.status)).toEqual(["stopped", "pending"]);
    // Only the start's gate simulation ran.
    expect(sim.builds).toBe(1);
  });
});
