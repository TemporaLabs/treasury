/**
 * The request a view hands the wallet for an EVM send: the transaction as built, on its chain, with the gas set to
 * the wallet's own estimate times 1.5, rounded down. A Morpho Vault V2 call can run out of gas on an unbuffered estimate.
 */
export const withChainAndGas = <T extends object>(tx: T, chainId: number, estimate: bigint) => ({
  ...tx,
  chainId: `0x${chainId.toString(16)}`,
  gas: `0x${((estimate * 3n) / 2n).toString(16)}`,
});
