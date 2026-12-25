/**
 * The `next` action the API puts on every request, worked out the way the API does for a stand-in answer that names none.
 * An answer that sets `next` itself, `undefined` included, is left as it is.
 */
type S = { stepId: string; state: string; kind: string; payload?: { generation?: number; expiresAt?: string } };

export function withNext<T>(v: T, now: number): T {
  const r = v as { steps?: S[]; state?: string; expiresAt?: string } | undefined;
  if (!r || !Array.isArray(r.steps) || r.state !== "requires_action" || "next" in r) return v;
  const over = (iso?: string) => iso !== undefined && Date.parse(iso) <= now;
  const ready = r.steps.filter((s) => s.state === "ready" && s.payload);
  const first = ready[0];
  const next = !first
    ? { kind: "wait", retryAfterMs: 0 }
    : over(r.expiresAt) || over(first.payload!.expiresAt)
      ? { kind: "expired", startAgain: true }
      : first.kind === "send_transaction"
        ? { kind: "send", stepId: first.stepId, generation: first.payload!.generation }
        : { kind: "sign", stepIds: ready.filter((s) => s.kind !== "send_transaction").map((s) => s.stepId) };
  return { ...v, next };
}
