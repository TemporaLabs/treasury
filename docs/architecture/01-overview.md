# 01: The layers and who owns what

Treasury is a **depositor client**. For an EVM vault it works from the Tempora API: the API lists the vaults, reads
positions and prepares each step, and Treasury checks every step against the API's own record of the vault before a
wallet sees it. On Solana it knows the vault's registry row, an RPC endpoint and the vault's public interface, reads
the chain and builds the transaction itself. Either way it prepares unsigned steps and (through `treasury connect`)
hands steps that passed a check to the operator's own wallet. It never signs. `invest` goes through the API too,
with two chain reads of its own, both on BNB Chain: who owns the smart account the API names (`readAccount` in
`src/invest/account.ts`), read before a deposit's transfer and before a withdrawal; and, when a withdrawal finds idle
USDT that the API reports only as a dollar figure, the exact balance (`readIdleUsdt` in `src/invest/withdraw.ts`). Why
the line is drawn where it is, and what enforces it, is [`../security-model.md`](../security-model.md); this guide is
the map of the code.

## Three ways in

| entry | file | what it is |
|---|---|---|
| the command line | `src/cli.ts` | `treasury <skill> <command> [--flag value]`, one JSON document per run, then exit |
| the library | `src/index.ts` | the registry, a read-only EVM client, the amount helpers and the disclosures; no builder and no pre-flight (on the EVM chains the Tempora API prepares every step) |
| the Claude Code plugin | `plugin/` | a copy of the bundled CLI plus the Earn skill (`plugin/skills/earn/SKILL.md`), which tells an agent how to use the CLI |

The CLI is the product surface. The plugin runs the same bundle (`plugin/dist/treasury.mjs` is a byte
copy of `dist/treasury.mjs`). The `{ requires_signature, status: "unsigned" }` envelope is the commands'; the
library builds no calls.

## The layers

```
 src/cli.ts                      argv -> flags -> one command -> JSON on stdout
   |     src/propose-only.ts           the propose-only setting: which commands and flags may run
   |                                   (list: registry/propose-only.json), and that no page may open
   |
   +-- src/earn/commands.ts      the earn commands: READ, PREPARE, SUBMIT and REQUEST
   |     |  EVM vault                            Solana vault
   |     |  src/earn/api.ts     (the Tempora       src/registry.ts (resolve)
   |     |    API's MCP endpoint, vault address,   src/earn/solana.ts
   |     |    terms check)                         src/solana/rpc.ts, vault.ts,
   |     |  src/earn/request.ts (checkSteps,       kvault.ts, layout.ts, constants.ts
   |     |    which step to send now, what a
   |     |    step says, signer rules)
   |
   +-- src/connect/commands.ts   the connect commands: sign in, acknowledge, confirm in the wallet
   |     src/connect/ack.ts            acknowledgement text, codes, plans
   |     src/connect/vault-request.ts  an EVM leg as a Tempora API request, checked before every step
   |     src/connect/gate-solana.ts    Solana gate over transaction bytes
   |     src/connect/http.ts           one-shot loopback server
   |     src/connect/page.ts           HTML shell + CSP; serves dist/connect-page.js (built from connect-page/)
   |     src/connect/session.ts        the connection, pending acknowledgement, plan and page lock files
   |     src/connect/owner-tokens.ts   the kept Tempora API sign-in tokens (a file only its owner can read)
   |     src/connect/solana.ts         the same flows on Solana
   |
   +-- src/invest/               the invest commands: Smart Growth portfolios through the Tempora API;
                                 api.ts, flow.ts and page.ts there are also the one API sign-in,
                                 and its page, that earn and connect use

 src/client.ts                  the chains, their RPC variables and a read-only client (connect wallet's
                                 sign-in check on Base, scripts/registry-check.ts); Solana's RPC variables
```

Shared underneath everything: `src/registry-schema.ts` (what a vault row is), `src/config/earn.ts` and
`src/config/invest.ts` (defaults and limits), `src/units.ts` (decimal strings to integers and back), `src/redact.ts`
(no RPC URL ever reaches output), `src/links.ts` (explorer links for a registry row or a transaction on an EVM chain),
`src/disclosures.ts` (the pre-deposit text) and `src/version.ts` (the version, inlined at build time).

## What it joins to

| the other side | how it is reached | what crosses |
|---|---|---|
| the Tempora API | only through `@temporalabs/client`, pinned to one exact version in `package.json`: `createMcpClient` (`src/earn/api.ts`) for the vaults, `createClient` (`src/invest/api.ts`) for `invest` and for every sign-in to the API. The host is `INVEST.apiUrl`, or `TREASURY_API_URL` | out: which product, how much, the terms the operator accepted, the owner's token, a sent step's hash or a signature. Back: products, quotes, positions, and requests made of steps |
| the operator's own signer | `earn prepare_*` returns the steps as JSON; whoever holds the key signs and sends the step that may go now, then, for an EVM vault, hands its hash back with `earn submit` | out: an unsigned step and `signer_rules`. Back: a transaction hash, never a key |
| the operator's wallet in a browser | a local page (next section) | out: one checked step at a time. Back: a hash or a signature |
| a chain, read directly | the vault on Solana (`src/solana/rpc.ts`); Base, only when a wallet's sign-in signature does not verify offline (`src/connect/commands.ts`); BNB Chain, for `invest` (above) | reads and simulations only. Treasury sends no transaction over any of them |

Apart from the sign-in, the API calls in use are `products.list`, `products.get`, `accounts.get`, `quotes.create`,
`positions.list`, `deposits.prepare`, `withdrawals.prepare`, `requests.get`, `requests.lookup`, `requests.cancel` and
`requests.steps.submit`. No model runs in this package: an agent chooses which command to run and with what, and every
check after that is code.

## The browser page

Every page is one bundle, `dist/connect-page.js`, built from `connect-page/` and served by `serveOnce`
(`src/connect/http.ts`) on this machine's loopback addresses for one flow at a time. The process says which view to
show (`mode` in `/info`): `connect` (sign in and prove the account), `confirm` (one deposit or withdrawal), `plan`
(every leg of a `connect plan`), or `invest` (one step at a time for `treasury invest`, and the API sign-in for all
three skills). The page never changes what a step does: it shows what the process checked, asks the wallet, and posts the
answer to `/result`. The wallet is a browser wallet or a Privy embedded wallet, and it asks for approval each time.

## Who owns which decision

| decision | owner | guide |
|---|---|---|
| which vaults exist on the EVM chains, with which contract, asset and decimals | the Tempora API (`products.list`, `products.get`), read in `src/earn/api.ts`; each chain's default vault address in `src/config/earn.ts`. For a withdrawal from a vault the API does not list, the row in `registry/vaults.json` (`registryVault` in `src/earn/api.ts`) | [`../guides/earn-api/01-the-api-path.md`](../guides/earn-api/01-the-api-path.md) |
| which vault exists on Solana | `registry/vaults.json` (data), `src/registry-schema.ts` (rules) | [`../guides/registry/01-the-vault-registry.md`](../guides/registry/01-the-vault-registry.md) |
| which vault a call means when the caller names a chain, a vault, both or neither | `vaultProduct` in `src/earn/api.ts` (EVM), `resolveAnyVault` in `src/registry.ts` (Solana) | both of the above |
| whether an account can deposit | the API's gates and its simulated deposit check (EVM), a simulated transaction in `src/solana/vault.ts` (Solana) | [`../guides/earn-api/01-the-api-path.md`](../guides/earn-api/01-the-api-path.md), [`../guides/solana/01-kamino-vault-path.md`](../guides/solana/01-kamino-vault-path.md) |
| the bytes of a deposit or withdrawal | the Tempora API (EVM), `src/solana/kvault.ts` (Solana) | same |
| what may be put in front of a wallet | `checkSteps` from `@temporalabs/client`, in `src/earn/request.ts` and `src/connect/vault-request.ts` (EVM); `src/connect/gate-solana.ts` (Solana); for `invest`, `checkPortfolioDeposit` and `checkPortfolioWithdrawal` from the same package, in `src/invest/deposit.ts` and `src/invest/withdraw.ts`, and the smart account's owner in `src/invest/account.ts` | [`../guides/earn-api/01-the-api-path.md`](../guides/earn-api/01-the-api-path.md), [`../guides/connect/02-gates.md`](../guides/connect/02-gates.md), [`../guides/invest/01-steps-and-checks.md`](../guides/invest/01-steps-and-checks.md) |
| whether a step may be sent now (EVM vaults) | the Tempora API's `next` on the request. `offerOf` in `src/earn/request.ts` (an answer without `next` is held to the request's and the step's expiry); `offered` and `nextStops` in `src/connect/vault-request.ts`, where an action this client does not know stops the flow | [`../guides/earn-api/01-the-api-path.md`](../guides/earn-api/01-the-api-path.md) |
| what a position is worth and what can leave now | the Tempora API (`positions.list`, `quotes.create`) on EVM; `solanaBalance` in `src/earn/solana.ts` on Solana | [`../guides/earn-api/01-the-api-path.md`](../guides/earn-api/01-the-api-path.md) |
| whether a confirm or plan page may open | `src/connect/ack.ts` | [`../guides/connect/03-acknowledgement-and-plans.md`](../guides/connect/03-acknowledgement-and-plans.md) |
| whether a command may run, and whether any page may open, under `TREASURY_PROPOSE_ONLY` | `src/propose-only.ts`, asked by `run` in `src/cli.ts` and by `serveOnce` in `src/connect/http.ts` | [`../configuration.md`](../configuration.md#propose-only) |
| whether a transaction did what was confirmed | the Tempora API's reading of a submitted hash (EVM); `verifySolanaLanded` in `src/connect/solana.ts` (Solana) | [`../guides/earn-api/01-the-api-path.md`](../guides/earn-api/01-the-api-path.md), [`../guides/connect/04-receipt-verification.md`](../guides/connect/04-receipt-verification.md) |
| which modules, processes and environment variables the package may touch | `tests/boundary.unit.test.ts` | [`../guides/testing/01-test-tiers.md`](../guides/testing/01-test-tiers.md) |

## Four ideas that recur in every layer

**Measured, not assumed.** A vault's own view functions are not trusted where they are known to
mislead (`maxDeposit`, `maxWithdraw`), so the verdict is a simulation of the real call from the real
account: the API's on the EVM chains, Treasury's own on Solana. A registry row is a claim, and the chain is the
authority: the Solana `readVault` refuses a row the contract disagrees with.

**Trust the API's record, check its steps.** On the EVM chains the vault's contract, asset and decimals are the
Tempora API's word. A `--vault` goes to the API as typed; for a vault the API lists, the only address Treasury supplies
itself is each chain's default, which names the default to the API; a vault's ticker is the API's `shareSymbol`. What it
checks is every step against that record and against what the operator asked for, before a wallet sees the step: a wrong
step is caught, a wrong record is not. A withdrawal does not need its vault to be listed: when the API does not list it,
the step is checked against the registry's own row instead.

**A refusal is not a failure, and a failed read is not a verdict.** An API that cannot be reached is a health
verdict (`apiStatus: "unreachable"`), a share balance it could not read is `unknown`, never 0, and on Solana a
transport failure is `UNRESOLVED`, never a revert. The CLI exits 0 with a verdict and 1 only when
it could not run as asked (the header of `src/cli.ts`).

**One source per fact.** A step's description and decoded call are read from its own checked calldata
(`describeStep` in `src/earn/request.ts`); a listed vault's links are the API's, and a registry row's are derived
from the row, never stored (`src/links.ts`); in `earn`, a deposit's pre-flight, quote and
prepared steps all get the vault's warning from one helper (`commitsMoney` in `src/earn/commands.ts`). When you add a
second place that states a fact, you have added a way for the two to disagree.

Next: [`02-a-deposit-traced.md`](02-a-deposit-traced.md).
