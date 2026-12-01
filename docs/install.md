# Install

Treasury is a command-line program plus an agent skill: the agent runs `treasury earn <command>` (or
`treasury connect <command>`) with its shell and reads the JSON it prints. Nothing stays running between commands. Two ways to get it in
front of an agent.

## Claude Code — the plugin

```bash
claude plugin marketplace add TemporaLabs/treasury@v0.2.1
claude plugin install treasury@treasury
```

`@<ref>` pins the marketplace to a tag or a branch, and is recorded with the marketplace entry, so
`claude plugin marketplace update` refreshes *that* ref rather than moving the install onto another
branch; `#<ref>` is equivalent. Prefer a tag — it is immutable. Before a release is tagged, pin its
release branch instead (`TemporaLabs/treasury@release/v0.2.1`); dropping the suffix entirely tracks
this repository's default branch.

The plugin is the [`plugin/`](../plugin/) folder of this repository: its manifests, the `earn` skill,
and a copy of this repository's own `dist/treasury.mjs`, `dist/connect-page.js` (the page
`treasury connect` serves) and `registry/vaults.json`, made by
`npm run build` in the same commit. The plugin gives Claude Code the `earn` skill, which runs its copy
of the bundled CLI with a bare `node` — `node "${CLAUDE_PLUGIN_ROOT}/dist/treasury.mjs" earn …` (or `connect …`) — once
per command. `plugin/` carries a version-only `package.json` and no lockfile, so a marketplace install
copies files and runs no dependency install. **Node 22.12 or later is required and must be on `PATH`** —
without it every command fails with the shell's own `node: command not found`.

**Windows with Node 24, before v0.1.3:** the health check (`earn status`) prints its answer and then
exits with `3221226505` (`0xC0000409`), so a caller that trusts the exit code reads success as a
failure (#122). Measured on Node 24.0.0 and 24.19.0; Node 24.21.0, Node 22, macOS and Linux did not
crash. v0.1.3 fixes it. On v0.1.2 or earlier, use Node 22 on Windows.

**Codex is not supported as a plugin host in this release.** The skill names the CLI through
`${CLAUDE_PLUGIN_ROOT}`, which Claude Code substitutes and Codex did not (measured on Codex 0.155.1, for
the launch path of the earlier server). With Codex, install the package as in
[the section below](#any-agent-runtime-with-a-shell--the-cli) and give the agent the skill with the
command replaced by `npx --no-install treasury` (`--no-install` so `npx` never fetches an
unrelated package of that name).

### Upgrading an earlier install

An install made before v0.1.1 used a marketplace with the same name, `treasury`, from a different
source. Claude Code refuses to add the new one while the old one is configured, and removing the old
marketplace also uninstalls the plugin, so upgrade in three steps:

```bash
claude plugin marketplace remove treasury
claude plugin marketplace add TemporaLabs/treasury@v0.2.1
claude plugin install treasury@treasury
```

**Start a new Claude Code session after installing**, or after changing the marketplace ref or
upgrading, so the `earn` skill is loaded. A session that is already running can keep the skill text
it loaded before, even after the plugin is reinstalled (measured 2026-10-04).

**Pinned to a release branch rather than a tag,** `claude plugin update` can report the plugin as up
to date while the installed copy is behind, because the version does not change between commits on the
branch (measured 2026-10-04). To pick up new commits, run `claude plugin marketplace update treasury`,
then `claude plugin uninstall treasury@treasury` and `claude plugin install treasury@treasury`, then
start a new session.

On Base, Arbitrum One, Robinhood Chain, Ethereum and Monad the commands reach the Tempora API and need no RPC of your
own. For the vault on Solana, set an RPC before you rely on it:

```bash
export TREASURY_RPC_SOLANA=https://...        # a keyed Solana RPC, if you will use the vault on Solana
export TREASURY_RPC_BASE=https://...          # optional: read only by `connect wallet`'s local signature check (see Connecting a wallet)
```

Unset, Solana falls back to its public RPC, which rate-limits after a handful of calls. A `… over rate limit` error
from a Solana command means "set a keyed RPC", not "the vault is down". The CLI reads the shell's environment, so
export these before you start Claude Code. See [`configuration.md`](configuration.md).

The skill pre-approves its own command (`node …/dist/treasury.mjs …`, for both `earn` and `connect`) for the turn it is used in.
If Claude Code still asks, allow that command for the project; it is the same program every time.

**Updating:** `claude plugin update` will not refresh a plugin whose version has not changed. To pick
up a same-version rebuild, `claude plugin uninstall treasury@treasury` then install again.

## Any agent runtime with a shell — the CLI

The same bundle is published to npm as `@temporalabs/treasury`. Install it pinned to the exact
version — a published version is immutable, and `--save-exact` keeps a later `npm install` from moving
to another one:

```bash
npm install --save-exact @temporalabs/treasury@0.2.1
npx --no-install treasury earn --help     # every command and flag, as JSON
npx --no-install treasury earn vaults     # or: node <project>/node_modules/@temporalabs/treasury/dist/treasury.mjs earn vaults
```

`dist/treasury.mjs` is byte-identical to the file committed at the matching tag and to the bundle the
Claude Code plugin carries; [`runbooks/verify_the_bundle.md`](runbooks/verify_the_bundle.md) shows how
to check it from the tarball. A checkout of the repository at the tag, or the plugin cache after a
Claude Code install, holds the same file if you would rather not install from npm.

The CLI carries exactly the nine `earn` commands, six `connect` commands and five `invest` commands in [`tools.md`](tools.md),
each printing one JSON document; a refusal exits 1 with `{ "error": … }` on stderr. No command signs:
the `connect` commands hand steps to your own wallet for approval, and your runtime's own signer
takes the steps `earn prepare_deposit` and `earn prepare_withdraw` return, then hands each hash back with
`earn submit`. The `earn` skill ships with
the plugin, at [`plugin/skills/earn/SKILL.md`](../plugin/skills/earn/SKILL.md) in this repository. It is
plain Markdown and can be given to any agent as instructions; it tells the agent how to use these
commands and what to refuse.

Releases up to 0.1.1 shipped an MCP server (`dist/mcp-server.mjs`, the `treasury-mcp` bin) instead of
this CLI; see the [changelog](../CHANGELOG.md). A host that still runs that server must stay on
0.1.1 exactly (install the package with `--save-exact` at version `0.1.1`): a `^0.1.1` range resolves to a later
release, which has no `dist/mcp-server.mjs`. Upgrading the plugin likewise removes the eight `earn_*`
MCP tools; the `earn` skill reaches the same operations through the CLI.

## Connecting a wallet (`treasury connect`)

`treasury connect wallet` opens a one-time URL on `http://localhost:53682` (or the next free port up to 53686) in the browser on the same machine: one
Connect button, then Privy's window. Its first screen lists the browser wallets installed there
(MetaMask, Rabby, or any wallet that announces itself to the page), then email and Google, four
entries in all: with three or more wallets installed, Google moves under "More options", and with
four or more, email does too. Apple, X and Coinbase Wallet are under "More options"; that Coinbase
Wallet entry (the Coinbase SDK, for its mobile app or a smart wallet) is untested in this release
([#88](https://github.com/TemporaLabs/treasury/issues/88)), and a smart wallet is not supported (below). It is separate from the Coinbase Wallet
browser extension, which, like any installed wallet, is listed on the first screen. Signing in costs
nothing. After that, `treasury connect deposit` and `treasury connect withdraw` first return an
acknowledgement for the operator to answer, and on their yes open a confirm page for each deposit or withdrawal, or one page for a whole plan. See [`tools.md`](tools.md#the-connect-commands--treasury-connect-command).
**On the EVM chains, use an ordinary wallet; smart-contract wallets are not supported.** The Tempora API's sign-in
accepts only a signature made with the account's own key (an externally owned account, including one with an EIP-7702
delegation). It refuses a smart-contract wallet's signature (ERC-1271 or ERC-6492: a Safe or a Coinbase Smart Wallet,
for example) with `signed_by_other_wallet`. `connect wallet` can still accept such a wallet, because it checks the
signature itself, but whatever then needs the API sign-in fails: quotes, positions, and deposits and withdrawals,
including `invest`'s.

`treasury connect wallet --chain solana` connects a Solana wallet instead (Phantom, Solflare, Backpack, or a
Privy wallet from an email or social login), for the vault on Solana; the two connections are kept apart.

- It needs a browser on the machine running the agent. Over SSH, on Linux with no display, or with
  `TREASURY_CONNECT_NO_OPEN` set, the command prints the URL instead of opening it; it prints the URL
  on stderr either way.
- The page uses the first free port of 53682 to 53686, so another program on 53682 does not stop it. One
  sign-in or confirmation runs at a time: a second is refused while a page is open, whatever port it is on.
  A page that falls back to another port is a different site to the browser, so an email or social login
  may be asked for again there.
- Phone wallets are not offered in this release: the page lists wallets installed in the browser, and
  an email or social login gives a wallet with no extension at all.

## As a library

`@temporalabs/treasury` — the same package, `npm install @temporalabs/treasury@0.2.1` — also exports
the vault registry (`loadRegistry`, `listVaults`, `getVault`, `resolveVault`, `defaultVault`,
`depositableVaults`), the amount helpers (`parseAmount`, `formatAmount`), the disclosures, and a read-only EVM
client (`makePublicClient`, `rpcUrlFromEnv`). It builds no transaction and runs no pre-flight: on the EVM chains a
deposit or withdrawal is prepared by the Tempora API, and `@temporalabs/client` is the library for that, its
`checkSteps` holding every step to what you asked. The Solana vault's reads and builders are not exported, so reach
it through the CLI.

## Verifying what you installed

The committed bundle is rebuilt in CI and must match byte-for-byte, and on the public repository every
build carries a provenance attestation. [`runbooks/verify_the_bundle.md`](runbooks/verify_the_bundle.md)
shows how to check the bundle in your plugin cache against the commit it claims.
