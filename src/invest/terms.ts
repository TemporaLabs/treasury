/**
 * A portfolio's fee and terms, as the owner reads them on the signing page before anything is signed for a deposit. The
 * figures are the ones the Tempora API lists for the portfolio now; what it does not give is said to be missing, never
 * left out, so an owner does not read silence as "no fee".
 */
import type { Client } from "@temporalabs/client";
import { PORTFOLIO_DISCLOSURES } from "../disclosures.js";

/** A product as the API lists it. */
export type Portfolio = Extract<Awaited<ReturnType<Client["products"]["list"]>>, { ok: true }>["body"]["products"][number];

/** One line each, in the order the page shows them. */
export function portfolioTerms(p: Portfolio): string[] {
  const { swapFeePct: fee, platformFeeConfirmed, text } = p.terms;
  return [
    typeof fee === "number" && Number.isFinite(fee) ? `Trading fee: ${fee.toFixed(2)}% of each trade.` : "Trading fee: not set yet. The Tempora API lists no figure for this portfolio.",
    ...(platformFeeConfirmed ? [] : ["Platform fee: not confirmed yet."]),
    ...(text ? [text] : []),
    ...(p.status === "live" ? [] : [`This portfolio's status is ${p.status}, not live.`]),
    ...(p.warnings ?? []),
    ...PORTFOLIO_DISCLOSURES,
  ];
}
