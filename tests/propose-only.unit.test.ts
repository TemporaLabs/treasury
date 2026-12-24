import { apiHost } from "../src/invest/api.js";
import { getAddress } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { run } from "../src/cli.js";
import { buildCommands } from "../src/earn/commands.js";
import { buildConnectCommands } from "../src/connect/commands.js";
import { buildInvestCommands } from "../src/invest/commands.js";
import { serveOnce } from "../src/connect/http.js";
import { proposeOnly, proposeOnlyRefusal } from "../src/propose-only.js";

type Class = "read" | "prepare" | "refused";
const list = JSON.parse(readFileSync(resolve(__dirname, "../registry/propose-only.json"), "utf8")) as {
  schema: number;
  commands: Record<string, { class: Class; flags: Record<string, Class> }>;
};
const OWNER = "0x00000000000000000000000000000000000000aa";
const TX = `0x${"11".repeat(32)}`;
const TOOLS = { ...buildCommands(), ...buildConnectCommands(), ...buildInvestCommands() };
const words = (tool: string) => [tool.split("_")[0]!, tool.slice(tool.indexOf("_") + 1)];
const on = (v = "1") => void (process.env["TREASURY_PROPOSE_ONLY"] = v);

let fetched: ReturnType<typeof vi.spyOn>;
let home: string;
beforeEach(() => {
  fetched = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
  home = mkdtempSync(join(tmpdir(), "treasury-propose-"));
  process.env["TREASURY_CONNECT_HOME"] = home;
  process.env["TREASURY_CONNECT_NO_OPEN"] = "1";
});
afterEach(() => {
  delete process.env["TREASURY_PROPOSE_ONLY"];
  delete process.env["TREASURY_CONNECT_NO_OPEN"];
  fetched.mockRestore();
  rmSync(home, { recursive: true, force: true });
});

const connected = () => writeFileSync(join(home, "connect-session.json"), JSON.stringify({ account: OWNER, walletType: "external", connectedAtIso: new Date().toISOString() }));

describe("the list", () => {
  it("names every command and every flag `--help` prints, and nothing else", async () => {
    const help: Record<string, string[]> = {};
    for (const skill of ["earn", "connect", "invest"]) {
      const { commands } = JSON.parse((await run([skill, "--help"])).stdout!) as { commands: { tool: string; flags: { flag: string }[] }[] };
      for (const c of commands) help[c.tool] = c.flags.map((f) => f.flag).sort();
    }
    expect(Object.keys(help).length).toBeGreaterThan(15);
    expect(Object.fromEntries(Object.entries(list.commands).map(([k, v]) => [k, Object.keys(v.flags).sort()]))).toEqual(help);
    expect(list.schema).toBe(1);
  });

  it("refuses exactly the commands that open a page, report a transaction or change what is kept, and --cancel", () => {
    const refused = Object.entries(list.commands).filter(([, c]) => c.class === "refused").map(([k]) => k).sort();
    expect(refused).toEqual(["connect_deposit", "connect_disconnect", "connect_plan", "connect_status", "connect_wallet", "connect_withdraw", "earn_submit", "invest_deposit", "invest_withdraw"]);
    const flags = Object.entries(list.commands).flatMap(([k, c]) => (c.class === "refused" ? [] : Object.entries(c.flags).filter(([, f]) => f === "refused").map(([f]) => `${k} ${f}`)));
    expect(flags.sort()).toEqual(["earn_request --cancel", "invest_request --cancel"]);
    for (const c of Object.values(list.commands)) for (const f of [c.class, ...Object.values(c.flags)]) expect(["read", "prepare", "refused"]).toContain(f);
  });
});

describe("the setting", () => {
  it("is off when unset, empty or 0, and on at 1", () => {
    expect(proposeOnly()).toBe(false);
    for (const v of ["", " ", "0"]) { on(v); expect(proposeOnly(), JSON.stringify(v)).toBe(false); }
    on("1");
    expect(proposeOnly()).toBe(true);
  });

  it("refuses every command on any other value, without repeating it; help and the version still answer", async () => {
    for (const v of ["true", "yes", "on", "off", "false", "2", "01", "${TREASURY_PROPOSE_ONLY}"]) {
      on(v);
      for (const tool of Object.keys(TOOLS)) {
        const r = await run(words(tool));
        expect(r.code, `${v} ${tool}`).toBe(1);
        expect(JSON.parse(r.stderr!).error, `${v} ${tool}`).toMatch(/^TREASURY_PROPOSE_ONLY must be 1 \(on\) or 0 \(off\)/);
      }
      for (const argv of [["--version"], ["--help"], ["earn", "--help"], ["connect", "wallet", "--help"]]) expect((await run(argv)).code, argv.join(" ")).toBe(0);
    }
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe("with the setting on", () => {
  beforeEach(() => on());

  it("every refused command is refused before its flags are read, with nothing fetched and nothing written", async () => {
    const refused = Object.entries(list.commands).filter(([, c]) => c.class === "refused").map(([k]) => k);
    for (const tool of refused) {
      for (const argv of [words(tool), [words(tool)[0]!, words(tool)[1]!.replaceAll("_", "-")], [...words(tool), "--no-such-flag"]]) {
        const r = await run(argv);
        expect(r.code, argv.join(" ")).toBe(1);
        expect(JSON.parse(r.stderr!), argv.join(" ")).toEqual({ error: expect.stringMatching(/^refused: .*TREASURY_PROPOSE_ONLY is on/), refused: "propose_only", command: tool });
      }
    }
    expect(fetched).not.toHaveBeenCalled();
    expect(existsSync(join(home, "connect-session.json"))).toBe(false);
  });

  it("connect disconnect leaves the connected wallet in place", async () => {
    connected();
    expect((await run(["connect", "disconnect"])).code).toBe(1);
    expect(existsSync(join(home, "connect-session.json"))).toBe(true);
  });

  it("--cancel is refused on both request commands; reading the same request is not", async () => {
    connected();
    for (const skill of ["earn", "invest"]) {
      const r = await run([skill, "request", "--request_id", "req_1", "--cancel"]);
      expect(JSON.parse(r.stderr!)).toMatchObject({ refused: "propose_only", command: `${skill}_request` });
      expect(fetched).not.toHaveBeenCalled();
      const read = await run([skill, "request", "--tx-hash", TX]);
      expect(read.stderr ?? "", skill).not.toContain('"refused"');
      expect(fetched, skill).toHaveBeenCalled(); // the read went out to the API
      fetched.mockClear();
    }
  });

  it("a page refused partway through a read is marked like every other refusal", async () => {
    connected();
    const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
    const [now, end] = [iso(Date.now()), iso(Date.now() + 300_000)];
    const nonce = "0123456789abcdef0123456789abcdef";
    const message = ["Tempora sign-in", `Host: ${apiHost()}`, "Client: treasury-cli", `Owner: ${getAddress(OWNER)}`, `Nonce: ${nonce}`, `Issued: ${now}   Expires: ${end}`].join("\n");
    fetched.mockImplementation(async () => new Response(JSON.stringify({ message, nonce, expiresAt: end }), { status: 200, headers: { "content-type": "application/json" } }));
    const r = await run(["invest", "request", "--tx-hash", TX]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stderr!)).toEqual({ refused: "propose_only", command: "invest_request", error: expect.stringMatching(/no page was opened and nothing was signed/) });
  });

  it("every other command reaches its own handler", async () => {
    for (const [tool, c] of Object.entries(list.commands)) {
      if (c.class === "refused") continue;
      expect(proposeOnlyRefusal(tool, Object.entries(c.flags).filter(([, f]) => f !== "refused").map(([f]) => f.slice(2))), tool).toBeUndefined();
    }
    const r = await run(["earn", "status"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout!)).toMatchObject({ mode: "health", apiStatus: "unreachable" });
  });

  it("an answer that names a refused command says the owner runs it with the setting off", async () => {
    for (const skill of ["earn", "invest"]) expect((await run([skill, "balance"])).stderr, skill).toMatch(/treasury connect wallet.*the owner runs that one, with TREASURY_PROPOSE_ONLY off/);
    delete process.env["TREASURY_PROPOSE_ONLY"];
    expect((await run(["invest", "balance"])).stderr).not.toContain("TREASURY_PROPOSE_ONLY");
  });

  it("a command or a flag the list does not name is refused, inherited names included", () => {
    for (const tool of ["earn_new_thing", "constructor", "toString", "__proto__"]) expect(proposeOnlyRefusal(tool, []), tool).toMatch(/^refused: /);
    for (const flag of ["new_flag", "constructor"]) expect(proposeOnlyRefusal("earn_balance", [flag]), flag).toMatch(/does not take/);
  });

  it("no page starts, whichever command asks for one", async () => {
    const flow = { mode: "confirm" as const, ttlMs: 500, html: () => "", csp: "", assets: {}, info: () => ({}), accept: async () => ({ ok: true as const, final: true as const, value: 1 }), ports: [0] };
    await expect(serveOnce(flow)).rejects.toThrow(/TREASURY_PROPOSE_ONLY is on, so no page was opened/);
    on("0");
    const h = await serveOnce(flow);
    h.close();
    await h.done;
  });
});

describe("preparing again", () => {
  it("every command that prepares a deposit or a withdrawal (a plan, for each leg) says it replaces an earlier unsigned one, and no other does", () => {
    const say = Object.entries(TOOLS).filter(([, c]) => /PREPARING AGAIN REPLACES/.test(c.description)).map(([k]) => k).sort();
    expect(say).toEqual(["connect_deposit", "connect_plan", "connect_withdraw", "earn_prepare_deposit", "earn_prepare_withdraw", "invest_deposit", "invest_withdraw"]);
    for (const t of say) expect(TOOLS[t as keyof typeof TOOLS]!.description, t).toMatch(/the money could then move twice: have the operator close any earlier signing page or wallet prompt first/);
  });
});
