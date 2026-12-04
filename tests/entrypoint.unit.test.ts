import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "tsup";

/**
 * The bundle runs the CLI only when it IS the file Node was asked to run — decided by resolved-path
 * identity, never by the invoked name (see `isEntryPoint` in `src/cli.ts`).
 *
 * Each case runs `node <path> [args]` against the COMMITTED `dist/treasury.mjs` (what npm and the
 * plugin ship) and reads whether anything answered. "Answers" is the instrument: the row that must
 * run proves it fires, so the rows that must stay silent are measured, not assumed. Measured on the
 * 0.1.0 bundle, before the fix, the rows read the other way round wherever the invoked NAME rather
 * than the file decided.
 */

const BUNDLE = resolve(__dirname, "../dist/treasury.mjs");
const VERSION = (JSON.parse(readFileSync(resolve(__dirname, "../package.json"), "utf8")) as { version: string }).version;

/** Run `node [...flags] <entry> [...args]` to completion and return what came back. */
/** A command that reads only the embedded registry: no RPC, no API. */
const REGISTRY_READ = ["earn", "terms", "--chain", "solana"];

function run(entry: string, args: string[] = [], flags: string[] = []): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolvePromise) => {
    const p = spawn("node", [...flags, entry, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => p.kill("SIGKILL"), 15_000);
    p.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ stdout, stderr, code });
    });
  });
}

describe("the bundle runs the CLI only when it is the entry file", () => {
  let dir: string;
  let bin: string; // an extensionless symlink named like npm's bin, pointing at the bundle
  let linked = true; // false only where this account may not make a symlink (Windows without Developer Mode)
  let importer: string; // a script that imports the bundle without being it

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "treasury-entry-"));
    bin = join(dir, "treasury");
    try {
      symlinkSync(BUNDLE, bin);
    } catch (e) {
      if (process.platform !== "win32" || (e as NodeJS.ErrnoException).code !== "EPERM") throw e;
      linked = false;
    }
    importer = join(dir, "importer.mjs");
    writeFileSync(importer, `import ${JSON.stringify(pathToFileURL(BUNDLE).href)};\n`);
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("control: run by its real path (the plugin's launch path) it answers --version", async () => {
    const r = await run(BUNDLE, ["--version"]);
    expect(r.stdout.trim()).toBe(VERSION);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
  });

  it("run through an extensionless symlink named `treasury` — npm's bin shape — it answers --version", async ({ skip }) => {
    skip(!linked, "this account may not make a symlink");
    const r = await run(bin, ["--version"]);
    expect(r.stdout.trim()).toBe(VERSION);
    expect(r.stderr).toBe("");
  });

  it("run through that symlink with `--preserve-symlinks-main`, it still reports its OWN version and registry", async ({ skip }) => {
    skip(!linked, "this account may not make a symlink");
    // With the flag, import.meta.url is the symlink's path, not the bundle's. The version and registry are
    // inlined into the bundle, so nothing is resolved from the symlink's directory (a consumer's node_modules/).
    const version = await run(bin, ["--version"], ["--preserve-symlinks-main"]);
    expect(version.stderr).toBe("");
    expect(version.stdout.trim()).toBe(VERSION);
    // `--chain` lists the chains that have a vault in the registry, and falls back to the EVM chains alone when the
    // registry does not load: "solana" in it means the embedded registry loaded. (`earn vaults` asks the Tempora API,
    // which no unit test may reach.)
    const help = await run(bin, ["earn", "--help"], ["--preserve-symlinks-main"]);
    expect(help.stderr).toBe("");
    expect(help.code).toBe(0);
    expect(help.stdout).toMatch(/which chain: [^\n]*base[^\n]*solana/);
  });

  it("imported by an unrelated script, it does NOT run: no output, clean exit", async () => {
    const r = await run(importer, ["--version"]);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
  });

  it("preloaded with `--import` ahead of another entry, it does NOT run", async () => {
    // import.meta.url is the bundle, process.argv[1] is the other entry: the guard reads "not me".
    const other = join(dir, "other.mjs");
    writeFileSync(other, "");
    const r = await run(other, ["--version"], ["--import", pathToFileURL(BUNDLE).href]);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
  });
});

/**
 * The commands build their schemas from the registry (the `chain` flag lists the chains that have a
 * vault). A registry that does not parse must not stop the CLI from answering `--help`: a CLI that
 * dies before printing anything leaves an agent nothing to report, while one that runs can say which
 * registry rule was broken. The registry is inlined at build time, so the broken one is fed in by
 * bundling the CLI from source with the registry import pointed at a broken copy: the same source and the same
 * bundler settings as `tsup.config.ts`, a different embedded registry.
 */
describe("a registry that does not parse is reported by the commands, not by the CLI failing to start", () => {
  const roots: string[] = [];
  const bundleWith = async (registry: unknown): Promise<string> => {
    const root = mkdtempSync(join(tmpdir(), "treasury-badreg-"));
    roots.push(root);
    const registryFile = join(root, "vaults.json");
    writeFileSync(registryFile, JSON.stringify(registry));
    await build({
      config: false,
      entry: { treasury: resolve(__dirname, "../src/cli.ts") },
      outDir: join(root, "out"),
      format: ["esm"],
      outExtension: () => ({ js: ".mjs" }),
      platform: "node",
      target: "node22",
      noExternal: [/.*/],
      silent: true,
      esbuildPlugins: [{ name: "embedded-registry", setup: (b) => b.onResolve({ filter: /registry\/vaults\.json$/ }, () => ({ path: registryFile })) }],
    });
    return join(root, "out/treasury.mjs");
  };
  const shipped = () => JSON.parse(readFileSync(resolve(__dirname, "../registry/vaults.json"), "utf8")) as { vaults: { chainId: number; isDefault: boolean }[] };

  afterAll(() => {
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  });

  // Each case runs `earn terms --chain solana`, which reads the registry and nothing else: `earn vaults` asks the
  // Tempora API, which no unit test may reach.
  it("control: the same build with the SHIPPED registry answers from it", async () => {
    const r = await run(await bundleWith(shipped()), REGISTRY_READ);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
  }, 60_000);

  it("no vault on the default chain: the schema alone accepts it, so the LOAD refuses it and names the cause", async () => {
    // One default per chain that HAS a vault is all the schema can hold. An Arbitrum-only registry
    // passes it — and then a call would fail with an error about a chain nobody asked for.
    const arbOnly = shipped();
    arbOnly.vaults = arbOnly.vaults.filter((v) => v.chainId === 42161);
    expect(arbOnly.vaults.length, "premise: the shipped registry has a vault on a second chain").toBeGreaterThan(0);
    const r = await run(await bundleWith(arbOnly), REGISTRY_READ);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect((JSON.parse(r.stderr) as { error: string }).error).toMatch(/the registry has no vault on Base, which config\/earn\.ts names as the default chain/);
  }, 60_000);

  it("two defaults on one chain: the CLI still lists its commands, and the command names the broken rule", async () => {
    const bad = shipped();
    for (const v of bad.vaults) if (v.chainId === 8453) v.isDefault = true; // two Base defaults
    const cli = await bundleWith(bad);
    const help = await run(cli, ["earn", "--help"]);
    expect(help.code, `the CLI did not answer --help: ${help.stderr}`).toBe(0);
    expect((JSON.parse(help.stdout) as { commands: unknown[] }).commands).toHaveLength(9);
    const r = await run(cli, REGISTRY_READ);
    expect(r.code).toBe(1);
    expect((JSON.parse(r.stderr) as { error: string }).error).toMatch(/exactly one vault per chain must be isDefault; chain 8453 has [23]/);
  }, 60_000);
});
