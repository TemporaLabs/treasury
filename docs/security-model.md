# Security model

One sentence: **Treasury supplies judgement; your signer supplies the gate.** Everything below is
how that sentence is made true in code rather than in a promise.

## The boundary

Treasury has four kinds of command. READ commands return facts about a vault and a position: on the EVM chains as
the Tempora API reads them, on Solana from the chain. PREPARE commands return unsigned steps (on the EVM chains, the
steps of a Tempora API request, each checked first; [below](#the-vaults-on-the-evm-chains-treasury-earn-and-treasury-connect)).
CONNECT commands hand steps that passed a check to the operator's own wallet, which asks for approval each time, and
report what landed ([below](#the-wallet-connection-treasury-connect)). INVEST commands do the same for the steps the Tempora
API prepares for a Smart Growth portfolio, each checked before the wallet sees it
([below](#smart-growth-portfolios-treasury-invest)). Nothing in the package signs or holds a key, and
a command that did would be a design change the project refuses.

`TREASURY_PROPOSE_ONLY=1` leaves only the READ and PREPARE commands: the others are refused, and no page is opened
([configuration](configuration.md#propose-only)).

```
   agent ──▶ Treasury ──▶ { requires_signature: true, status: "unsigned", steps: [...] }
                          (on Solana, one transaction: {...} in place of steps)
                                              │
                          your signer — a wallet, a policy engine, a token-bound account
                                              │
                                            chain
```

The envelope is the point: an unsigned build is **structurally distinguishable** from anything that
has happened. A consumer, a test, or a policy engine can assert on `requires_signature` and
`status: "unsigned"` rather than parsing prose.

## What enforces it

**`tests/boundary.unit.test.ts`** parses every TypeScript file under the package with the TypeScript
compiler and fails the build if any file:

- imports, requires or dynamically loads anything outside the package and its four declared
  dependencies (`viem`, `zod`, `@solana/kit`, and `@temporalabs/client`, the Tempora API's own client,
  through which `treasury earn`, `treasury connect` and `treasury invest` reach the API);
- reads an environment variable that is not on the allowlist
  ([`configuration.md`](configuration.md)), or reads one with a computed key;
- starts a process, except the named files — the test tiers that spawn the reconciliation script, a
  Solana fork node and the committed bundle, and
  `src/connect/open.ts`, which may start only the platform's own "open this URL" command
  (`open`, `cmd /c start`, `xdg-open`);
- reaches a private test seam from shipped code.

It is written as an analysis of the AST, not a grep for a string, because a rename defeats a grep and
a template literal defeats a regex. It has a control: fixtures that *must* fail it, so the gate cannot
go vacuous.

**CI** rebuilds `dist/treasury.mjs` from source and fails if the committed bundle differs by a byte;
runs the bundle and asserts the exact command list, the exact flag set of every command, and
the absence of `sign`, `send` and `transfer`; and, on the public repository, mints a provenance
attestation for the bundle and verifies it before the run can go green
([`runbooks/verify_the_bundle.md`](runbooks/verify_the_bundle.md)). The attestation covers
`dist/treasury.mjs`; the connect page `dist/connect-page.js` is held to a fresh rebuild and checked for
WalletConnect code, but not attested.

## Keys

Nothing in the package reads, derives, logs or transmits a private key. There is no code path for it.
The Solana fork tier signs with a key generated for the run and funded only on a local Surfpool fork; the live
tier only reads. Who may deposit into a gated vault is the Tempora API's to check per account, and is never written
into the repository.

## Secrets in output

A keyed RPC URL is a secret. Every tool handler runs inside a guard that redacts endpoints from
anything it returns or throws; the health check reports which environment variable supplied the
RPC, never its value. This is tested against real provider failure shapes with synthetic keys.

## Measurements, not assumptions

The parts of a vault's interface that lie are not trusted:

- `maxDeposit()` says "unlimited" behind a whitelist on one chassis and `0` on an open vault on
  another — so access is a **simulated deposit** from the account's address.
- `maxWithdraw()` reports an entitlement, not what the vault can pay — so exit is a **simulated
  withdrawal**.

On Solana these are the commands' own readings. On the EVM chains the commands report the Tempora API's readings
(its simulated approve-then-deposit check, its simulated withdrawable floor), as the API's: a share balance it could
not read is `unknown`, never 0, and basis and yield are reported as not available.

## What this model does not cover

The vault contracts and the protocols they hold, the RPC provider's honesty, the Tempora API's record of the vaults on
the EVM chains (below), for `treasury invest` the Tempora API and the portfolio provider behind it (below), the agent runtime
that hosts the plugin, and, for `treasury connect`, Privy's service and the keys it manages for an
embedded wallet, and the browser and wallet extension the operator confirms in. Treasury believes the RPC; it cannot verify the chain. And Treasury cannot
stop a model from *reporting* that something was deposited — nothing at a command boundary can. What it
can do is make an unsigned build impossible to mistake for a completed one, by shape. For the same
reason it cannot prove an operator answered `connect`'s acknowledgement: it can only make the page
open for nothing but the calls that text described.

## The wallet connection (`treasury connect`)

`treasury connect` hands calls to the operator's own wallet; it does not sign. What protects that path:

- **A page on the operator's own machine, for one flow.** Each sign-in or confirmation starts a server
  on the machine's loopback addresses (`127.0.0.1`, and `::1` where IPv6 is on) that answers only requests carrying its random secret, its own `Host`, and (for
  every POST) its own `Origin`, takes one result at a time, and closes itself when the flow ends or
  after nine minutes. Nothing is hosted by Tempora Labs.
- **The account is proven, not claimed.** Both sign-in paths — a browser wallet, or a Privy embedded
  wallet from an email or social login — sign a free sign-in message whose nonce is the flow's
  secret. An ordinary wallet's signature is checked offline; one that fails that check is put to the account's
  contract through your Base RPC (the one RPC read `treasury connect` still makes on the EVM chains). Passing this
  local check does not sign in to the Tempora API, which accepts only a signature made with the account's own key, so
  smart-contract wallets are [not supported](install.md#connecting-a-wallet-treasury-connect). A Solana wallet's signature (ed25519) is checked offline. The session file records only the address, how the page
  said it signed in, and when; it is created owner-readable only and holds no credential.
- **On the EVM chains, every step is checked before the page may send it**: the Tempora API prepares it, and
  `@temporalabs/client`'s own `checkSteps` holds the whole request to what was acknowledged, before the page opens and
  again after every step ([below](#the-vaults-on-the-evm-chains-treasury-earn-and-treasury-connect)). The page is
  handed only a checked step that is ready and that the API's next action names, reads it again from this process just
  before the wallet is asked, and sends exactly its destination, data and value.
- **On Solana, a gate on the transaction's bytes** (`src/connect/gate-solana.ts`). The page builds the
  transaction when the operator confirms, and the gate decodes it and admits it only if every
  instruction is a compute-unit limit, the connected account's own token-account creation for the
  vault's asset or shares, or this vault's deposit or withdrawal for the connected account, with that
  account as fee payer and only signer, no lookup table, and the vault's own token and share accounts.
  The admitted transaction is then simulated; a withdrawal is refused unless the simulation burns every
  share acknowledged, less at most one share unit of rounding per withdraw instruction, because Kamino's program pays what a reserve can and keeps the rest of the shares,
  rather than failing, when one part of a withdrawal asks for more than its reserve can pay.
- **The operator acknowledges before any page opens.** `connect deposit` and `connect withdraw` first
  return a fixed text, written by the CLI, naming the amount, chain, vault and explorer link, receiver,
  the vault's warning and the disclosures, and open nothing. The page opens only on a second run that
  carries that acknowledgement's code: single-use, valid for 15 minutes, and bound to a digest of what
  will be asked of the wallet: on the EVM chains the connected account, the vault the API lists (its product id,
  chain, vault and asset address), the action, the amount and, for a deposit, the terms version and sha256 the text
  names and the deposit sends (on Solana, of the intent: account, vault, action and amount, since
  the transaction is built when the operator confirms and the Solana gate holds it to that intent). The code binds the page to the text the CLI issued: one page, for
  exactly those calls. It does not prove the operator read the text or said yes, because the agent
  that receives the code can pass it back; asking is the agent's conduct, which the skill requires,
  and the wallet's own prompt remains the confirmation no agent can give.
- **A plan** (`connect plan`) is one fixed text for up to 8 deposits and withdrawals, with its own code,
  valid for 60 minutes and spent leg by leg, in order. Each leg is bound to the same digest its own
  acknowledgement would be, and is worked out again, held to that digest and checked as its own run would be; a
  leg that does not complete ends the plan. `connect plan --run` serves one page for every leg, EVM and Solana: a Solana leg is gate-checked when it
  starts and its transaction built again at the operator's press, and only a signature for a transaction built for
  that leg, paid for by the connected Solana account, verifies. Its
  secret and port are kept in the owner-readable `connect-plan.json` for the plan's life, so a later run
  serves the same tab; a secret is only ever served on the port it was minted for. A run records only
  on its own plan, and a completed sign-in or a disconnect deletes the plan.
- **The operator confirms every call twice:** on the page, which shows the call's description (on the EVM chains,
  read from the checked step's own calldata, with the decoded call; amount, vault, receiver), the vault, its address
  and explorer link; and in the wallet's own prompt
  (the extension, or Privy's dialog, which the page always asks Privy to show). On a plan's page every
  leg is listed this way before the operator starts it; the page then asks the wallet for each call in
  turn, and the wallet's prompt is that call's confirmation.
- **What landed.** On the EVM chains each hash goes to the Tempora API, which reads the chain at it and says how the
  step landed; that reading is the `verified` reported, and the next step is offered only once the API has recorded
  this one, the API's next action (`next`) names it, and the whole request passes the check again. Any other next
  action (wait, done, failed, cancelled, expired, a hash asked back, or one this client does not know) offers
  nothing to send. The API's check, like Solana's here, is the vault's or
  token's own effect for the connected account and the exact amount, never the transaction's own `from`/`to` (a
  smart-account wallet relays a call inside a batch, so those name a relayer); any other movement of the asset out
  of the account in the same transaction is reported as `extra_transfer`, never folded into a match. On Solana the landed
  transaction must name a blockhash the page was handed (each transaction is built when the operator
  confirms, and its blockhash recorded) and be paid for by the connected account; anything else is
  `mismatch`, whatever its balances show. Its token-balance changes must then match: a deposit takes
  the acknowledged amount of the asset, or less by under one share's worth (the program mints whole shares
  and takes only what backs them), and mints shares (more taken is `extra_transfer`), and a withdrawal burns
  the acknowledged shares, less at most one share unit of rounding per withdraw instruction, and pays the asset.
  What a withdrawal paid is read from every token account of the asset in the transaction: the balances must
  add up, any other owner whose balance rose is reported in `alsoMoved` as `extra_transfer`, and what was paid
  (including that) must be at least what the simulation of the same transaction paid and, for a withdrawal by
  amount, the amount acknowledged less what Kamino keeps per withdraw instruction; less is `mismatch`. A
  transaction with no token-balance records, or records that cannot be paired, is `unverified`. SOL the
  transaction moved is not checked, just as ETH is not on EVM. A wallet that rebuilt the
  transaction with a newer blockhash would be reported as `mismatch` rather than matched. The next call
  is offered only after the previous one is confirmed this way.
- **No WalletConnect code ships.** The page bundle stubs out every `@walletconnect` / `@reown` module
  (some are under a licence that is not open source) and its build fails if one returns; the page's CSP also blocks
  WalletConnect's servers. The Privy app ID in the page is a public identifier; no Privy secret
  exists anywhere in this package.
- **Tests pin the page's source and policy** (`tests/connect-page-source.unit.test.ts`). They read
  every file under `connect-page/src` as text: the page may ask a wallet only for `personal_sign`
  (sign-in), `eth_estimateGas`, `eth_sendTransaction` and a chain switch, and a Solana wallet only to sign
  the sign-in message and to sign and send the transaction the Solana gate admitted; outside the invest view
  (`connect-page/src/invest.tsx`, [below](#smart-growth-portfolios-treasury-invest)) it may not sign typed data,
  send raw transactions, touch key material, write HTML from strings, store anything in the browser,
  or reach the network except by a direct `fetch` of its own local server. The
  Content-Security-Policy is pinned host by host, and `tests/connect.unit.test.ts` checks that the
  server sends exactly that policy with the page. These are tripwires for the ordinary, literal
  forms, so adding a wallet method or a destination the usual way fails the suite and gets a
  reviewer's eyes; they are not a proof. A text scan cannot follow every computed name, the bundled
  Privy library is not scanned, and the policy admits images from any HTTPS host, so it limits
  scripts, frames and connections but is not an exfiltration boundary.

## The vaults on the EVM chains (`treasury earn` and `treasury connect`)

On Base, Arbitrum One, Robinhood Chain, Ethereum and Monad, `treasury earn` and `treasury connect` reach the Tempora
API and nothing else: its MCP endpoint for every read and request, its HTTP routes for the owner's sign-in. **A Tempora
Labs service is in the request path**: the API lists the vaults, reads positions and quotes, prepares every deposit
and withdrawal, and records each step. Treasury names these vaults only by their contract addresses, and keeps only
each chain's default vault address (`src/config/earn.ts`): the address picks the vault the API lists, and a deposit
reaches that vault. Nothing the API says about a step is
trusted. One exception, for a withdrawal only: when the API answers that it knows no such vault, a vault in the registry this
client ships (`registry/vaults.json`) is withdrawn from by that row's contract, chain, asset and decimals, with every check
below unchanged. What protects this path:

- **The terms are the API's, checked here.** A vault's terms text is hashed locally (SHA-256 of its UTF-8 bytes) and
  refused when it does not match the sha256 the API sent with it. A deposit is prepared only for the sha256 the
  operator was shown, and sends that sha256 with the terms version; terms that changed since are refused.
- **Every step is checked before the wallet sees it, and the whole request again before each step.** The check is
  `@temporalabs/client`'s own `checkSteps`, which reads each step's calldata, not what the API says about it, against
  the vault the API lists and the amount the operator asked for: an approval only to the vault's asset, for exactly
  the deposit's amount, with the vault as spender and never unlimited; a deposit only into that vault, paying the shares
  to the connected account; a withdrawal or redeem only from it, paid to and owned by the connected account, for
  exactly the amount; no attached value; each on the vault's chain. A request that fails it when it starts is
  cancelled and nothing is asked of the wallet; one that fails it later stops, and nothing more is sent.
- **A sent step is never sent again.** A step the API puts up again after it was sent is refused. A hash the page could
  not hand over is still handed to the API, by that hash, once. A hash the API refuses to record stops the flow with
  the hash and says not to send it again. A wallet error after the wallet was asked to send, with no hash, is "not
  confirmed sent", and the result names the request to read with `earn request`.
- **The owner signs in to the API with their own wallet**, as for `treasury invest` (below): the message is checked
  line by line first, and one token serves both of the API's doors. The sign-in page opens only when the API needs a
  sign-in, before the signing page; a sign-in the API asks for while the signing page is open stops the flow instead.
- **Owner calls act for the connected wallet only.** An `--account` other than it is refused before anything is asked.

**What this cannot check:**

- **The API's record of the vault.** Which contract is the vault, which is its asset, its decimals and its chain are
  the API's word. The check catches a step that does not match that record; it cannot catch a record that is wrong. A
  record naming the wrong vault would have a deposit reach that vault.
- **The API's word on state.** Positions, quotes, gates, a step's landing and a request's state are the API's reading.
- **What the vault does.** As everywhere, the vault contract and the protocols it holds are not Treasury's to check.

## Smart Growth portfolios (`treasury invest`)

`treasury invest` deposits into and withdraws from Smart Growth portfolios, which an outside provider holds on
BNB Chain, through the Tempora API. As for the vaults on the EVM chains, **a Tempora Labs service is in the request path**:
the API lists the portfolios, prepares every request and records each step. Nothing it says about a step is
trusted. What protects this path:

- **The owner signs in to the API with their own wallet.** The API's sign-in message is checked line by line before
  the wallet is asked to sign it (`src/invest/challenge.ts`): the API host this release pins (or `TREASURY_API_URL`),
  this client, the connected wallet, and an expiry at most five minutes away. A message naming any other host is
  never signed. The token the API issues is kept in its own file, readable only by its owner
  (`owner-tokens.json` beside the connect session), keyed by host, client, wallet and use; `connect disconnect`, or
  connecting another wallet, forgets it. `TREASURY_API_URL` therefore decides which host a sign-in is given for.
- **Every step is checked before the wallet sees it, and the whole request again before each step.** The checks are
  `@temporalabs/client`'s own (`checkPortfolioDeposit`, `checkPortfolioWithdrawal`), which read the step's bytes, not
  what the API says about them. A deposit's transfer must be `transfer(smartAccount, amount)` on the USDT contract
  this release pins, for exactly the amount asked, with no value. A withdrawal's authorizations must debit the smart
  account the API's positions name, pay the connected wallet, settle in USDT on BNB Chain, expire within the hour,
  and ask in total for no more of any asset than the account held before the first signature, counting what the wallet
  has already signed. A refused check stops the command; nothing more is signed or sent.
- **The smart account is checked to be yours** (`src/invest/account.ts`). The API names it, but its address is computed
  from its owner's address and a number, so Treasury derives your accounts' addresses itself and sends a deposit only to
  one of them. When the account is already on chain, Treasury also reads its current owner there, and it must be the
  connected wallet. A withdrawal starts only from an account whose owner on chain is the connected wallet, or, before it
  is on chain, from one derived for it. If the chain cannot be read, or no address matches,
  no transfer is sent and no withdrawal is authorized.
- **One balance is read from the chain, and cross-checked.** A funded account that has not yet rebalanced holds only
  idle USDT, which the API lists as a rounded `idleUsd` figure with no raw balance. For such an account, and only
  for `invest withdraw`, Treasury reads the account's exact USDT balance from BNB Chain's public RPC (one `balanceOf`
  call, `src/invest/withdraw.ts`) and bounds the withdrawal by it. If the chain's balance differs from `idleUsd` by more
  than a cent or one percent (whichever is larger), nothing is signed. The RPC is a public one, so its answer is not
  trusted on its own: the balance has to agree with the API's figure, and a transfer larger than the account really
  holds fails on chain. A holding the API already lists is used as it is, with no chain read.
- **A sent transfer is never sent again.** When the page could not record a transfer's hash, the hash still goes to
  the API, which reads the chain itself. When the API does not take it, the command stops with the hash and says not
  to send again. A wallet error after the wallet was asked to send, with no hash, is shown as "not confirmed sent".
- **The invest page may do more than the connect page, and only it.** `connect-page/src/invest.tsx` may also ask the
  owner's wallet to sign a checked withdrawal authorization (`eth_signTypedData_v4`) and the enrolment's raw bytes
  (`personal_sign` over hex). Before typed data is signed, the standard `EIP712Domain` type is added, because a
  wallet signing through `eth_signTypedData_v4` signs a missing domain type as an empty one, which binds neither the
  chain nor the account. The page acts only through the wallet whose address is the connected one, and switches it
  to BNB Chain before typed data or a send. Every signature it returns is checked to be that wallet's before the command uses it. The
  source tests pin all of this; every other page file keeps the connect page's narrower set.

**What this cannot check:**

- **Which portfolio a smart account serves is the API's word.** Treasury checks who owns the account, not which
  portfolio it was opened for.
- **An account past the first 100,000 numbers of its owner.** Treasury cannot derive it, so it refuses a deposit to it.
  A withdrawal from it still works, by its owner on chain.
- **The enrolment signature is blind.** It is a 32-byte hash the provider builds and does not document. The check
  confirms its kind, purpose, chain and length, nothing about what it commits to, and many smart accounts accept
  a `personal_sign` over a 32-byte hash as their own signature. The page says it is a code that cannot be read, to
  be signed only for a deposit the owner just started. Only this form is taken: an enrolment in any other form (a
  contract wallet's typed-data one, for example) is refused before anything is signed.
- **The portfolio id a withdrawal names** is the request's own, taken from the API's first answer. Every authorization
  and every later answer is held to it, and a request that names none is refused.
- **The API's word on state.** Positions, balances and a request's state are the API's reading; the withdrawal
  bound is only as independent as that reading.

