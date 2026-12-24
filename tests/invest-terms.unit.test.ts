/** `portfolioTerms`: what an owner reads before a portfolio deposit, from the product the API lists. */
import { describe, expect, it } from "vitest";
import { PORTFOLIO_DISCLOSURES } from "../src/disclosures.js";
import { portfolioTerms, termsToDeposit, type Portfolio } from "../src/invest/terms.js";

const p = (o: Record<string, unknown> = {}) => ({ id: "p", kind: "portfolio", status: "live", terms: { swapFeePct: 0.3, platformFeeConfirmed: true }, ...o }) as unknown as Portfolio;

const CONFIRMED = "Platform fee: confirmed, but its amount is not listed. A deposit is refused until it is.";

describe("portfolioTerms", () => {
  it("gives the fee the API lists, then what every portfolio deposit is told", () => {
    expect(portfolioTerms(p())).toEqual(["Trading fee: up to 0.30% of each trade.", CONFIRMED, ...PORTFOLIO_DISCLOSURES]);
  });

  it("says a missing fee is not set, and never reads it as no fee; a zero fee is shown as zero", () => {
    expect(portfolioTerms(p({ terms: { swapFeePct: null, platformFeeConfirmed: false } }))!.slice(0, 2)).toEqual([
      "Trading fee: not set yet. The Tempora API lists no figure for this portfolio.",
      "Platform fee: not confirmed yet.",
    ]);
    expect(portfolioTerms(p({ terms: { swapFeePct: 0, platformFeeConfirmed: true } }))![0]).toBe("Trading fee: 0.00% of each trade.");
  });

  it.each([
    [0.004, "0.004"],
    [0.304, "0.304"],
    [0.0000001, "0.0000001"],
    [1.5, "1.50"],
    [100, "100.00"],
  ])("shows a fee of %d as the API gives it, never lower", (swapFeePct, shown) => {
    expect(portfolioTerms(p({ terms: { swapFeePct, platformFeeConfirmed: true } }))![0]).toBe(`Trading fee: up to ${shown}% of each trade.`);
  });

  it("passes on the portfolio's own terms and warnings, and a status that is not live", () => {
    const t = portfolioTerms(p({ status: "invite-only", warnings: ["Beta."], terms: { swapFeePct: 0.3, platformFeeConfirmed: true, text: "Terms text." } }));
    expect(t).toEqual(["Trading fee: up to 0.30% of each trade.", CONFIRMED, "Terms text.", "This portfolio's status is invite-only. Any deposit is real money.", "Beta.", ...PORTFOLIO_DISCLOSURES]);
  });

  it.each([
    ["no terms", { terms: undefined }],
    ["no fee field", { terms: { platformFeeConfirmed: true } }],
    ["a fee that is not a number", { terms: { swapFeePct: "0.3", platformFeeConfirmed: true } }],
    ["a fee below zero", { terms: { swapFeePct: -1, platformFeeConfirmed: true } }],
    ["a fee above the whole trade", { terms: { swapFeePct: 100.01, platformFeeConfirmed: true } }],
    ["a fee that is no number at all", { terms: { swapFeePct: Number.NaN, platformFeeConfirmed: true } }],
    ["terms text that is not text", { terms: { swapFeePct: 0.3, platformFeeConfirmed: true, text: { en: "Terms" } } }],
    ["no status", { status: undefined }],
    ["warnings that are one text, not a list", { warnings: "Beta." }],
    ["a warning that is not text", { warnings: [{ en: "Beta." }] }],
    ["no word on the platform fee", { terms: { swapFeePct: 0.3 } }],
  ])("refuses a deposit when the answer carries %s", (_n, o) => {
    expect(portfolioTerms(p(o))).toBeUndefined();
    expect(() => termsToDeposit(p(o))).toThrow(/could not be read .* nothing is offered to sign/);
  });

  it("refuses a deposit while no trading fee is set, and still lists the portfolio with that said", () => {
    const none = p({ terms: { swapFeePct: null, platformFeeConfirmed: false } });
    expect(portfolioTerms(none)![0]).toContain("Trading fee: not set yet.");
    expect(() => termsToDeposit(none)).toThrow(/lists no trading fee for p yet, so nothing is offered to sign/);
  });

  it("refuses a deposit when the platform fee is confirmed without its amount, and still lists the portfolio with that said", () => {
    expect(portfolioTerms(p())).toContain(CONFIRMED);
    expect(() => termsToDeposit(p())).toThrow(/^refused: the platform fee of p is confirmed but its amount is not listed, so nothing is offered to sign\. Nothing was signed or sent\. Check for a newer version of Treasury$/);
  });

  it("offers a deposit while the platform fee is not confirmed, and says so", () => {
    expect(termsToDeposit(p({ terms: { swapFeePct: 0.3, platformFeeConfirmed: false } })).slice(0, 2)).toEqual(["Trading fee: up to 0.30% of each trade.", "Platform fee: not confirmed yet."]);
  });

  it("says what the provider's access is, a trade's path included", () => {
    expect(PORTFOLIO_DISCLOSURES[0]).toContain("During a trade, your money leaves your smart account and passes through accounts or contracts our partner uses.");
    expect(PORTFOLIO_DISCLOSURES.join(" ")).toContain("On the blockchain the partner's key can do more than trade; what keeps your funds in place is the partner's own systems and how it protects that key.");
  });
});
