/**
 * The smart account a portfolio's deposits go to, checked from the owner's side: the API names it, and nothing is sent to
 * it or authorized from it until this file has tied it to the connected wallet.
 *
 * The account is a Kernel v3.1 account. Its address is a CREATE2 address whose hash includes the owner, so an address
 * that can be derived from the connected wallet was made for that wallet and no other. Each owner's accounts are
 * numbered; the number is not a secret and not trusted, it is searched for (`INVEST.accountsSearched`), and any number
 * that gives the address proves the owner. Once the account is on chain, it also says who owns it now.
 *
 * What this does not say: which portfolio the account belongs to. That is the API's word.
 */
import { concat, createPublicClient, encodeFunctionData, getAddress, hexToBytes, http, keccak256, parseAbi, zeroAddress, type Address, type Hex } from "viem";
import { bsc } from "viem/chains";
import { INVEST } from "../config/invest.js";
import { BNB_INFO } from "./chain.js";

/** Kernel v3.1's factory, and the hash of the proxy it deploys (its published constants; the same on every chain). */
const FACTORY: Address = "0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419";
const PROXY_INIT_CODE_HASH: Hex = "0x85d96aa1c9a65886d094915d76ccae85f14027a02c1647dde659f869460f03e6";
/** The validator that holds each account's owner. */
const OWNER_VALIDATOR: Address = "0x5C97aA67Ba578E3c54ec5942A7563Ea9130E4f5F";
/** The account's root validator: the kind (`0x01`, a validator), then its address. */
const ROOT_VALIDATOR = concat(["0x01", OWNER_VALIDATOR]);

const ACCOUNT_ABI = parseAbi([
  "function initialize(bytes21 rootValidator, address hook, bytes validatorData, bytes hookData, bytes[] initConfig)",
  "function rootValidator() view returns (bytes21)",
]);
const VALIDATOR_ABI = parseAbi(["function ecdsaValidatorStorage(address account) view returns (address owner)"]);

/** How many numbers are tried before the search lets the rest of the process run (the page's own server among it). */
const YIELD_EVERY = 2_000;

/** From this number on, the owner is told that a check is running: the rest of the search takes seconds. */
const SAY_AT = 10_000;
/** Tells the owner, on stderr: stdout carries only the command's one answer. */
const saySearching = (account: Address): void => void process.stderr.write(`Checking that smart account ${account} is yours. This can take a few seconds.\n`);

/** The number of the owner's account at this address, or undefined when none of the first `INVEST.accountsSearched` is. */
export async function accountNumber(owner: Address, account: Address, say: (account: Address) => void = saySearching): Promise<number | undefined> {
  const setup = hexToBytes(encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "initialize", args: [ROOT_VALIDATOR, zeroAddress, owner, "0x", []] }));
  // The salt's input: the setup call, then the number as 32 bytes. CREATE2's: 0xff, the factory, the salt, the code hash.
  const salted = new Uint8Array(setup.length + 32);
  salted.set(setup);
  const number = new DataView(salted.buffer);
  const create2 = new Uint8Array(85);
  create2[0] = 0xff;
  create2.set(hexToBytes(FACTORY), 1);
  create2.set(hexToBytes(PROXY_INIT_CODE_HASH), 53);
  const wanted = hexToBytes(account);
  for (let i = 0; i < INVEST.accountsSearched; i++) {
    if (i === SAY_AT) say(account);
    if (i > 0 && i % YIELD_EVERY === 0) await new Promise((r) => setImmediate(r));
    number.setUint32(salted.length - 4, i);
    create2.set(keccak256(salted, "bytes"), 21);
    const hash = keccak256(create2, "bytes");
    if (wanted.every((b, k) => b === hash[12 + k])) return i;
  }
  return undefined;
}

/** What BNB Chain says of an account: whether it is deployed, and if so what guards it and who that guard's owner is. */
export type OnChain = { deployed: false } | { deployed: true; rootValidator: Hex; owner: Address };

/** Reads the account from BNB Chain's public RPC, the only host this calls (`ccipRead` is off). Throws when a read fails. */
export async function readAccount(account: Address): Promise<OnChain> {
  const client = createPublicClient({ chain: bsc, ccipRead: false, transport: http(BNB_INFO.publicRpc, { retryCount: 1, timeout: 15_000 }) });
  const code = await client.getCode({ address: account });
  if (code === undefined || code === "0x") return { deployed: false };
  const [rootValidator, owner] = await Promise.all([
    client.readContract({ address: account, abi: ACCOUNT_ABI, functionName: "rootValidator" }),
    client.readContract({ address: OWNER_VALIDATOR, abi: VALIDATOR_ABI, functionName: "ecdsaValidatorStorage", args: [account] }),
  ]);
  return { deployed: true, rootValidator, owner };
}

/** What a refusal can truthfully say has happened. A withdrawal is checked before anything of it is signed. */
const NOTHING_DONE = "Nothing was sent or authorized";
/** A deposit's check comes after the enrolment, which the owner may just have signed: `afterEnrolment` adds that. */
const NO_TRANSFER = "This command sent no USDT";

/**
 * Any stop of a deposit after its enrolment was signed says that it was, and, while the wallet was never asked for the
 * transfer, that no USDT was sent. Once it was asked, only the stop itself can say what became of the transfer.
 */
export function afterEnrolment(e: unknown, transferAsked: boolean): Error {
  const why = (e instanceof Error ? e.message : String(e)).replace(/\.?$/, ".");
  const sent = transferAsked || why.includes(NO_TRANSFER) ? "" : ` ${NO_TRANSFER}.`;
  return new Error(`${why}${sent} You did sign the enrolment just now. It is meant to open your account with the portfolio provider; Treasury cannot read the code you signed.`);
}

async function onChain(account: Address, read: typeof readAccount, done: string): Promise<OnChain> {
  try {
    return await read(account);
  } catch {
    throw new Error(`refused: the owner of smart account ${account} could not be read from ${BNB_INFO.name}. ${done}. Try again later`);
  }
}

function assertOwnedNow(owner: Address, account: Address, c: OnChain, done: string): void {
  if (!c.deployed) return;
  if (c.rootValidator.toLowerCase() !== ROOT_VALIDATOR.toLowerCase() || getAddress(c.owner) !== getAddress(owner)) {
    throw new Error(`refused: ${BNB_INFO.name} does not show the connected wallet ${owner} as the owner of smart account ${account}. ${done}`);
  }
}


/**
 * Before a deposit's transfer: the account must be one made for this owner and, if it is on chain, still theirs. Both are
 * needed: the owner read alone would be the word of whatever contract sits at the address.
 */
export async function assertMayReceive(owner: Address, account: Address, o: { requestId: string; read?: typeof readAccount | undefined }): Promise<void> {
  const done = `${NO_TRANSFER} (request ${o.requestId})`;
  if ((await accountNumber(owner, account)) === undefined) {
    throw new Error(
      `refused: Treasury could not verify that smart account ${account} was made for your wallet ${owner}, so it will not send a deposit there. ${done}. Nothing is wrong with your wallet. ` +
        "If this account already holds your money, you may be able to withdraw it with `treasury invest withdraw`",
    );
  }
  assertOwnedNow(owner, account, await onChain(account, o.read ?? readAccount, done), done);
}

/**
 * Before a withdrawal: an account on chain must be this owner's now. That is enough there, because the authorization can
 * pay only the owner; an owner whose account has a number past the search can still withdraw. One not on chain yet has no
 * owner to read, so it must be one made for this owner.
 */
export async function assertMayWithdraw(owner: Address, account: Address, read: typeof readAccount = readAccount): Promise<void> {
  const c = await onChain(account, read, NOTHING_DONE);
  if (c.deployed) assertOwnedNow(owner, account, c, NOTHING_DONE);
  else if ((await accountNumber(owner, account)) === undefined) {
    throw new Error(`refused: smart account ${account} is not on ${BNB_INFO.name} yet, and Treasury could not verify that it was made for your wallet ${owner}. ${NOTHING_DONE}, and nothing is wrong with your wallet`);
  }
}
