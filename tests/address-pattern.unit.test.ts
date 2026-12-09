import { describe, expect, it } from "vitest";
import type { Request } from "@temporalabs/client";
import { listedVault } from "../src/earn/api.js";
import { BNB_INFO } from "../src/invest/chain.js";
import { checkDeposit } from "../src/invest/deposit.js";
import { holdingOf } from "../src/invest/withdraw.js";

/**
 * Where a contract or account address is taken as typed or as the API gives it, one rule decides it: `0x` and exactly
 * 40 hex digits, in any case, and nothing around them.
 */
const HEX40 = "91bceba5fecb9e92d80f1845b55cc56621e9352f";
const ACCEPTED = [`0x${HEX40}`, `0x${HEX40.toUpperCase()}`, "0x91BcEbA5feCB9E92d80F1845B55cC56621E9352F"];
const REFUSED = [
  `0x${HEX40.slice(1)}`, // 39 digits
  `0x${HEX40}0`, // 41 digits
  `0X${HEX40}`, // upper-case prefix
  HEX40, // no prefix
  `0x${HEX40.slice(1)}g`, // not hex
  ` 0x${HEX40}`, // leading space
  `0x${HEX40}\n`, // trailing newline
  "",
];

const notOne = /a plan leg names its vault by contract address, and .* is not one/s;
const noAccount = "the request names no smart account for the transfer to pay";

describe("an address is 0x and 40 hex digits, at every site that checks one", () => {
  it("a plan leg's vault address", () => {
    for (const a of ACCEPTED) expect(() => listedVault([], a, undefined)).not.toThrow(notOne);
    for (const a of ACCEPTED) expect(() => listedVault([], a, undefined)).toThrow(); // no vault is listed at all
    for (const a of REFUSED) expect(() => listedVault([], a, undefined)).toThrow(notOne);
  });

  it("the smart account a deposit's transfer pays", () => {
    const req = (smartAccount: string) =>
      ({
        requestId: "r",
        steps: [{ stepId: "s1", kind: "send_transaction", state: "ready", payload: { to: "0x", data: "0x", value: "0" } }],
        smartAccount,
      }) as unknown as Request;
    for (const a of ACCEPTED) expect(checkDeposit(req(a), 1n)).not.toMatchObject({ reason: noAccount });
    for (const a of REFUSED) expect(checkDeposit(req(a), 1n)).toEqual({ ok: false, step: null, reason: noAccount });
  });

  it("the smart account a withdrawal is taken from", () => {
    const at = (smartAccount: string) => [{ product: "p", kind: "portfolio", smartAccount, balances: [] }] as never;
    for (const a of ACCEPTED) expect(() => holdingOf(at(a), "p")).not.toThrow();
    for (const a of REFUSED) expect(() => holdingOf(at(a), "p")).toThrow("refused: the API names no smart account for p; nothing to withdraw");
  });
});

describe("BNB Chain", () => {
  it("is chain 56, named BNB Chain", () => {
    expect(BNB_INFO).toMatchObject({ chainId: 56, name: "BNB Chain" });
  });
});
