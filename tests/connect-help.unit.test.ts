/**
 * `treasury connect --help` and each command's own `--help`, byte for byte: every command's name, title, description and
 * flags, in the order the CLI lists them (without the version and the guide pointer, which names a path on this
 * machine). This is the text an agent reads to use these commands, so a change to how the connect commands are built
 * must leave it exactly as it was. A deliberate change regenerates the fixture with
 * `vitest run -u tests/connect-help.unit.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { run } from "../src/cli.js";

/** A help document without the fields that depend on the release or the machine. */
function stable(stdout: string | undefined): Record<string, unknown> {
  const { version: _version, guide: _guide, ...rest } = JSON.parse(stdout!) as Record<string, unknown>;
  return rest;
}

async function helpText(): Promise<string> {
  const top = await run(["connect", "--help"]);
  expect(top.code).toBe(0);
  const tools = (JSON.parse(top.stdout!) as { commands: { tool: string }[] }).commands.map((c) => c.tool);
  expect(tools.length).toBeGreaterThan(0);
  const each: Record<string, unknown> = {};
  for (const t of tools) {
    const r = await run(["connect", t.slice("connect_".length), "--help"]);
    expect(r.code).toBe(0);
    each[t] = stable(r.stdout);
  }
  return `${JSON.stringify({ top: stable(top.stdout), each }, null, 2)}\n`;
}

describe("connect help text", () => {
  it("is unchanged", async () => {
    await expect(await helpText()).toMatchFileSnapshot("./fixtures/help/connect.json");
  });
});
