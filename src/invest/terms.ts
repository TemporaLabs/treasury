/**
 * A portfolio's fee and terms, as the owner reads them on the signing page before anything is signed for a deposit. The
 * figures are the ones the Tempora API lists for the portfolio now. A figure the API says is not set is shown as not set,
 * never left out, so an owner does not read silence as "no fee"; terms that cannot be read, that set no trading fee, or
 * that confirm a platform fee without its amount (the API has no field for one) stop the deposit.
 */
import type { Client } from "@temporalabs/client";
import { PORTFOLIO_DISCLOSURES } from "../disclosures.js";

/** A product as the API lists it. */
export type Portfolio = Extract<Awaited<ReturnType<Client["products"]["list"]>>, { ok: true }>["body"]["products"][number];

/** A percentage as the API gives it, to at least two decimals and never rounded: a fee is not shown lower than it is. */
const pct = (n: number): string => (Number(n.toFixed(2)) === n ? n.toFixed(2) : n.toLocaleString("en-US", { maximumSignificantDigits: 17 }));

const isFee = (n: unknown): n is number => typeof n === "number" && n >= 0 && n <= 100;
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** One line each, in the order the page shows them; undefined when the API's answer does not carry terms that can be read. */
export function portfolioTerms(p: Portfolio): string[] | undefined {
  const { swapFeePct: fee, platformFeeConfirmed, text } = (p.terms as Partial<Portfolio["terms"]> | undefined) ?? {};
  const warnings = p.warnings ?? [];
  if (!(fee === null || isFee(fee)) || typeof platformFeeConfirmed !== "boolean") return undefined;
  if (typeof p.status !== "string" || !(text === undefined || typeof text === "string") || !isTexts(warnings)) return undefined;
  return [
    fee !== null ? `Trading fee: ${fee > 0 ? "up to " : ""}${pct(fee)}% of each trade.` : "Trading fee: not set yet. The Tempora API lists no figure for this portfolio.",
    platformFeeConfirmed ? "Platform fee: confirmed, but its amount is not listed. A deposit is refused until it is." : "Platform fee: not confirmed yet.",
    ...(text ? [text] : []),
    ...(p.status === "live" ? [] : [`This portfolio's status is ${p.status}. Any deposit is real money.`]),
    ...warnings,
    ...PORTFOLIO_DISCLOSURES,
  ];
}

/** The terms a deposit is shown, or a refusal: nothing is put to the wallet without them. */
export function termsToDeposit(p: Portfolio): string[] {
  const terms = portfolioTerms(p);
  if (!terms) throw new Error(`refused: the fee and terms of ${p.id} could not be read from the Tempora API, so nothing is offered to sign. Nothing was signed or sent; try again later`);
  if (p.terms.swapFeePct === null) throw new Error(`refused: the Tempora API lists no trading fee for ${p.id} yet, so nothing is offered to sign. Nothing was signed or sent`);
  if (p.terms.platformFeeConfirmed) {
    throw new Error(`refused: the platform fee of ${p.id} is confirmed but its amount is not listed, so nothing is offered to sign. Nothing was signed or sent. Check for a newer version of Treasury`);
  }
  return terms;
}
