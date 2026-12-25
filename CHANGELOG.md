# Changelog

All notable changes to Agent Treasury are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [SemVer](https://semver.org/).
Pre-1.0, minor versions may change tool names, schemas and behaviour.

## [Unreleased]

### Added
- **A propose-only setting, `TREASURY_PROPOSE_ONLY=1`.** Treasury then reads, quotes and prepares unsigned steps, and
  refuses every `connect` command, `earn submit`, `invest deposit`, `invest withdraw`, `--cancel` on a request, and any
  page. A value other than `1`, `0` or nothing refuses every command. See
  [configuration](docs/configuration.md#propose-only).

### Fixed
- **A withdrawal no longer needs its vault to be listed.** When the Tempora API does not list a vault this client knows, because
  it is parked or its status could not be read, `earn quote --direction withdraw`, `earn prepare_withdraw`, `connect withdraw`
  and a plan's withdraw leg still work, with every check unchanged, and say so. Deposits stay refused.
- **After a transaction is sent, and until the chain shows that it failed, no message from a command reads as leave to send it
  again.** When the API does not record it, or gives no answer, the message says so, gives the API's error code, and says not to send the transaction again. A wait the
  API asks for is for handing over the same hash. `invest deposit` names the sent transaction whatever stops it afterwards,
  and the signing pages say the same once your wallet has sent.
- **Your wallet is asked for each transaction once.** Reloading a signing page, or opening it in a second tab, while your
  wallet was still asking could ask for the same transaction again, and approving both sent it twice. Now only the tab that
  asked can ask again, and only after you decline. If a command stops before your wallet answers, the next signing page tells
  you to check your wallet's activity first, and asks for nothing until you say that the earlier one was not sent. If it was
  sent, say that you have dealt with it, and run the command again if you still want this one. This covers `connect deposit`,
  `connect withdraw` and `invest deposit`; `connect plan` keeps its own record, for one plan at a time.
- **A deposit that has completed is always shown as completed.**
- **Only your own decline counts as one.** Another refusal, such as a node rejecting the request, now says that the transaction
  may have been sent.
- **A step is sent only when the API says to send it next**, never because it reads `ready`.
- **Declining in the wallet says that this step was not sent**, not that nothing was: an earlier one may have been.
- **A vault the API lists without a warning of its own is shown as a test vault** in `earn vaults` and before a deposit, as
  `connect` already did.

### Changed
- **`@temporalabs/client` 0.2.7**, pinned exactly (was 0.2.6). Every client call Treasury makes is unchanged.
- **Every command that prepares a deposit or a withdrawal now says that it replaces an earlier one still waiting to be
  signed**, and to close any earlier signing page or wallet prompt first: a transaction already open there can still be
  confirmed.
- **`invest withdraw` checks every authorization against the portfolio its request names**, from the first answer to the
  last, and refuses a request that names none.
- **`invest withdraw` counts what you have already signed.** Each check before a signature now adds the authorizations signed
  earlier in the same withdrawal, so together they never ask for more of a holding than your account held at the start. If a
  withdrawal ends without completing after a signature was handed over, the answer and the page say until when it may still
  be used, and to wait for that before starting another.
- **`invest deposit` and `invest withdraw` no longer print signatures.** `acted` still lists each step, and the hash of a
  transfer.
- **`invest deposit` and `invest withdraw` check the smart account's owner before a transfer or an authorization.** The
  account must be one made for the connected wallet and, when it is on chain, still owned by it. See the
  [security model](docs/security-model.md).
- **A portfolio's fee and terms are shown before anything is signed.** `invest deposit` shows them on the signing page
  from the first signature on, and `invest products` lists them as `terms`. A deposit is refused when the terms cannot be
  read, set no trading fee, or confirm a platform fee without its amount.
- **`invest deposit` stopped after the enrolment was signed now says that it was signed**, and that no USDT was sent when
  the wallet was never asked for the transfer.
- **The text shown before a vault deposit now says that a fee can be added or changed without notice.** Until now only
  the documentation said so.

## [v0.2.1] - 2026-12-24

### Fixed
- **`earn` and `connect` work against the current Tempora API again.** The API renamed its MCP tools
  (`products_list`, `quotes_create`, `requests_get`, ...), and the client in v0.2.0 calls the old names, so
  every `earn` and `connect` call that reads the API was refused with `not_found: There is no tool by that name`.
  `invest` was not affected.
- **`invest withdraw` ignores an idle figure that is not a finite number.** An `idleUsd` of `Infinity` or `NaN` from the
  API is no longer used to read the chain balance or to add a USDT holding, so the withdrawal is refused as if the
  account held nothing, and nothing is signed or sent.

### Security
- **`viem` 2.58.15**, which brings `ws` 8.23.1. The `ws` 8.21.0 that v0.2.0 installs with npm is affected by
  [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr). The bundled CLI and the plugin do not
  include `ws`.
- The connect page's lockfile moves `zod` to 4.6.7, past
  [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5). No `zod` code is in the built page, in this
  release or the last one. The new Privy version also no longer brings the older `x402` package.
- Development only: `vite` 8.4.5, `axios` 1.23.0, `es-toolkit` 1.53.1 and `semver` 7.8.6 in the lockfiles; `hono` is no
  longer installed.

### Changed
- **`@temporalabs/client` 0.2.6**, pinned exactly (v0.2.0 used 0.2.1). Every client call is now named by group
  (`products.list`, `deposits.prepare`, `requests.steps.submit`, ...), and Treasury calls the new names; what each call
  sends and returns is unchanged. The agent's run calls are replaced by agent interaction calls, which Treasury does
  not use, and the client's checks before signing are unchanged. When a call to the API gets no answer, the client's
  message now says if the connection was refused or its timeout ran out, and, for a call that may have reached the API,
  to check before sending it again.
- **The connect page builds with Privy 3.54.0** (was 3.51.4), and with `@solana-program/system` 0.10.0 and
  `@solana-program/token` 0.9.0 declared, the versions it already used.
- **TypeScript 7.1.2** builds the library, the scripts and the connect page (was 7.0.2).
- A read that an RPC keeps rate-limiting stops waiting just before its 10-second deadline, so it is still reported as
  rate-limited and not as a timeout with the new `viem`.
- The holdings lookup that `invest withdraw` uses is shared between the command and the balance check; behaviour is
  unchanged.
- CI: the types job no longer persists checkout credentials; a draft pull request runs only the quick checks, and the
  full suite runs once it is ready for review; dependency pull requests move to the open release branch on a schedule.
- Documentation: the architecture guides' history line notes the move to `docs/architecture/` in v0.2.0.
- Documentation: smart-contract wallets are not supported. The Tempora API's sign-in now accepts only a signature
  made with the account's own key. `connect wallet`'s local check is unchanged.

## [v0.2.0] - 2026-11-23

### Fixed
- **`invest withdraw` works for an account that was funded but has not yet rebalanced.** The API lists such an
  account's idle USDT only as a rounded `idleUsd` figure and no holding, so the withdrawal was refused. The command
  now reads the account's exact USDT balance from BNB Chain's public RPC (one read-only call) and bounds the
  withdrawal by it. The balance must agree with `idleUsd`, within a small tolerance, or nothing is signed or sent.
  See the [security model](docs/security-model.md#smart-growth-portfolios-treasury-invest).

### Changed
- **TypeScript 7.0.2** builds the library, the scripts and the connect page; **viem 2.58.4**. The two source-audit
  tests parse with a TypeScript 6 compiler package (`@typescript/typescript6`), a dev-only dependency that is not
  shipped and not used to build, because TypeScript 7 has no JavaScript compiler API yet.
- **Supported runtimes are Node 22.12 through 26.** The published type declarations compile under
  TypeScript 6 and 7; CI checks both.
- **`@temporalabs/client` 0.2.1**, pinned exactly (was 0.1.4). Its calls are unchanged. It needs Node 22.12 or later, so
  that is now treasury's floor (`engines` is `>=22.12`).
- The architecture documents moved to `docs/architecture/`, apart from `docs/guides/`.

## [v0.1.5] - 2026-11-22

### Changed
- **The vaults on the EVM chains go through the Tempora API.** On Base, Arbitrum One, Robinhood Chain, Ethereum and
  Monad, `treasury earn` and `treasury connect` now call the Tempora API, and nothing else: its MCP endpoint for
  every read and request, its HTTP routes for the owner's sign-in. They read no RPC there, except `connect wallet`'s
  check of a smart-contract wallet's sign-in. The API lists the vaults, and a deposit reaches the vault it lists:
  Treasury keeps only each chain's default vault address, and `--vault` (a contract address or a ticker) goes to the API
  as given; everything else about a vault is the API's. Every step the API
  prepares is checked against the API's own record of the vault, and against what the operator asked for, by
  `@temporalabs/client`'s `checkSteps` before a wallet sees it: a wrong step is caught, a wrong record is not.
  Solana is unchanged and still reads its chain directly.
- **A new dependency, `@temporalabs/client` `0.1.4`**, pinned, from npm: the Tempora API's client, which makes every
  call to the API and checks every step it prepares. It needs the Tempora API at 0.1.3 or later.
- **TypeScript 6.0.3**, pinned (was `^5.9.0`; `^5.6.0` for the page), for the library and the connect page, the version
  `@temporalabs/client` is built with. The page overrides the optional TypeScript peer range of
  the `@solana/kit` copy its wallet library brings in, which still names TypeScript 5.
- **viem 2.57.17**, pinned, for the library and the connect page (was `^2.57.16`), with its own `ox` 0.14.63. The
  built CLI and page are rebuilt with it. `zod` (`4.6.7`, the version `@temporalabs/client` pins), `@types/node`
  (`22.20.5`) and `vitest` (`5.1.0`) are pinned to the versions they already resolved to.
- **`--vault` takes the vault's contract address or its ticker on the EVM chains** (for example `tlCashPlusUSDC2B`,
  or its address `0x91BcEbA5feCB9E92d80F1845B55cC56621E9352F`, Base's default). The value goes to the Tempora API as
  given, and the API decides which vault it names; a value it knows as no vault is refused, and so is a vault on another
  chain than the `chain` named. Each chain's default is a contract address, and a default the API does not know is
  refused, never replaced. Responses name a vault by `vault` (its contract
  address), `ticker` (its share ticker) and `name`, all the API's. On Solana `--vault` is still the vault's ticker.
- **Owner reads and requests act for the connected wallet only.** `earn status` with an account, `earn quote`,
  `earn balance`, the prepare commands, `earn submit` and `earn request` act for the wallet `treasury connect wallet`
  connected; another `--account` is refused. A sign-in page opens only when the API needs a sign-in, and one sign-in
  serves `invest` and `earn`.
- **`earn terms` returns the vault's terms from the API** (text, version and sha256), refused unless the text hashes
  to that sha256 here, beside the client's disclosures. It takes `--vault` and `--chain`.
- **`earn prepare_deposit` needs `--terms_sha256`** on an EVM chain, the sha256 the operator accepted; terms that
  changed since are refused. It returns the request's checked steps: the approval is `ready`, the deposit `waiting`
  until the approval's hash is submitted. `--receiver` is taken only on Solana.
- **`earn prepare_withdraw` takes exactly one of `--amount_usdc`, `--all` or `--shares_exact`** on an EVM chain; on
  Solana `--all` still goes with `--shares_exact`.
- **`earn status`, `earn quote` and `earn balance` report the API's reading.** Health is the API's reachability; with
  an account, the standing, every gate with its reason, and the wallet's balance and allowance. A share balance the
  API could not read is `unknown`, never 0; entry basis and yield are reported as not available.
  `--lookback_blocks` and `--max_log_requests` are removed.
- **`connect deposit`, `connect withdraw` and `connect plan` run each EVM leg as an API request.** The
  acknowledgement names the terms version and sha256 the deposit sends, and binds them. The request is checked
  before the page opens and after every step; the page sends exactly the checked step it reads from this process
  just before the wallet is asked; each hash goes to the API, whose reading is the verdict reported. A step the API
  puts up again after it was sent is refused, a hash the page could not hand over is still submitted once, a wallet
  error after the send was asked for is "not confirmed sent", and the result names the request. A request nothing
  was sent for is cancelled. Each step reaches the wallet only when the API's next action (`next`) names it, at its
  generation: the flow waits while the API says wait, and stops, saying what to do, when it says the request is
  done, failed, cancelled or expired, asks for a hash back, or answers with a next action this client does not know.
  On an EVM chain `--all` alone, and a plan's "withdraw <vault> all" leg, withdraw the
  whole position as it stands when the withdrawal runs.
- The signer rules drop the receiver check and the gas-limit rule, and add: send only a `ready` step, and submit
  the hash you have rather than sending again.
- **The connect page builds with Privy 3.51.4** (was 3.51.1). Its lockfile also moves `decode-uri-component` to
  0.5.1 (the override), `follow-redirects` to 1.16.3, `hono` to 4.13.18 and one nested `zod` 4 copy to 4.6.7, past
  their advisories. The page is rebuilt with it.

### Added
- **`treasury invest`, for Tempora Labs' Smart Growth portfolios** (USDT on BNB Chain), through the Tempora API:
  `invest products`, `invest balance`, `invest deposit`, `invest withdraw` (everything, paid to the connected wallet)
  and `invest request`. A deposit and a withdrawal open the local page's invest view, where the operator's own wallet
  signs in, signs the enrolment when the wallet has no account on the portfolio yet, sends the USDT transfer, and
  signs a withdrawal's authorizations (typed data, which the rest of the page may not sign). Every step the API
  prepares is checked first by `@temporalabs/client`'s own checks to what the operator asked for. A portfolio is open
  only to the wallets the API admits. See the [security model](docs/security-model.md#smart-growth-portfolios-treasury-invest).
- **`TREASURY_API_URL`** points `earn`, `connect` and `invest` at another Tempora API deployment (default
  `https://api.temporalabs.com`). The wallet signs the API's sign-in message only when it names this URL's host.
- **The API sign-in is kept between commands** in `owner-tokens.json` beside the session file (mode 0600;
  `TREASURY_CONNECT_HOME` moves it). This file holds a credential: a token that can read the owner's account and start
  or cancel requests, never move money. It expires on its own; `connect disconnect` deletes it and reports
  `hadOwnerTokens`.
- **The CLI's third-party notices carry each bundled package's NOTICE file** with its licence.
- **`earn submit`** hands the hash of a step the connected wallet sent to the API, with the wallet's nonce and sender
  when known, and answers with the request and any next step, checked.
- **`earn request`** reads a request again by id or by transaction hash, or cancels one still waiting.

### Removed
- **`earn claim`.** No vault queues withdrawals, and a request's state is now read with `earn request`.
- **The local EVM builders, pre-flight and readers.** A library user who imports any of the names below must pin
  0.1.4 exactly (`npm install --save-exact @temporalabs/treasury@0.1.4`): a `^0.1.4` range resolves to this release.
  The vaults on the EVM chains are reached through the Tempora
  API, which prepares and checks every step, so treasury's own code for them is gone. Removed from the library:
  `buildDeposit`, `buildWithdraw`, `UnsignedCall`, `preflightDeposit`, `classifyRevert`, `extractRevert`,
  `PreflightResult`, `PreflightStatus`, `RevertObservation`, `quoteDeposit`, `quoteWithdraw`, `DepositQuote`,
  `WithdrawQuote`, `getPosition`, `Position`, `UNKNOWN_AFTER_SCAN_FAILURE` and `logsRpcUrlFromEnv`. The library keeps
  the registry, `makePublicClient`, `rpcUrlFromEnv`, `isSupportedChainId`, `chains`, `parseAmount`, `formatAmount`
  and `DISCLOSURES`.
- **The event-scan variables.** `TREASURY_LOGS_RPC_BASE`, `TREASURY_LOGS_RPC_ARBITRUM`, `TREASURY_LOGS_RPC_ROBINHOOD`,
  `TREASURY_LOGS_RPC_ETHEREUM`, `TREASURY_LOGS_RPC_MONAD` and `TREASURY_LOGS_FALLBACK` are no longer read. The other
  EVM RPC variables are now read only by `connect wallet` (Base, for a smart-contract wallet's sign-in) and by
  `npm run registry:check`.
- **The EVM fork and live test tiers.** `npm run test:fork` and the live tier cover the vault on Solana only.

## [v0.1.4] - 2026-11-08

### Added
- **One acknowledgement for a plan of several deposits and withdrawals: `connect plan`** (#155). A
  request that moves money in more than one vault, on one chain or several, used to need one
  acknowledgement and one yes per vault. `connect plan --legs "deposit <vault> <amount>; withdraw
  <vault> <amount|all>"` builds and checks every leg, then returns one acknowledgement text listing
  each leg, its receiver, the warnings and the disclosures. After the operator's yes, run again with
  `--ack`, it returns each leg's command. The plan then runs on one signing page
  (`connect plan --run`, below); each leg can also run alone with the new
  `--plan <code> --leg <n>` flags on `connect deposit` and `connect withdraw`, each through its own
  signing page and without asking again. A plan holds at most 8 legs and expires after 60 minutes; a
  leg that does not complete ends it, and a leg whose page never opened sent nothing and can run again. `connect plan --status` lists the legs and their transactions.
  The single `--ack` flow is unchanged. The earn skill uses a plan when a request moves money in
  several vaults through `connect`, and `docs/tools.md` documents the command and its results.

- **One signing page for a whole plan: `connect plan --run`** (#174). After the operator's yes, one page lists
  every leg (the action, amount, chain, the vault's contract address, where the money goes, and its state) and walks
  them in order; the wallet asks for each transaction as it always does. Every leg is still rebuilt, held to what was
  acknowledged, gate-checked and verified from its receipts, and a leg that does not complete ends the plan. Near the
  shell's time limit the run returns `in_progress` between legs (no leg starts with less than 5 minutes left); the
  next run serves the same page. A run records only on its own plan: if another command replaces or clears the plan
  while the page is open, no further leg starts and the run still reports what landed.

- **Solana legs on the same plan page** (#184). `connect plan --run` used to refuse a plan with a Solana leg, which
  then ran one page per leg. Now every leg runs on the one page, in order. A Solana leg is held to its acknowledged
  intent and gate-checked when it starts, its transaction is built again when the operator presses for it, and what
  landed is checked as a single Solana run checks it. The page uses the wallet the operator signed in with: a plan
  with EVM legs connects that wallet's Solana account at Start (the wallet may ask once) and checks it is the
  connected Solana account, and a wallet that cannot ends the plan there with nothing sent. A plan of only Solana
  legs needs only the Solana wallet connected. The acknowledgement now always says one signing page.

### Fixed
- **A page lock left by a crashed run is replaced safely** (#154). Two runs that found the same leftover lock at
  the same instant could both take it over and both open a page; a run now moves the old file aside and keeps it
  only if it is the one it judged stale. And a leftover lock whose process ID had been reused (by another program,
  or by the same process) was read as live until it expired, about ten minutes later; the page's process now
  touches the file every 5 seconds, and a lock untouched for 30 seconds, and still untouched two beats later, is
  replaced. A lock written by an earlier version, which does not touch its file, is judged by its process ID as before.
- **On Solana, a landed withdrawal is checked for what it paid, not only that the asset rose** (#154).
  The check reads every token account of the vault's asset in the transaction. Any other owner whose
  balance rose in the same transaction is reported as `extra_transfer` with `alsoMoved`, as on EVM.
  Balances that do not add up are a `mismatch`. So is paying less than the simulation of the same
  transaction paid, or, for a withdrawal by amount, less than the acknowledged amount minus the up to
  0.001 USDC that Kamino keeps per withdraw instruction. A transaction whose token-balance records are
  missing or cannot be paired is `unverified`, never `matched`. SOL movements are not checked, as on EVM.
- **On Solana, `earn balance` no longer reports a capped exit as a full one** (#154). Kamino caps a
  withdrawal leg its reserve cannot pay instead of failing it, so the simulated full withdrawal could
  succeed while burning only part of the shares. `exit` now applies the same check as quote and
  prepare, and the note says when a full withdrawal cannot be prepared now. A smaller amount is
  reported only if a withdrawal of just the shares that did burn simulates without a cap
  (`measuredAs: "a simulated partial withdrawal"`); otherwise `exitableNow` is `unknown`
  (`measuredAs: "a capped withdrawal"`).
- **On Solana, the `setup_required` hint now appears with `NODE_ENV=production` too** (#154). In that
  mode the Solana client's errors carry a code instead of a sentence, so a rate limit (429) or a
  failing endpoint (5xx) on the public endpoint reached the operator without the hint naming
  `TREASURY_RPC_SOLANA`. The error is now described from its code and status, in either mode.

### Dependencies
- Development: source-map-js 1.2.2, used only by the build tooling, fixing GHSA-68fv-2mgg-jv7q. The
  CLI bundle does not include it.
- Development: tsup 9.0.0 and vitest 5.1.0. tsup 9 builds the CLI with its own esbuild 0.28.2, as tsx
  already did; both are past GHSA-g7r4-m6w7-qqqr (affected: 0.27.3 up to 0.28.1). The esbuild left for
  vite and tsup's config loader stays at 0.27.2 through an override, which predates that advisory.
  tsup 9 needs Node 22.18 or later to build; running the CLI still needs Node 22. The CLI bundle no
  longer declares `window` and `needed` as class fields on one internal error class; the constructor
  still assigns both, so its instances are unchanged.
- viem 2.57.16, zod 4.6.7 and @solana/kit 8.6.0, inlined in the CLI bundle. The supported-chain table
  in `src/client.ts` is now annotated, since viem 2.57.8 and later make the TypeScript declaration build
  fail on its inferred type (TS2742); behaviour is unchanged.
- The connect page: @privy-io/react-auth 3.51.1, viem 2.57.16, React and React DOM 19.3.1, inlined in
  `dist/connect-page.js`.
  Privy 3.51.1 brings its own viem 2.57.8, so the page bundle holds two copies of viem and grew from
  about 3.8 MB to 4.8 MB. The page offers the wallet no new signing or sending method.
- The connect page gives the wallet only Robinhood Chain's own RPC (`https://rpc.mainnet.chain.robinhood.com`).
  viem's definition of the chain also lists a third-party RPC; the page's Content-Security-Policy already
  kept the page itself off it, and now a wallet asked to add the chain is not handed it either.
- Development: the connect page's lockfile now resolves ws 8.22.0, uuid 11.1.1 and decode-uri-component
  0.5.0, clearing its `npm audit` findings (GHSA-96hv-2xvq-fx4p, GHSA-58qx-3vcg-4xpx, GHSA-w5hq-g745-h8pq,
  GHSA-vcc3-ghjq-m6fr). None of the three is in the built page, so this change does not alter it.

## [v0.1.3] - 2026-10-13

### Added — Ethereum and Monad
- **Two more chains: Ethereum and Monad**, each with its own default vault, so `earn` and `connect`
  now work on Ethereum and Monad too. `--chain ethereum` uses Tempora Labs Cash Plus USDC (Test 2E) and
  `--chain monad` uses Tempora Labs Cash Plus USDC (Test 2F); both are Morpho Vault V2 vaults over
  USDC, open to any account, with 18-decimal shares. Base stays the default chain.
- Each chain reads only its own variables: `TREASURY_RPC_ETHEREUM` (then `ETHEREUM_RPC_URL`, then
  `https://ethereum.reth.rs/rpc`) and `TREASURY_LOGS_RPC_ETHEREUM`; `TREASURY_RPC_MONAD` (then
  `MONAD_RPC_URL`, then `https://rpc.monad.xyz`) and `TREASURY_LOGS_RPC_MONAD`.
- **On Monad, set `TREASURY_LOGS_RPC_MONAD` for position history.** Monad's public endpoint serves
  `eth_getLogs` over at most 100 blocks per request, and Monad makes about three blocks a second, so
  `earn balance` through it covers under an hour and reports the scan as cut short (basis and yield
  `unknown`). Measured 2026-10-11.
- The earn skill lists the new chains when it asks which chain, and **tells the operator that
  Ethereum gas is far higher** when they pick Ethereum for a small amount.
- Explorer links: Etherscan on Ethereum, MonadScan on Monad. The connect page accepts both chains.
- `earn balance` reads the Ethereum public endpoint's range refusal ("query exceeds max block range
  100000") as a 100,000-block window and walks the history in chunks.

### Added — Solana
- **A Kamino vault on Solana: Tempora Labs Cash Plus USDC (Test 2G), `--chain solana`.** The earn commands
  read, quote and prepare for it; `treasury connect wallet --chain solana` connects a Solana wallet (Phantom,
  Solflare, Backpack, or a Privy wallet from an email or social login), and `connect deposit` / `withdraw`
  confirm through it, with the same acknowledgement step. A withdrawal by amount is acknowledged as that amount, and
  the shares worth it are worked out when the operator confirms, so the vault earning in between does not void it.
  Base stays the default chain.
- On Solana a prepared deposit or withdrawal is ONE unsigned transaction (`transaction.wire`, base64), simulated
  before it is returned, that lands only before `transaction.expiresAfterBlockHeight` (about a minute). The
  confirm page builds it when the operator presses Confirm, and a gate admits it only if every instruction is
  a compute-unit limit, the account's own token-account creation, or this vault's deposit or withdrawal for the
  connected account.
- A confirmed Solana transaction is checked against what the page built: it must name a blockhash the page
  was handed and be paid for by the connected account, or it is `mismatch`. Its token balances then decide:
  a deposit takes the acknowledged amount, or less by under one share's worth (the program mints whole shares
  and takes only what backs them), and a withdrawal burns the acknowledged shares, less at most one share unit
  of rounding per withdraw instruction, the same allowance the simulation before sending makes.
- Quotes and positions are read from simulated transactions. Each withdraw instruction keeps up to 0.001 USDC in
  the vault — Kamino's global withdrawal penalty for every vault on its program, which Kamino can change; a
  withdrawal split across reserves pays it per part — and one worth 0.001 USDC or less is refused; `receives`
  is exact and net of it. A withdrawal whose simulation burns fewer shares than asked for, beyond one share unit of rounding per
  withdraw instruction, is refused, in the quote,
  the prepared transaction and the confirm flow: Kamino pays what a reserve can and leaves the rest of the shares,
  rather than failing, when one part asks for more than its reserve can pay. Kamino's program can require a co-signer on every deposit and withdrawal; the client
  refuses to build while one is set (none is today). Entry basis and yield are not read on Solana.
- `TREASURY_RPC_SOLANA` (then `SOLANA_RPC_URL`, then `https://api.mainnet-beta.solana.com`). A new runtime
  dependency, `@solana/kit`. The instruction builders and account decoders are pinned byte for byte to
  Kamino's own SDK by committed fixtures (`vendor/kamino/`); that SDK is not a dependency.
- `registry:check` reconciles the Solana row against the vault's own state.
- The Solana vault is reached through the CLI. The library's `listVaults()` and builders cover the EVM vaults
  only, and `loadRegistry()` returns the Solana row under `solanaVaults`.
- Pre-flight on Solana: an account with no SOL for the fee is `NEEDS_FUNDS` with `canDeposit: false`, because
  the simulation stopped before the vault and says nothing about whether it takes the deposit. A deposit over
  the vault's cap is not `canDeposit` either. A vault that requires a co-signer is `REVERTED_OTHER` with the
  whole reason. A withdrawal split across reserves gives the rest to the last reserve in order.
- A Solana call refused with `HTTP error (429)` or a 5xx on the public endpoint carries the `setup_required`
  hint naming `TREASURY_RPC_SOLANA`, and `npm run registry:check` reports a Solana endpoint on another cluster
  as not checked.

### Changed — the registry and the version are inside the bundle
- The vault registry and the package version are now compiled into the CLI bundle and the library build
  instead of being read from files beside them. `treasury --version` reports the version the bundle was built
  from, and `listVaults()` returns the shipped registry even when the library is re-bundled into another
  application, where it used to look for `registry/vaults.json` beside the consumer's own bundle and read
  whatever it found there. A registry change now also changes `dist/treasury.mjs`.
- A bundler that builds on this package must accept JSON import attributes (`with { type: "json" }`);
  esbuild, webpack 5 and Rollup with its JSON plugin do.
- The CLI bundle carries only the `version` field of `package.json`, so editing anything else there (a
  dev-dependency bump) leaves `dist/treasury.mjs` unchanged.
- Importing the library unbundled on Node 22.0 to 22.11 prints Node's `ExperimentalWarning` for JSON modules;
  it works, and Node 22.12 and later print nothing. The CLI is unaffected.

### Added — several vaults in one request
- **The Earn skill says how to spread a deposit across vaults**, on one chain or several ("1 USDC on Base and
  3 on Solana", "2 USDC on every chain"): settle the list from the operator's words, check every leg first,
  show one plan with what cannot go ahead and why, then run one complete deposit per vault, one at a time,
  stopping to ask if a leg fails. `llms.txt` carries the same text.
- **Positions and withdrawals across vaults, the same way:** "what do I hold?" is one table over every vault, and
  "withdraw everything" is one plan with what each vault can pay now, then one withdrawal per vault.
- **When the operator asks what Treasury can do,** the skill says how to answer: the chains and vaults from the live
  list, quote, deposit, check and withdraw in one vault or several, money moving only from the operator's own wallet,
  and the two ways in (an agent, or the browser app at app.temporalabs.com), in at most five lines. The skill's
  description now names that question, so the skill is loaded for it.

### Added — a guide for agents without the plugin
- **`llms.txt`**, in the npm package and at `https://raw.githubusercontent.com/TemporaLabs/treasury/v0.1.3/llms.txt` (each
  release's own copy, at its tag; the URL and the `npx` line in the guide follow the package version): the Earn skill's
  rules and every command with its flags, for an agent that runs `treasury` without the plugin. It is generated from the skill and
  the command descriptions, and CI fails when the committed file differs from what they produce.
- **`treasury --help` and `treasury <skill> --help` carry a `guide` field** that tells the agent to read it first, with the
  file's path when it sits beside the CLI and the URL. Measured on 0.1.2: with no pointer in `--help` an agent read the guide
  0 times in 9; with one, 9 times in 9, and showed all of the first-deposit terms instead of about a third.
  The plugin's copy of the CLI carries no `guide`: its Earn skill is the same text and is already loaded.

### Changed — the connect page falls back to another port
- `treasury connect` serves its page on the first free port of 53682 to 53686, in that order, instead of
  53682 only, so another program holding 53682 no longer stops sign-in or confirmation. Each of these is an
  allowed origin of the Privy app. 53682 stays first, so an operator who signed in before keeps the same
  origin; a page that falls back is a different site to the browser, and an email or social login may be
  asked for again there.
- One page at a time is now kept by a lock file next to the session (`connect-page.lock`), not by the
  port: a second sign-in or confirmation is refused while one is open, naming the port it is on. A lock
  left by a process that has gone, or by a page that has expired, is replaced.
- `TREASURY_CONNECT_PORT` still sets one port, with no fallback.

### Documentation
- The README names the two ways to use the vaults: in a browser at app.temporalabs.com, or with an agent
  through OAT.
- The earn skill now says the amount is the operator's to decide, in the same words as the chain: ask,
  do not pick. Its example amounts are placeholders (`<amount>`), in the skill, `llms.txt` and the tools
  reference. When a vault cannot pay a whole withdrawal now, the skill says what can come out and asks the
  operator what to do, instead of withdrawing or quoting a smaller amount on its own.

### Fixed
- **Windows with Node 24: the health check no longer exits `3221226505` (`0xC0000409`) after a
  correct answer** (#122). Node aborted on an internal assertion about a closing handle
  (`!(handle->flags & UV_HANDLE_CLOSING)`, `src\win\async.c`) when the CLI called `process.exit` right
  after the health check's request. On Windows the CLI now sets the exit code and lets Node end on its
  own, with a two-second backstop for a request that is still pending; macOS and Linux exit exactly as
  before. Measured on Windows, a command now takes about 0.1 s longer to end.
- `earn status --account` on an EVM chain echoes the account checksummed.
- **The earn skill no longer loads to analyse what a vault holds or why its share price moved**
  (#113). Its description now names that as out of scope, along with bridging, staking and vaults
  from other providers.
- The CLI's withdrawal refusals (a Fusion vault short of liquid funds, a Morpho V2 revert, a Solana partial
  withdrawal) now tell the agent to ask the operator about a smaller amount, as the skill does, instead
  of suggesting one.

### Dependencies
- viem 2.57.3, inlined in the CLI bundle. Treasury does not call `waitForTransactionReceipt`, the function
  this release of viem fixes.

## [v0.1.2] - 2026-10-05

### Changed — headless: a command line replaces the MCP server
- **Treasury is now a command-line program, `treasury earn <command>`, and no longer an MCP server.**
  The eight tools are the eight commands, with the same names and arguments: `earn_quote` runs as
  `treasury earn quote --direction deposit --account 0x… --amount_usdc 25`, and `treasury earn --help`
  lists every command and flag as JSON. Each run prints one JSON document — the same document the
  tool returned — and a refusal exits 1 with `{ "error": … }` on stderr. Nothing stays running between
  commands. A flag's or command's `_` may be typed as `-` (`--amount-usdc`, `prepare-deposit`), and
  `treasury --version` prints the bare version.
- The bundle is `dist/treasury.mjs` and the npm bin is `treasury`. The plugin declares no server: its
  skill runs `node "${CLAUDE_PLUGIN_ROOT}/dist/treasury.mjs" earn …` through the shell, so no server
  has to connect at session start; a new session loads the skill. The CLI reads every variable in
  `docs/configuration.md` from the environment it was started in, on every path; nothing filters
  them on the way in.
- **Upgrading the plugin removes the eight `earn_*` MCP tools.** An agent reaches the same eight
  operations through the `earn` skill, which runs the CLI; anything that called a tool by its MCP
  name must move to the command line. The skill pre-approves its own command for the turn it is used
  in, so a first run after upgrading may still show a one-time permission prompt for that command.
- Every command that cannot run as asked exits 1 with `{ "error": … }` on stderr: an unknown flag, a
  flag given twice (either spelling), a switch given a value (`--all` takes none), a vault on another
  chain. A verdict such as `WHITELIST_GATED` is still a result and exits 0.

### Changed for callers
- **MCP hosts and plugin users:** the eight `earn_*` MCP tools are now commands (the section above),
  and an MCP host that runs the old bundle must pin v0.1.1 exactly (Removed, below).
- **The default vault on Base is now Test 2B, not Test 2.** A call, or the library's `defaultVault()`,
  with no vault and no chain resolves to Test 2B. Name `--vault tlCashPlusUSDC2` to keep using Test 2,
  and to read or withdraw a position held there: `earn balance` with no vault reads Test 2B and reports
  nothing about a position in Test 2.
- **The registry spans three chains.** `earn vaults` and `listVaults()` list vaults on Base, Arbitrum
  One and Robinhood Chain. Send each prepared call on the chain its `chainId` names, and do not assume
  the asset is USDC: Test 2D's is USDG, carried in `amount_usdc` and `usdcValue` under their old names.

### Added — `treasury connect`: the operator's own wallet, in the browser
- **`treasury connect wallet | deposit | withdraw | status | disconnect`.** `connect wallet` opens a page
  on the operator's machine with one Connect button and Privy's window: a browser wallet (MetaMask,
  Rabby, Coinbase Wallet), or an email, Google, Apple or X login with a Privy embedded wallet. The
  wallets already installed in the browser are on the window's first screen, ahead of email and
  Google (four entries in all, so several installed wallets push those under "More options"); Apple,
  X and Coinbase Wallet are one click further. The wallet signs a free sign-in message: checked offline for an ordinary wallet, and through its contract
  on Base for a smart-contract wallet. `connect deposit` / `connect withdraw` build
  the calls for the connected account, refuse anything outside the registry or paying anyone
  else (and any batch other than approve + deposit, withdraw or redeem on one vault and one chain,
  or calldata that is not its canonical encoding), and hand each call to the wallet in turn on a
  confirm page; the operator confirms on the page and
  in the wallet. Each transaction comes back with `verified` read from the receipt — `matched`,
  `extra_transfer` (the wallet also moved money besides the call), `mismatch`, `reverted` or
  `unverified` — and the flow stops at the first one that did not land as confirmed. The result's
  `status` is `completed` only when every call landed; otherwise `stopped` with a `reason`, or
  `not_reported` when no transaction came back. Each command returns within nine minutes. Nothing
  signs.
- The confirm page links each sent transaction on the chain's explorer, shows the wallet's balances
  (read once) and warns when a deposit needs more than the wallet holds or there is nothing for the
  network fee, without blocking the button. A call declined in the wallet sent nothing, so the page stays
  open to confirm it again or cancel; a declined sign-in offers "Sign in again". An error after the
  wallet was asked to send, with no hash, is reported as not known to have gone out, never as "not sent".
- Coinbase Wallet's own entry in the sign-in window (the Coinbase SDK, for its mobile app or a smart
  wallet) is untested in this release (#88). It is separate from the Coinbase Wallet browser
  extension, which, like any installed wallet, is listed on the window's first screen.
- `dist/connect-page.js`, the page, built from `connect-page/` with its own dependencies so none of
  them enters this package's. No WalletConnect or Reown code is included. The page's notices are in
  `THIRD_PARTY_NOTICES.connect-page.md`.
- `PRIVY_APP_ID`, `TREASURY_CONNECT_PORT`, `TREASURY_CONNECT_HOME`, `TREASURY_CONNECT_NO_OPEN`, all optional.

### Added — the operator acknowledges before any signing page opens
- **`connect deposit` and `connect withdraw` run twice.** The first run builds and gate-checks the
  calls, opens nothing, and returns `status: "needs_acknowledgement"` with `acknowledgement`: one fixed
  text, written by the CLI rather than the agent, naming the amount, chain, vault and its explorer link,
  the receiver, that a deposit asks the wallet twice (approve, then deposit), the vault's warning and the
  disclosures, ending in a yes-or-no question. On the
  operator's yes, the same command with `--ack <code>` opens the page. The code works once, for 15
  minutes, and only for exactly the calls acknowledged; a completed sign-in or a disconnect voids it. The
  `earn` skill posts the acknowledgement word for word before every page open, so an operator's earlier
  yes never carries over to the next deposit or withdrawal.
- The acknowledgement states the disclosures in plain words, short enough to read every time (about
  1,560 characters for a deposit, down from about 2,600). The full text stays in `earn terms`, and the
  `earn` skill still shows it in full before a first deposit.
- The disclosure on who signs now names both paths: the operator's own wallet through `connect`, or
  the operator's own signer. It said only "the operator's own signer".

### Removed
- The MCP server: `dist/mcp-server.mjs`, the `treasury-mcp` bin, `plugin/.mcp.json`, and the
  `@modelcontextprotocol/sdk` dependency (about 90 fewer installed packages; the bundle is 1.5 MB,
  was 2.1 MB). **An MCP host that runs the old bundle must pin v0.1.1 exactly**
  (`npm install --save-exact @temporalabs/treasury@0.1.1`): a `^0.1.1` range resolves to this release,
  which has no `dist/mcp-server.mjs`.
- For contributors, `npm run mcp` is replaced by `npm run cli`, which runs the CLI from source.

### Added
- **Earn on more than one chain: Arbitrum One joins Base** (#62). Every tool that takes `vault` also
  takes `chain` (`"base"` or `"arbitrum"`). Base stays the default chain: a call that names neither a chain
  nor a vault stays on Base (see Changed for callers for its default vault). Naming a chain alone uses that chain's default vault; a `vault` and
  a `chain` that disagree are refused. Results name the chain, and a prepared envelope carries
  `chain` and `chainId` ahead of its calls.
- **Tempora Labs Cash Plus USDC (Test 2C)**, `tlCashPlusUSDC2C`, the default vault on Arbitrum One: a
  Morpho Vault V2 over native USDC, measured open to any account at block 511,070,816.
- **Robinhood Chain joins as the third chain** (#89), `chain: "robinhood"`, with
  **Tempora Labs Cash Plus USDG (Test 2D)**, `tlCashPlusUSDG2D`, its default vault: a Morpho Vault V2
  over **USDG**, the first vault whose asset is not USDC. Measured open to any account at block
  79,974,900; deployed at block 79,381,803. Amounts for it are USDG, in USDG's own decimals; the
  argument `amount_usdc` and the field `usdcValue` keep their names for every asset. Its variables are
  `TREASURY_RPC_ROBINHOOD`, `TREASURY_LOGS_RPC_ROBINHOOD` and the alias `ROBINHOOD_RPC_URL`; its explorer
  link is Robinhood Chain's Blockscout; the connect page offers it as a wallet chain.
- Chains are listed in a declared order — Base, Arbitrum One, Robinhood Chain — rather than by chain id.
- `earn_vaults` returns `chains` — the chains a deposit can go to, the default first, each with its
  default vault — and `defaultChain`. The `earn` skill has the agent ask the operator which chain
  before preparing a deposit when they have not said, and never for a withdrawal or a balance.
- `TREASURY_RPC_ARBITRUM` and `TREASURY_LOGS_RPC_ARBITRUM` (and the alias `ARBITRUM_RPC_URL`). A chain
  reads only its own variables.
- **An endpoint for the wrong chain is named, not guessed at.** `earn_status` takes `chain`, and
  reports `rpc: "wrong_chain"` with `rpcChainId` when a configured endpoint answers for a different
  chain, `chainVerified: false` when it would not say, and `logsRpc` for a separate logs endpoint.
  A pre-flight, a quote or a balance through such an endpoint is refused, naming the variable.
- A signer rule, first in `signer_rules`: send each call on the chain its `chainId` names. The
  envelope's `next_step` opens by naming the chain.
- The event scan reads Infura's range refusal (`range N exceeds limit of 10000`) as a window.

### Changed
- **The `earn` skill's description names Robinhood Chain and USDG**, beside Base, Arbitrum and USDC, so a request about idle USDG on Robinhood Chain reaches the skill (#104).
- **Tempora Labs is named in full** in the documentation, the skill body, the connect page and the pre-deposit terms; their wording changed only in that name (`source` notes the revision).
- **Tempora Labs Cash Plus USDC (Test 2B) is the default on Base**, and Test 2 becomes the demo
  vault: still listed, open and depositable, chosen by naming it. Test 2B's cash-like leg is a
  savings-rate token, not a lending vault (#47). Morpho's app has no page for it, so it carries no
  `app` link, and `src/links.ts` now offers one only for vaults Morpho is known to list.
- The registry marks one default vault **per chain** (it was one in total), and
  `src/config/earn.ts` names them in `defaultVaultByChain`, with `defaultChain` beside it.
- `TREASURY_LOGS_FALLBACK` set to a URL names a Base endpoint: on Arbitrum One and Robinhood Chain a
  set variable means no fallback. Unset, each chain falls back to its own public endpoint.
- `scripts/registry-check.ts` reads each row on its own chain, and reports a chain whose endpoint
  did not answer, or answered for another chain, as not checked.
- A vault's explorer link is its chain's (Arbiscan on Arbitrum One). A chain with no explorer on
  record now fails loudly instead of producing a broken link.
- A registry with no vault on the default chain is refused when it is loaded, with the cause named.

### Fixed
- `earn quote --direction withdraw` no longer explains every Morpho V2 revert as a liquidity
  shortfall. That note applies only to Fusion, which pays withdrawals from its own balance; on
  Morpho V2 the quote now shows the chain's own revert reason and says a smaller amount may pass
  (#78). The Fusion note now carries the revert reason too. `earn balance` likewise keeps its
  "the rest needs an unwind" note for Fusion; on Morpho V2 a paid idle-balance withdrawal is reported
  as what can come out now, with more possibly withdrawable.
- From the release review of `treasury connect`:
  - A full withdrawal's acknowledgement no longer says it redeems "every share the account holds":
    `--shares_exact` is not checked against the chain there, so the text now says the amount given is
    the whole position only if it equals the account's share balance. The confirm page names such a
    step "Redeem <vault> shares".
  - The confirm page sends each transaction with its `chainId`, so a wallet whose network changed after
    the switch refuses it rather than sending it on the wrong chain.
  - A second tab of the same confirm page cannot send a step that is already being handled, and a flow
    that ends before every call was reported always gives a `reason`.
  - An acknowledgement whose expiry cannot be read counts as expired.
  - `connect withdraw` and `earn prepare_withdraw` refuse `--amount_usdc` together with `--all`, and
    `--shares_exact` without `--all`, instead of silently using one of them.
- A chain's own name in an RPC URL (`…/arbitrum/<key>`) is no longer treated as a secret, so an
  error that names the chain is not masked.
- From the release smoke test:
  - A `previewDeposit` that fails because the RPC failed (a rate limit, for one) is reported as such
    in the pre-flight findings and in `earn quote`'s `expectedShares`, no longer as a revert by the vault.
  - A withdrawal's acknowledgement leaves out the vault warning's advice on how much to deposit.
  - The confirm flow reads the chain's block number when it starts, and a receipt mined before it is
    `mismatch` (it is not this flow's transaction) instead of `matched` (#102).
  - `earn balance` no longer reports a full exit on a vault with no liquid balance as refused twice:
    only the full withdrawal was asked, and the note says no smaller one was tried and whether the
    vault's chassis can still pay one: a Morpho V2 vault may, a Fusion vault likely not until it unwinds (#103).
- `scripts/registry-check.ts` reports a failed `eth_getCode` as not checked, through the same
  redaction as every other read; it used to escape as an uncaught error.

### CI
- Offline tests show that `scripts/sync-plugin.sh --check` and `scripts/check-versions.sh` can fail, and
  fail for the reason they name (#60).
- The live Base whole-history test no longer times out at the 20-second default: it allows two
  minutes, and accepts either a whole history or a scan that says it was cut short and gives no
  lifetime figure (#70).
- CI runs the bundled CLI and asserts the exact `earn` and `connect` command and flag sets.

### Dependencies
- viem 2.57.2, inlined in the CLI bundle; esbuild 0.28.2, which builds the connect page (#119).
- Development: vitest 5.0.3 and `@types/node` 22.20.5 (#117).

## [v0.1.1] - 2026-09-29

### Added
- **The Claude Code plugin and the `earn` skill now ship from this repository**, in
  [`plugin/`](plugin/) (#53). Up to v0.1.0 they shipped from a separate plugin repository, which
  carried byte copies of this repository's bundle, refreshed by hand. The copies in `plugin/` are now
  written by `npm run build` in the same commit and checked by CI, so a tool change and its skill text
  land in one pull request. The install id is unchanged (`treasury@treasury`); the marketplace source
  is now `TemporaLabs/treasury`. The move does not change the npm package's contents: `plugin/` is
  outside its `files` list.
- `AGENTS.md`, instructions for coding agents working in this repository (#49).

### Fixed
- The package's `treasury-mcp` command now starts the server: the entry check compares the file's
  identity, not the name it was invoked by (#27, fixes #22). A script that imports or preloads the
  bundle no longer starts it, whatever that script is named.
- The MCP server reads its own `package.json` and vault registry when run through a symlink with
  `--preserve-symlinks-main`; it failed at startup before (#57).
- `earn_quote` and `earn_balance` name `instantLiquidity` in their descriptions, and the prepare-tool
  population is derived rather than listed (#29, fixes #17).

### Changed
- The project is named Open Agent Treasury (OAT), the treasury management system for AI agents, with
  a mascot and a simpler README (#33, #37, #39, #41, #43).
- The install docs cover the published npm package, use an absolute MCP path, and compare a published
  bundle to its tag (#23, #24).

### CI
- The documentation version pins must agree, and on `main` equal `package.json`'s version; a release
  moves them in its own pull request (#30, #55).
- The publish workflow checks the plugin's copies, every version declaration and the install pins at
  the tag, and polls the registry for up to ten minutes, warning rather than failing on a timeout
  (#28, #55, #57).
- `prepack` also refuses rebuilt third-party notices that differ from the committed file (#57).
- Dependabot no longer proposes TypeScript or `@types/node` majors (#25); GitHub Actions and
  development dependencies bumped (#20, #55).

### Not supported in this release
- **Codex.** `plugin/` carries Codex manifests and Codex installs the plugin (#55 corrected a policy
  value Codex refused), but the server does not start there: measured on Codex 0.155.1, Codex does
  not expand `${CLAUDE_PLUGIN_ROOT}` in the launch path. With Codex, register the npm package's
  bundle by its absolute path with `codex mcp add`
  ([docs/install.md](docs/install.md#claude-code--the-plugin)).

### Upgrading an earlier Claude Code install
Remove the old marketplace first — adding the new one while it is still configured is refused,
because both are named `treasury` — then add the new one and reinstall. Removing the marketplace also
uninstalls the plugin, so the last step is needed:

```bash
claude plugin marketplace remove treasury
claude plugin marketplace add TemporaLabs/treasury@v0.1.1
claude plugin install treasury@treasury
```

Then restart your Claude Code session so the tools connect.

## [v0.1.0] - 2026-09-18

The first public release. Everything below is what ships in it.

### Added
- **The `treasury` MCP server** — eight `earn_*` tools that read a Tempora vault and prepare
  unsigned deposits and withdrawals for the operator's own signer. No `sign`, no `send`; the tool
  list is asserted in CI.
- **The `earn` skill**, which tells an agent how to drive those tools and what to refuse. It ships
  from [TemporaLabs/treasury-plugin](https://github.com/TemporaLabs/treasury-plugin) together with
  the bundled server, not from this repository: the plugin reads this package, never the reverse.
- **Simulation-based pre-flight.** `earn_status` and `earn_quote` simulate the real `deposit()`
  from the account's address and report `OPEN_READY`, `NEEDS_APPROVAL`, `WHITELIST_GATED`,
  `REVERTED_OTHER`, `REFUSED_BY_CLIENT` or `UNRESOLVED` — never trusting `maxDeposit()`.
- **Exit measured by simulation.** `earn_balance` reports `exit.exitableNow`, what a withdrawal of the
  whole position would actually return at this block, next to `usdcValue`, what it is worth.
- **The transactions behind the scan.** `earn_balance` reports `scan.depositTxs` and
  `scan.withdrawTxs` — `{ txHash, blockNumber, amountUsdc }`, oldest first — projected from the
  logs the basis scan already fetched, so an explorer link needs no second query. Each list holds
  at most the 100 most recent; the counts remain the totals.
- **Whole-history basis.** Entry basis and accrued yield come from the vault's own events, from its
  deployment block; they read `unknown` unless the scan covered the whole history.
- **The unsigned envelope.** Every prepared call returns inside
  `{ requires_signature: true, status: "unsigned", calls }`.
- **Prepared calls carry their own decoding.** Alongside the raw `data`, every call reports
  `function` (e.g. `approve(address spender, uint256 value)`) and `args` by name, so an operator
  signing through a block explorer's Write Contract form does not hand-decode calldata. Both are
  produced at the same call site as `data`, from the same arguments, so they cannot drift from it.
- **The hand-off to the signer, in the skill.** Before any prepared call reaches a signer the agent quotes
  every destination back to the operator with the message it came from and waits for the paste-back;
  "go" approves the plan, never the address; a config file, an environment variable or an earlier
  session is never a source. The default signing path is the operator's own terminal, sending the
  envelope's `to`/`data` raw.
- **Endpoint redaction.** A keyed RPC URL never appears in tool output, on any failure path.
- **A signed, reproducible bundle.** `dist/mcp-server.mjs` is committed, rebuilt in CI byte-for-byte,
  and carries a provenance attestation on the public repository.
- **Licence: Apache License 2.0** from launch, with `NOTICE`.
- **A Developer Certificate of Origin** (`DCO.md`, the standard text from developercertificate.org),
  certified per commit by a `Signed-off-by` trailer and checked by a GitHub check that reads every
  commit on a pull request.
- **Two vaults offered.** The default is Tempora Labs Cash Plus USDC (Test 2) on Base, a Morpho Vault
  V2 open to any account. Cash Plus USDC (Test 2A), an IPOR Fusion vault, stays listed with
  whitelist-gated deposits; for an account it has not admitted the skill tells an
  agent to stop rather than substitute.
- **No depositor address is configured anywhere.** For the gated vault, the fork tier discovers a
  whitelist member from its own AccessManager, events then `hasRole`, and never writes one down.
- **Pre-deposit disclosures** are plain-language terms this repository owns, including that the default
  is a Tempora-curated destination on which Tempora can set fees.
- **The default's fee and position notes say what the chain says.** Its fee timelocks are 0, so a fee
  can be introduced without notice; and one of its positions lends against a stablecoin priced at
  par by a fixed oracle, which the fund's loss model does not price.
