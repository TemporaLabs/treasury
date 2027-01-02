/**
 * `accountNumber`: the expected addresses are the account factory's own answers (`getAddress(data, salt)`, read once from
 * BNB Chain), for made-up owners, so the derivation here is held to the contract that deploys the accounts.
 */
import { describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { accountNumber } from "../src/invest/account.js";
import { INVEST } from "../src/config/invest.js";

const A = getAddress("0x1111111111111111111111111111111111111111");
const B = getAddress("0x3333333333333333333333333333333333333333");

describe("an owner's smart account", () => {
  it.each([
    [A, 0, "0x1B95525DE01703aA5FD03998d7814C24eaa75781"],
    [A, 5, "0xfdA8DD94F6648c7254ca02a7CFdAA3363d780b73"],
    [B, 5, "0x74e5ec5DB944344FB5218646454d4a8dd06A8132"],
  ] as const)("%s number %i is the factory's own address for it", async (owner, n, account) => {
    expect(await accountNumber(owner, account)).toBe(n);
  });

  it("the last number searched is found, and the next is not; another owner's account never is", async () => {
    expect(INVEST.accountsSearched).toBe(100_000);
    expect(await accountNumber(A, "0xcD3A82dEF58482D8cF370F2016E36974804A1fa1")).toBe(99_999);
    expect(await accountNumber(A, getAddress("0x897039504507637124a411Ae3eee3773F590Dd87"))).toBeUndefined();
    expect(await accountNumber(B, "0xfdA8DD94F6648c7254ca02a7CFdAA3363d780b73")).toBeUndefined();
  }, 120_000);

  it("a long search says once that a check is running; a short one says nothing", async () => {
    const said: string[] = [];
    await accountNumber(A, "0xfdA8DD94F6648c7254ca02a7CFdAA3363d780b73", (a) => void said.push(a));
    expect(said).toEqual([]);
    await accountNumber(A, "0xcD3A82dEF58482D8cF370F2016E36974804A1fa1", (a) => void said.push(a));
    expect(said).toEqual(["0xcD3A82dEF58482D8cF370F2016E36974804A1fa1"]);
  }, 60_000);
});
