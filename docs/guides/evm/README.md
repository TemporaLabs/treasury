# The EVM chains, read directly

> **Scope.** The `earn` and `connect` commands do not read an EVM chain themselves: they go through the Tempora API
> ([`../earn-api/`](../earn-api/README.md)), which lists the vaults, reads positions and quotes, prepares every step
> and reads how it landed. What this topic covers is the read-only client `src/client.ts` builds for those chains.
> `invest` makes two reads of its own on BNB Chain: the smart account's owner, before a deposit's transfer and before a
> withdrawal, and the idle USDT of an account that has not yet rebalanced
> ([`../invest/`](../invest/01-steps-and-checks.md#idle-usdt-before-the-first-rebalance)).

`src/client.ts` describes the chains `earn` has vaults on and builds a read-only viem client. Two things use it: `connect
wallet`, to check on Base a signature that fails offline (the API's sign-in refuses smart-contract wallets), and
`scripts/registry-check.ts`, which reconciles the
registry's rows against each chain. The RPC variables are in [`../../configuration.md`](../../configuration.md).

| guide | read it when |
|---|---|
| [`01-rpc-and-reads.md`](01-rpc-and-reads.md) | you touch `src/client.ts`, retries, timeouts, redaction or amounts |
