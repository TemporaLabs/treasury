/**
 * The client's calls are dotted groups (`m.requests.get(...)`). The stand-ins in these tests answer by one short name
 * per call (`status`), so their logs and tables read the same as before: `asDotted` routes each dotted call to it.
 */
const SHORT: Record<string, string> = {
  "products.list": "products",
  "products.get": "product",
  "positions.list": "positions",
  "accounts.get": "account",
  "quotes.create": "quote",
  "deposits.prepare": "deposit",
  "withdrawals.prepare": "withdraw",
  "requests.steps.submit": "submit",
  "requests.get": "status",
  "requests.lookup": "status_lookup",
  "requests.cancel": "cancel",
  "signIn.challenge": "sign_in_challenge",
  "signIn.verify": "sign_in_verify",
  "signIn.revoke": "sign_in_revoke",
};

/** A client whose dotted calls reach `flat`, a stand-in answering by short name. */
export function asDotted<T>(flat: object, path: string[] = []): T {
  const call = (...args: unknown[]) => {
    const full = path.join(".");
    // Only the client's own dotted names: an old one-word name (`m.deposit`) must fail here, as it would for real.
    const short = SHORT[full];
    if (short === undefined) throw new Error(`the client has no ${full}`);
    const fn = (flat as Record<string, unknown>)[short];
    if (typeof fn !== "function") throw new Error(`the stand-in has no ${full}`);
    return (fn as (...a: unknown[]) => unknown)(...args);
  };
  return new Proxy(call, {
    get: (_t, key) => (typeof key === "symbol" || key === "then" ? undefined : asDotted(flat, [...path, key])),
  }) as T;
}
