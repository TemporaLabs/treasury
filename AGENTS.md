# AGENTS.md

Instructions for coding agents working in this repository. People should start with
[`CONTRIBUTING.md`](CONTRIBUTING.md); it is the fuller guide for people, and wins if the two ever
disagree.

Before changing how the system works, read [`docs/guides/AGENTS.md`](docs/guides/AGENTS.md).

Treasury is a depositor client for ERC-4626 vaults on Base, Arbitrum One, Robinhood Chain, Ethereum and Monad, reached
through the Tempora API, and a Kamino vault on Solana, read from its chain: unsigned deposit and withdraw steps, checked
before the operator's wallet sees them, served as a library and as a command-line program (`treasury earn`, `treasury
connect` and, for Smart Growth portfolios through the same API, `treasury invest`; one JSON document per run).

## Two rules that decide every review

1. **Nothing holds, reads, derives or is handed a private key. Nothing signs. A call reaches the
   chain only from the operator's own wallet, after the operator approves it there.** The earn
   commands prepare unsigned steps and never send. The wallet connection (`treasury connect`,
   `src/connect/`) may hand a step to the operator's connected wallet — a browser wallet, or a
   Privy embedded wallet with its own confirmation — which shows it and asks for approval every
   time. On the EVM chains every step comes from the Tempora API and is held first by `@temporalabs/client`'s
   own `checkSteps` to what the operator asked for (`src/earn/request.ts`, `src/connect/vault-request.ts`): an
   approval only to the vault's asset, for exactly the deposit's amount, with the vault as spender; a deposit only into
   the vault the API lists, paying the shares to the connected account; a withdrawal only from that vault, paid to and
   owned by the connected account. On Solana the relay builds the transaction only through `src/solana/vault.ts`, and
   `src/connect/gate-solana.ts` refuses any destination that is not the registry's Solana vault, and any receiver other
   than the connected account. Do not add a private-key variable, a local signer, a tool that signs, or a
   relay that accepts an arbitrary destination: that is a design change, not a pull request. The invest
   commands (`treasury invest`, `src/invest/`) hand the connected wallet the steps the Tempora API prepares
   for a Smart Growth portfolio, each held first by `@temporalabs/client`'s own checks to what the operator
   asked for: a deposit only to the pinned USDT contract, paying the owner's own smart account, and a
   withdrawal paid only to the connected wallet. CI runs the bundled CLI and fails if `earn --help`,
   `connect --help` or `invest --help` lists any command, or any flag of an earn command, beyond its pinned set.
2. **On the EVM chains the client knows only the Tempora API; on Solana, only the chain.** `treasury earn`,
   `treasury connect` and `treasury invest` reach the Tempora API on the EVM chains: its MCP
   endpoint for earn's reads and requests, its HTTP routes for the owner's sign-in and for invest, and only through
   `@temporalabs/client` (`src/earn/api.ts`, `src/invest/api.ts`). Only three reads go to a chain directly: a wallet's
   sign-in signature that fails offline, on Base (`src/connect/commands.ts`), and on BNB Chain the smart account's owner
   (`src/invest/account.ts`) and its idle USDT (`src/invest/withdraw.ts`). Treasury names a vault on an EVM chain only by its
   contract address or its ticker, both passed to the API as given, and keeps only each chain's default vault address (`src/config/earn.ts`):
   the address picks the vault the API lists, and a deposit reaches that vault. One exception, for a withdrawal only: a vault the API does not list
   now is taken from the registry's own row, so a holder can still leave it.
   Nothing the API says about a step is trusted; each is checked against the API's own record of the vault, which
   catches a wrong step but cannot catch a wrong record. On Solana the client has the registry's vault row and an RPC
   endpoint, nothing else.
   `tests/boundary.unit.test.ts` parses every audited file and fails on any import, `require`, child
   process or path that reaches outside this repository's allowlist. Do not weaken that test to make
   a change pass.

## This repository is public: nothing internal goes into it

Every file, commit message, pull request, review, issue and comment here is public and permanent:
it is cloned and mirrored beyond anyone's reach, and an edit leaves the old text in the edit history.
None of them may carry anything from outside this repository:

- **names of private repositories**, internal projects, codenames or unreleased products;
- **file paths, directory layouts, variable names or source structure** from a private repository, or
  from the machine you work on: workspace folders, home or temporary directories, the name of your clone;
- **links or IDs from your agent tooling or private systems**: agent session URLs and session trailers
  in commits, run IDs, internal chat or document links;
- **names of internal tools, skills, slash commands, checklists or review procedures.** Following a
  private process is fine. Naming it is not.

Do not list what you filtered out either: "scanned for X, Y and Z" publishes X, Y and Z. Before you
post anything, search it for the above. If you are not sure whether something is internal, leave it out.
`Signed-off-by` (see [`DCO.md`](DCO.md)) and a `Co-Authored-By` naming the tool are fine.

## Commands

Set up as in [`README.md`'s Setup](README.md#setup). Node.js 22.12 or later. The fork tier (Solana) also needs [Surfpool](https://surfpool.run) on `PATH`.

```bash
npm ci                     # never `npm install` — CI fails on a stale lockfile
npm run build              # tsc, the dist/treasury.mjs bundle, THIRD_PARTY_NOTICES.md, and the plugin/ copies
npm run typecheck
npm test                   # unit tier; live and fork tiers skip themselves without an RPC
TREASURY_RPC_SOLANA=https://... npm test           # adds live read-only checks against Solana
TREASURY_RPC_SOLANA=https://... npm run test:fork  # a Surfpool fork round trip on Solana, signed by a key made for the run
npm run registry:check     # reconcile registry/vaults.json against the chain
```

The live and fork tiers cover the vault on Solana, which this client reads from its own chain; on the EVM chains the
Tempora API reads and prepares everything, and the unit tier holds the commands to a stand-in API. `registry:check`
reads each row on its own chain (`TREASURY_RPC_BASE`, `TREASURY_RPC_ARBITRUM`, `TREASURY_RPC_ROBINHOOD`,
`TREASURY_RPC_ETHEREUM`, `TREASURY_RPC_MONAD`, `TREASURY_RPC_SOLANA`) and reports a chain it could not reach as not
checked.

## Things that fail CI if forgotten

- **`dist/treasury.mjs` and the `plugin/` copies are committed.** After any change under `src/`, or
  to `registry/vaults.json`, `LICENSE` or `NOTICE`, run `npm run build` and commit the result; CI
  rebuilds and fails on a difference.
- **`dist/connect-page.js` and `THIRD_PARTY_NOTICES.connect-page.md` are committed too**, built
  separately: after any change under `connect-page/`, run `npm ci && npm run build` in `connect-page/`,
  then `npm run build` at the root to refresh the `plugin/` copy, and commit all of it. CI rebuilds
  the page and fails on a difference.
- **`llms.txt` is generated** from the Earn skill and the command descriptions. After a change to
  either, run `npm run build` and commit it; CI fails on a difference.
- **Every commit carries a `Signed-off-by` trailer** matching its author (`git commit -s`). See
  [`DCO.md`](DCO.md).
- **Every relative link in `docs/` must resolve.**
- **Do not bump versions.** The declared version follows the release branch, and maintainers cut
  releases ([`docs/release-process.md`](docs/release-process.md)).

## Conventions

- **Tests never need a real key.** Anything that moves funds runs on a local fork, signed by a key made for that run.
- **Show that a new test can fail**: break the behaviour it guards, see it go red, restore it.
- **Measured, not assumed.** A registry row, decimal count or revert selector carries the
  block or date it was measured at. `registry/vaults.json` is a set of measurements, and a row is a
  product decision — see CONTRIBUTING's section on vaults.
- **Amounts are strings in the asset's own decimals.** Never a float; never round a share balance.
- **Errors say what to do next**, and a failure never renders as an empty result.
- **Tests that pin a product decision** (the default vault, the listed set) are restated when that
  decision changes, never loosened to survive it.

## The Claude Code plugin (`plugin/`)

- **Never edit the copies in `plugin/` by hand.** `plugin/dist/treasury.mjs`, `plugin/dist/connect-page.js`,
  `plugin/registry/vaults.json`, `plugin/LICENSE`, `plugin/NOTICE`, `plugin/THIRD_PARTY_NOTICES.md`, `plugin/THIRD_PARTY_NOTICES.connect-page.md` and
  `plugin/package.json` are written by `npm run build`; `npm run plugin:check` fails on a stale one.
- **`plugin/` must never hold a lockfile.** A plugin install runs a dependency install when it finds
  one beside `package.json`.
- **A change to the skill's `description:` is a behavioural change**: it decides whether the skill is
  reached at all. Measure it by running the plugin (`claude -p --plugin-dir <absolute path to this
  repository>/plugin`, from a working directory that is not this repository and with no `treasury`
  plugin installed) and checking whether the run invoked the `treasury:earn` skill and ran its CLI.
- `npm run lint:skill` validates the skill against the official skill spec.

## Pull requests

- Target the current `release/vX.Y.Z` branch, not `main`.
- One change per pull request; a documentation fix found along the way gets its own.
- Say which test tier ran: unit, live read-only, or fork.
- Adding, removing or renaming an `earn` command needs the matching change to
  [`plugin/skills/earn/SKILL.md`](plugin/skills/earn/SKILL.md) in the same pull request; CI checks the
  skill's command table against the CLI's real `earn --help`.
- Security issues go through private vulnerability reporting ([`SECURITY.md`](SECURITY.md)), never a
  public issue.
