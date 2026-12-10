/**
 * What the connect page hands the wallet for an EVM send, evaluated rather than read: each view's
 * `eth_sendTransaction` params are taken from its source and run against a stand-in transaction, chain and gas
 * estimate. That pins the whole request at every site: the transaction's own fields, the chain id in hex, and the
 * gas as the estimate times 1.5, rounded down, in hex, with the keys in the order the wallet receives them.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { withChainAndGas } from "../connect-page/src/send.js";

const dir = join(import.meta.dirname, "..", "connect-page", "src");
const SEND = 'method: "eth_sendTransaction", params: [';

/** The text inside the `params: [...]` of the one `eth_sendTransaction` request in a view. */
function sendParams(file: string): string {
  const text = readFileSync(join(dir, file), "utf8");
  const at = text.indexOf(SEND);
  expect(at, `${file} sends a transaction`).toBeGreaterThan(-1);
  expect(text.indexOf(SEND, at + 1), `${file} sends from one place`).toBe(-1);
  let depth = 1;
  let i = at + SEND.length;
  for (; depth > 0; i++) {
    if (text[i] === "[") depth++;
    else if (text[i] === "]") depth--;
  }
  return text.slice(at + SEND.length, i - 1);
}

/** Functions the params expression may call, by the name the view uses. */
const helpers: Record<string, unknown> = { withChainAndGas };

const tx = { from: "0xF00", to: "0x7000", data: "0xda7a", value: "0x1" };
const info = { chainId: 8453 };
const leg = { chainId: 42161 };
const run = (expr: string, est: bigint): string =>
  JSON.stringify(new Function("tx", "info", "leg", "est", ...Object.keys(helpers), `return [${expr}];`)(tx, info, leg, est, ...Object.values(helpers)));

const ESTIMATES: [bigint, string][] = [
  [21_000n, "0x7b0c"],
  [0n, "0x0"],
  [1n, "0x1"],
  [3n, "0x4"],
  [123_457n, "0x2d361"],
  [2n ** 200n, `0x${(3n * 2n ** 199n).toString(16)}`],
];

describe("the connect page's EVM send", () => {
  for (const [file, chainHex] of [
    ["main.tsx", "0x2105"],
    ["plan.tsx", "0xa4b1"],
    ["invest.tsx", "0x2105"],
  ] as const) {
    it(`${file} sends the transaction it built, on its chain, with the estimate times 1.5 as gas`, () => {
      const expr = sendParams(file);
      for (const [est, gas] of ESTIMATES) {
        expect(run(expr, est), `estimate ${est}`).toBe(JSON.stringify([{ ...tx, chainId: chainHex, gas }]));
      }
    });
  }

  it("no other page file sends a transaction", () => {
    const others = ["shared.tsx", "styles.ts", "send.ts"].map((f) => readFileSync(join(dir, f), "utf8"));
    for (const text of others) expect(text).not.toContain("eth_sendTransaction");
  });
});
