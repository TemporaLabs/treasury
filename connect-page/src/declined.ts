/** How a wallet's error reads, and which of them is the owner's "no". Kept apart from the views so it can be tested alone. */

export const errText = (e: unknown) => (e instanceof Error ? e.message : typeof e === "object" && e && "message" in e ? String((e as { message: unknown }).message) : String(e));

/**
 * The owner's "no" in the wallet: EIP-1193 code 4001, or words that say the USER declined. Nothing was sent. Any other
 * refusal ("the node rejected the request: already known") may follow a send, so it is never read as a decline.
 */
export const rejected = (e: unknown) => {
  const code = typeof e === "object" && e && "code" in e ? (e as { code: unknown }).code : undefined;
  return code === 4001 || code === "ACTION_REJECTED" || /\buser (has )?(rejected|denied|declined|cancell?ed)\b/i.test(errText(e));
};
