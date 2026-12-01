/**
 * Registry reconciliation: does every row agree with the CHAIN?
 *
 *   TREASURY_RPC_BASE=https://... TREASURY_RPC_ARBITRUM=https://... TREASURY_RPC_ROBINHOOD=https://... TREASURY_RPC_ETHEREUM=https://... TREASURY_RPC_MONAD=https://... TREASURY_RPC_SOLANA=https://... npx tsx scripts/registry-check.ts
 *
 * Each row is checked on ITS chain, through that chain's endpoint (`rpcUrlFromEnv`: the chain's
 * variable, else its public endpoint). A row whose chain's endpoint did not answer, or answered for
 * a different chain, is NOT CHECKED — it is never compared against another chain's state.
 *
 * The chain is the only source a row is checked against. A row is a claim about a contract at an
 * address; `symbol()`, `name()`, `decimals()` and `asset()` are what the contract says about itself, and the asset
 * token's own `decimals()` is what every amount is scaled by. A
 * disagreement means the row is wrong — never the chain. There is no upstream repository, deploy
 * record or operator this script consults: the client knows an address and an RPC, nothing else.
 *
 * 🔴 THREE OUTCOMES, NOT TWO: agrees, disagrees, or COULD NOT BE CHECKED. A call can fail because
 * the contract reverted — which is a fact about the row — or because the endpoint refused, timed
 * out or rate-limited, which is a fact about the endpoint and says nothing about the row. A bare
 * `catch` cannot tell them apart and this script used to report both as "reverted", then conclude
 * "the chain is right; fix the row". Measured on the public fallback: three identical runs against
 * an unchanged registry produced 1, 6 and 6 "disagreements", while a keyed endpoint produced 0
 * every time. Every one of those was rate-limiting reported as bad data.
 *
 * Exits non-zero on either a disagreement or an incomplete check — silence is not a pass — but it
 * says which, because only one of them is something a contributor can fix.
 *
 * 🔴 EVERY ERROR PATH GOES THROUGH `describeError`. A keyed RPC URL is a secret, and viem puts the
 * full request URL in its error message: an unhandled throw here printed the key THREE times and
 * the host FIVE, straight to the terminal, into CI logs, and into whatever a contributor pastes
 * into an issue. This script is one CONTRIBUTING tells people to run with their own endpoint.
 *
 * `depositOpen` is NOT reconciled here — it is a measurement with a block on it, so a stale value is
 * a note, not a defect. On the EVM chains the Tempora API reports each vault's status on every call.
 */
import { createPublicClient, http, type PublicClient } from "viem";
import { erc4626Abi } from "../src/abi/erc4626.js";
import { CHAIN_INFO, chains, rpcSourceForEnv, rpcUrlFromEnv, type SupportedChainId } from "../src/client.js";
import { loadRegistry } from "../src/registry.js";
import { solanaRpcUrlFromEnv } from "../src/client.js";
import { makeSolanaRpc } from "../src/solana/rpc.js";
import { checkSolanaRow } from "./solana-row.js";
import { describeError } from "../src/redact.js";

const reg = loadRegistry();
let failures = 0;
let unresolved = 0;
const ok = (m: string) => console.log(`✓ ${m}`);
const fail = (m: string) => {
  failures++;
  console.log(`✗ ${m}`);
};
const cannotCheck = (m: string, why: string) => {
  unresolved++;
  console.log(`? ${m} — NOT CHECKED: ${why}`);
};

/**
 * Did the CONTRACT reject this call, or did the ENDPOINT? viem raises a distinct error for a
 * revert; anything else — HTTP, timeout, rate limit, a malformed response — is transport. Walk the
 * cause chain rather than matching one class, because viem wraps.
 */
const isRevert = (e: unknown): boolean => {
  for (let c: any = e, depth = 0; c && depth < 8; c = c.cause, depth++) {
    const n = String(c.name ?? "");
    if (n.includes("ContractFunctionRevertedError") || n === "ContractFunctionZeroDataError") return true;
    if (n === "ContractFunctionExecutionError" && typeof c.cause === "undefined") return true;
  }
  return false;
};
/** Redacted, always: the endpoint is a secret and viem puts it in the message. */
const why = (e: unknown): string => describeError(e, 120);

/**
 * One client per chain that has a row, each proven to be ON that chain before any row is read
 * through it. An endpoint that answers for a different chain would report "no contract at this
 * address" for every row — a disagreement that is really a misconfigured variable.
 */
type ChainState = { client: PublicClient; block: bigint } | { unreachable: string };
const chainState = new Map<SupportedChainId, ChainState>();
for (const chainId of [...new Set(reg.vaults.map((v) => v.chainId))]) {
  const info = CHAIN_INFO[chainId];
  const client = createPublicClient({ chain: chains[chainId], transport: http(rpcUrlFromEnv(chainId), { timeout: 30_000 }) }) as PublicClient;
  try {
    const [block, answersFor] = await Promise.all([client.getBlockNumber(), client.getChainId()]);
    if (answersFor !== chainId) {
      chainState.set(chainId, { unreachable: `the endpoint in ${rpcSourceForEnv(chainId).source} answers for chain ${answersFor}, not ${info.name} (${chainId})` });
    } else {
      chainState.set(chainId, { client, block });
    }
  } catch (e) {
    chainState.set(chainId, { unreachable: `the ${info.name} endpoint did not answer: ${describeError(e, 160)}` });
  }
}
const reached = [...chainState.entries()].filter(([, st]) => "client" in st) as [SupportedChainId, { client: PublicClient; block: bigint }][];
if (reached.length === 0) {
  // No endpoint could be used, so NOTHING was checked. Never a claim about the registry.
  console.error(`no endpoint could be used — NOTHING was checked, and this says nothing about the registry.`);
  for (const [, st] of chainState) if ("unreachable" in st) console.error(`  ${st.unreachable}`);
  console.error(`\nRetry, or point ${[...chainState.keys()].map((id) => CHAIN_INFO[id].rpcEnv[0]).join(" / ")} at a reachable endpoint for its own chain.`);
  process.exit(1);
}
console.log(
  `registry reconciledAtIso=${reg.reconciledAtIso}; chain check at ${reached.map(([id, st]) => `${CHAIN_INFO[id].name} block ${st.block}`).join(", ")}; ${reg.vaults.length} rows`,
);

for (const v of reg.vaults) {
  const st = chainState.get(v.chainId)!;
  if ("unreachable" in st) {
    cannotCheck(`${v.symbol}: every check`, st.unreachable);
    continue;
  }
  const client = st.client;
  // `getCode` is a read like any other: it can fail in TRANSPORT, and an unhandled throw here
  // printed the endpoint's full URL (see the file header — every error path goes through `why`).
  let code: string | undefined;
  try {
    code = await client.getCode({ address: v.address });
  } catch (e) {
    cannotCheck(`${v.symbol}: every check`, why(e));
    continue;
  }
  if (!code || code === "0x") {
    fail(`${v.symbol}: no contract at ${v.address}`);
    continue;
  }
  // `deployedAtBlock` is what `earn_balance` scans from, so a row that is one block late silently
  // drops a first deposit. The chain settles it in two reads: code AT that block, none the block before.
  if (v.deployedAtBlock !== undefined) {
    const at = BigInt(v.deployedAtBlock);
    try {
      const [there, before] = await Promise.all([
        client.getCode({ address: v.address, blockNumber: at }),
        at > 0n ? client.getCode({ address: v.address, blockNumber: at - 1n }) : Promise.resolve(undefined),
      ]);
      if (!there || there === "0x") fail(`${v.symbol}: deployedAtBlock ${at} has no code at ${v.address}`);
      else if (before && before !== "0x") fail(`${v.symbol}: deployedAtBlock ${at} is LATE — code already exists at ${at - 1n}`);
      else ok(`${v.symbol}: deployedAtBlock ${at} is the first block with code`);
    } catch (e) {
      cannotCheck(`${v.symbol}: deployedAtBlock ${at}`, why(e));
    }
  }
  try {
    const dec = await client.readContract({ address: v.address, abi: erc4626Abi, functionName: "decimals" });
    if (dec !== v.shareDecimals) fail(`${v.symbol}: shareDecimals ${v.shareDecimals} != decimals() ${dec}`);
    else ok(`${v.symbol}: decimals() = ${dec}`);
  } catch (e) {
    if (isRevert(e)) fail(`${v.symbol}: decimals() reverted`);
    else cannotCheck(`${v.symbol}: decimals()`, why(e));
  }
  try {
    const sym = await client.readContract({ address: v.address, abi: erc4626Abi, functionName: "symbol" });
    if (sym !== v.symbol) fail(`${v.address}: registry symbol "${v.symbol}" != symbol() "${sym}"`);
    else ok(`${v.symbol}: symbol() = ${sym}`);
  } catch (e) {
    if (isRevert(e)) fail(`${v.symbol}: symbol() reverted`);
    else cannotCheck(`${v.symbol}: symbol()`, why(e));
  }
  // `name()` is the other half of the vault's public identity, and the half an operator reads back
  // on a block explorer to confirm they are looking at the right contract. Unreconciled, the
  // registry could present any name it liked against a real address.
  try {
    const nm = await client.readContract({ address: v.address, abi: erc4626Abi, functionName: "name" });
    if (nm !== v.name) fail(`${v.address}: registry name "${v.name}" != name() "${nm}"`);
    else ok(`${v.symbol}: name() = ${nm}`);
  } catch (e) {
    if (isRevert(e)) fail(`${v.symbol}: name() reverted`);
    else cannotCheck(`${v.symbol}: name()`, why(e));
  }
  // Every amount is parsed and printed through `asset.decimals`: a wrong one is wrong by a power of ten.
  try {
    const dec = await client.readContract({ address: v.asset.address, abi: erc4626Abi, functionName: "decimals" });
    if (dec !== v.asset.decimals) fail(`${v.symbol}: asset.decimals ${v.asset.decimals} != the asset token's decimals() ${dec}`);
    else ok(`${v.symbol}: the asset token's decimals() = ${dec}`);
  } catch (e) {
    if (isRevert(e)) fail(`${v.symbol}: the asset token's decimals() reverted at ${v.asset.address}`);
    else cannotCheck(`${v.symbol}: the asset token's decimals()`, why(e));
  }
  if (v.chassis === "enzyme") {
    ok(`${v.symbol}: enzyme — asset() expected to revert, skipped`);
    continue;
  }
  try {
    const asset = await client.readContract({ address: v.address, abi: erc4626Abi, functionName: "asset" });
    if (asset.toLowerCase() !== v.asset.address.toLowerCase()) fail(`${v.symbol}: asset() ${asset} != registry ${v.asset.address}`);
    else ok(`${v.symbol}: asset() matches`);
  } catch (e) {
    if (isRevert(e)) fail(`${v.symbol}: asset() reverted on a chassis marked ERC-4626`);
    else cannotCheck(`${v.symbol}: asset()`, why(e));
  }
}

// Solana rows: the vault's own state, read with this client's decoder, names the row's token mint, share
// mint, decimals and name; and the vault-state account exists at all, on the endpoint `TREASURY_RPC_SOLANA`
// names (else Solana's public one), proven to be mainnet first. The ticker is the registry's label, which the
// chain does not carry.
for (const v of reg.solanaVaults) {
  for (const r of await checkSolanaRow(makeSolanaRpc(solanaRpcUrlFromEnv()), v)) {
    if (r.verdict === "ok") ok(r.message);
    else if (r.verdict === "fail") fail(r.message);
    else cannotCheck(r.message, r.why);
  }
}

// The per-row lines above are ✓ / ✗ / ?, and a reader who stops there can carry away the wrong
// verdict: an all-✓ run with three ? lines LOOKS complete. Say it in words at the point the rows
// end, not only in the summary further down, which is what a skimmer skips.
console.log(
  failures || unresolved
    ? `\n>>> NOT A PASS: ${failures} disagreement(s), ${unresolved} check(s) not made.`
    : `\n>>> PASS: every check was made and every one agreed.`,
);

if (failures) {
  console.error(`\n${failures} disagreement(s) — the chain is right; fix the row`);
  if (unresolved) console.error(`${unresolved} further check(s) could not be made at all; see below`);
}
if (unresolved) {
  console.error(
    `\n${unresolved} check(s) COULD NOT BE MADE — the endpoint failed, which says nothing about the registry.` +
      `\nThis is not a disagreement. Retry, or point the chain's variable at an endpoint with headroom:` +
      `\n  TREASURY_RPC_BASE=https://... TREASURY_RPC_ARBITRUM=https://... TREASURY_RPC_ROBINHOOD=https://... TREASURY_RPC_ETHEREUM=https://... TREASURY_RPC_MONAD=https://... TREASURY_RPC_SOLANA=https://... npx tsx scripts/registry-check.ts`,
  );
}
if (failures || unresolved) process.exit(1);
console.log("\nregistry agrees with the chain");
