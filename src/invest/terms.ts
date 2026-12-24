/**
 * A portfolio's fee and terms, as the owner reads them on the signing page before anything is signed for a deposit. The
 * figures are the ones the Tempora API lists for the portfolio now. A figure the API says is not set is shown as not set,
 * never left out, so an owner does not read silence as "no fee"; terms that cannot be read, or that set no trading fee,
 * stop the deposit.
 */
import type { Client } from "@temporalabs/client";
import { PORTFOLIO_DISCLOSURES } from "../disclosures.js";

/** A product as the API lists it. */
export type Portfolio = Extract<Awaited<ReturnType<Client["products"]["list"]>>, { ok: true }>["body"]["products"][number];

/** One line each, in the order the page shows them; undefined when the API's answer does not carry terms that can be read. */
export function portfolioTerms(p: Portfolio): string[] | undefined {
  const { swapFeePct: fee, platformFeeConfirmed, text } = (p.terms as Partial<Portfolio["terms"]> | undefined) ?? {};
  if (!(fee === null || (typeof fee === "number" && Number.isFinite(fee))) || typeof platformFeeConfirmed !== "boolean") return undefined;
  return [
    fee !== null ? `Trading fee: ${fee > 0 ? "up to " : ""}${fee.toFixed(2)}% of each trade.` : "Trading fee: not set yet. The Tempora API lists no figure for this portfolio.",
    ...(platformFeeConfirmed ? [] : ["Platform fee: not confirmed yet."]),
    ...(text ? [text] : []),
    ...(p.status === "live" ? [] : [`This portfolio's status is ${p.status}. Any deposit is real money.`]),
    ...(p.warnings ?? []),
    ...PORTFOLIO_DISCLOSURES,
  ];
}

/** The terms a deposit is shown, or a refusal: nothing is put to the wallet without them. */
export function termsToDeposit(p: Portfolio): string[] {
  const terms = portfolioTerms(p);
  if (!terms) throw new Error(`refused: the fee and terms of ${p.id} could not be read from the Tempora API, so nothing is offered to sign. Nothing was signed or sent; try again later`);
  if (p.terms.swapFeePct === null) throw new Error(`refused: the Tempora API lists no trading fee for ${p.id} yet, so nothing is offered to sign. Nothing was signed or sent`);
  return terms;
}
