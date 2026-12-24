# Contributing to Treasury

Thanks for considering a contribution. Treasury is open source under the Apache License, Version 2.0
(see [`LICENSE`](LICENSE) and [`docs/licensing.md`](docs/licensing.md)). You can use, modify and
redistribute it freely, and improvements are welcome.

Tempora Labs reviews every change and decides what merges.

## Licensing of contributions

**Every commit certifies the Developer Certificate of Origin, v1.1** ([`DCO.md`](DCO.md), copied
verbatim from [developercertificate.org](https://developercertificate.org/)). Certifying it means
you wrote the contribution or otherwise have the right to submit it under Apache-2.0, and that you
understand the contribution and this certification are public and recorded indefinitely. It is not
a copyright transfer and it does not need counsel: you keep your copyright and license the
contribution to everyone under Apache-2.0, exactly as `LICENSE` already provides for.

Certify it by adding a `Signed-off-by` trailer, with your real name, to every commit:

```
Signed-off-by: Jane Smith <jane@example.com>
```

`git commit -s` adds this automatically from your `user.name` and `user.email` git config, so set
those before your first commit — in this repository, or globally with `--global`:

```
git config user.name  "Your Name"
git config user.email "you@example.com"
```

Because `-s` reads the same two values git records as the commit's author, the trailer and the
author match by construction. A CI check reads every commit on a pull request and fails if one is
missing the trailer, or if the trailer's name and email do not match that commit's author — the
comparison is case-insensitive, and merge commits are skipped, so merging never trips it.

**Already committed without it?** That is the usual way people meet this check, and the fix is
quick. `git commit --amend --signoff --no-edit` repairs the last commit;
`git rebase --signoff <base>` repairs a branch of them, followed by
`git push --force-with-lease`. The check reads every commit on the pull request, not the final
diff, so a branch is only green once all of them carry the trailer.

Your name and email enter public git history permanently, where they are cloned and mirrored beyond
anyone's reach — clause (d) of [`DCO.md`](DCO.md) is what has you acknowledge that. Only the real
*name* is required, so if you would rather not publish a personal address, GitHub's
`users.noreply.github.com` address for your account is a fine choice.

- **Third-party code is disclosed.** A contribution that includes code you did not write names its
  source and licence. Code under a licence incompatible with Apache-2.0 cannot merge.
- **Names are separate.** Section 6 of the licence grants no right to Tempora Labs' names and marks ("Tempora", "Tempora Labs" and "Agent Treasury", as NOTICE lists them)
  beyond describing where the work came from.

## Before you start

Open an issue first for anything larger than a small fix. It is the cheapest way to learn whether a
change fits before you spend time on it.

Two rules decide most reviews. A change that breaks either is a design change, not a pull request.

1. **Nothing in this repository holds, reads, derives or is handed a private key. Nothing signs. A
   call reaches the chain only from the operator's own wallet, after the operator approves it there.** Treasury
   prepares unsigned steps. The wallet connection (`treasury connect`) may hand a step to the operator's connected
   wallet for approval. On the EVM chains every step comes from the Tempora API and is held first by
   `@temporalabs/client`'s own checks to what the operator asked for: only the vault the API lists, or its asset for
   the approval of exactly the deposit's amount, and only the connected account as receiver and owner. On Solana the
   connection builds the transaction itself and refuses any destination but the registry's Solana vault, and any
   receiver other than the connected account. A private-key variable, a local signer, a tool that signs, or a relay
   that accepts an arbitrary destination will not merge. `treasury invest` hands the connected wallet the steps the
   Tempora API prepares for a Smart Growth portfolio, each checked first against what the operator asked for.
2. **On the EVM chains the client knows only the Tempora API; on Solana, only the chain.** `treasury earn`,
   `treasury connect` and `treasury invest` reach the Tempora API on the EVM chains, and nothing else, only through
   `@temporalabs/client`. Treasury passes a vault's contract address or ticker to the API as given, and keeps only each
   chain's default vault address: the address picks the vault the API lists, a deposit reaches that vault, and each step is checked against the API's own record of that vault,
   which catches a wrong step but cannot catch a wrong record. On Solana the client has the registry's vault row and
   an RPC endpoint. Code may not depend on any fund's internal source, deploy records, operators or private services.
   The Solana row in `registry/vaults.json` is a set of measurements that `scripts/registry-check.ts` reconciles
   against the chain.

Both rules are enforced by tests, not by review alone.

## Adding or changing a vault

A vault on an EVM chain is listed by the Tempora API, not by this repository: `earn vaults` shows what the API lists,
and a new EVM vault is added there. What this repository keeps for the EVM chains is each chain's default vault address
(`defaultVaultAddressByChain` in `src/config/earn.ts`), the registry address of that chain's default ticker. Changing a
default is a product decision: it needs Tempora Labs' agreement, and the API must list a vault at that address, or
every call that relies on the default is refused.

The Solana vault is a row in `registry/vaults.json`, and a row is a product decision too, not only a passing build.
Treasury's official registry lists Tempora Labs vaults; proposing a new destination needs Tempora Labs' agreement, so
say so in the pull request. A row is a set of measurements: `scripts/registry-check.ts` reconciles it against the chain
it is on, and the pull request should say which block it was measured at. The EVM rows still in the registry are
read only to hold each chain's default: on the EVM chains the Tempora API
lists the vaults, prepares every step and reads the chain. `scripts/registry-check.ts` still reconciles those rows.

A new EVM chain needs:

- its entry in `chains` and `CHAIN_INFO` (`src/client.ts`), its literal in the registry schema, and
  its explorer in `src/links.ts`. The compiler holds these together: a chain in one and not the
  others does not build;
- its default vault address in `src/config/earn.ts` (`defaultVaultAddressByChain`), which the compiler also requires;
- its RPC variables in [`docs/configuration.md`](docs/configuration.md) and in the allowlist and the exact-set
  assertion of `tests/boundary.unit.test.ts`, for `scripts/registry-check.ts` and the redactor. That is the one edit
  to the boundary test a new chain needs; the rule that it is not weakened to pass still holds;
- the tests that pin the supported chains (`tests/registry.test.ts`, `tests/client.unit.test.ts`),
  restated for the new set;
- the places that name the chains in prose: the `earn` skill, [`docs/tools.md`](docs/tools.md) and the
  README. CI checks the skill's tool table, not its prose.

## Development

Requires Node.js 22.12 or later. The Solana fork tests also need [Surfpool](https://surfpool.run) on `PATH`.

```bash
npm ci
npm run build                     # compiles, bundles dist/treasury.mjs, regenerates the notices and plugin/
npm run typecheck
npm test                          # unit tests
TREASURY_RPC_SOLANA=https://... npm test          # adds live read-only checks against Solana
TREASURY_RPC_SOLANA=https://... npm run test:fork # a Surfpool fork round trip on Solana, signed by a key made for the run
```

The live and fork tiers cover the vault on Solana, the one this client reads from its own chain, and run when
`TREASURY_RPC_SOLANA` is set; without it they are skipped and shown as skipped. On the EVM chains the Tempora API
reads and prepares everything, so there is no EVM tier here: the unit tier holds the commands to a stand-in API, and
`checkSteps` (in `@temporalabs/client`) is tested where it is written.

- **Use `npm ci`, not `npm install`.** It fails on a stale lockfile, which is what CI does.
- **Open a pull request as a draft while you work.** A draft runs only the quick checks (workflow syntax,
  documentation links, version pins, sign-offs); the full suite runs once you mark it ready for review, and on
  every push after that. On a pull request that is ready for review, the `ready-gate` check passes only when the full
  suite and the quick checks in the same workflow ran and passed; the sign-off check is separate.
- **Rebuild the bundle when source changes.** `dist/treasury.mjs` is committed,
  because a plugin install runs no build. After any change under `src/`, or to `registry/vaults.json`,
  `LICENSE` or `NOTICE`, run `npm run build` and commit the result; the same build refreshes the
  plugin's copies in `plugin/`, and `npm run plugin:check` confirms them. CI fails on a stale bundle
  or copy. The build uses `bash` for that last step, so on Windows run it from Git Bash or WSL.
- **Rebuild the connect page when its source changes.** `dist/connect-page.js` and
  `THIRD_PARTY_NOTICES.connect-page.md` are committed and built from `connect-page/` with its own
  dependencies: run `npm ci && npm run build` there, then `npm run build` at the root to copy the page
  into `plugin/`. CI rebuilds the page and fails on a difference.
- **Say which test tier ran.** Unit tests say nothing about the chain. State in the pull request
  whether you ran unit, live read-only or fork tests.
- **Tests never need a real key.** A test that moves funds runs on a local fork, signed by a key made for that run.
- **Measured, not assumed.** A registry row, a decimal count, a revert selector, an RPC window — each
  carries the block or date it was measured at. A claim in a comment is not a test; if it matters, pin it.
- **Amounts are strings in the asset's own decimals.** Never a float; never round a share balance.
  `sharesExact` from `earn_balance` is handed back verbatim.
- **Errors say what to do.** A refusal names the reason and the next step; a failure never masquerades
  as an empty result.

## Pull requests

- **Target the current release branch** — `release/vX.Y.Z`, not `main` and not a tag. Ask in an
  issue if you are unsure which one is current; a pull request opened against the wrong base
  will be retargeted.
- **Keep a pull request to one change.** A documentation fix found along the way gets its own pull
  request, so it can merge without waiting on the feature's review.
- **Show that a new test can fail.** Break the behaviour it guards, confirm the test goes red, then
  restore it. A test that passes both ways proves nothing.
- **The skill lives in `plugin/`, beside the CLI it runs.** The Claude Code plugin is the
  [`plugin/`](plugin/) folder: its manifests, the `earn` skill
  ([`plugin/skills/earn/SKILL.md`](plugin/skills/earn/SKILL.md)) and its trigger cases. A change that
  adds, removes or renames a command updates the skill in the same pull request; CI checks the skill's
  command table against the CLI's real `earn --help`. The CLI bundle, registry and licence files
  in `plugin/` are copies that `npm run build` writes; never edit them by hand. A change to the
  skill's `description:` decides whether the skill is reached at all, so treat it as a behavioural
  change and measure it by running the plugin, not by reading it.

- **Expect questions.** Reviewers run the change rather than only reading it, and a review usually
  takes more than one round. Approval does not mean merge; a Tempora Labs maintainer merges.
- **Do not bump versions.** Maintainers cut releases ([`docs/release-process.md`](docs/release-process.md)).

## Security

Do not open a public issue for a vulnerability, especially one that could misdirect a deposit or a
withdrawal. Report it privately, through GitHub's private vulnerability reporting for this
repository, as [`SECURITY.md`](SECURITY.md) describes.

## Using Treasury without contributing

You do not need to contribute to use Treasury. The Apache License already lets you use, modify and
redistribute it, including inside commercial products and hosted services. If you distribute a
modified version, keep the `LICENSE` and `NOTICE` files and do not present it as the official Agent
Treasury (Apache-2.0, section 6).
