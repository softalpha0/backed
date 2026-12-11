import { deserializeAddress, type IFetcher } from "@meshsdk/core";

import type { Amounts, BalanceChange } from "./attribution.js";

// Chain history read from a Blockfrost-compatible indexer: the qualifying
// token's balance changes (for attribution) and a vault's past claims (to
// rebuild its claimed trie). Parsing is kept apart from fetching so it can be
// tested without an indexer.

const PAGE_SIZE = 100;

type AssetTx = { tx_hash: string; block_time: number };
type Amount = { unit: string; quantity: string };
type TxUtxos = {
  inputs: { address: string; amount: Amount[]; collateral?: boolean; reference?: boolean }[];
  outputs: { address: string; amount: Amount[]; collateral?: boolean }[];
};

/** Every transaction that moved `unit`, oldest first. */
async function assetTransactions(fetcher: IFetcher, unit: string): Promise<AssetTx[]> {
  const all: AssetTx[] = [];
  for (let page = 1; ; page++) {
    const batch = (await fetcher.get(
      `assets/${unit}/transactions?order=asc&count=${PAGE_SIZE}&page=${page}`,
    )) as AssetTx[];
    all.push(...batch);
    if (batch.length < PAGE_SIZE) return all;
  }
}

/** The payment key hash of an address, or null for script and Byron addresses. */
export function paymentKeyOf(address: string): string | null {
  try {
    return deserializeAddress(address).pubKeyHash || null;
  } catch {
    return null;
  }
}

/**
 * The balance changes of `unit` per payment key in one transaction. Collateral
 * and reference inputs, and collateral returns, did not move the token.
 */
export function balanceChangesIn(utxos: TxUtxos, unit: string, time: number): BalanceChange[] {
  const deltas = new Map<string, bigint>();
  const add = (address: string, amounts: Amount[], sign: bigint) => {
    const key = paymentKeyOf(address);
    if (key === null) return;
    const quantity = amounts
      .filter((a) => a.unit === unit)
      .reduce((sum, a) => sum + BigInt(a.quantity), 0n);
    if (quantity !== 0n) deltas.set(key, (deltas.get(key) ?? 0n) + sign * quantity);
  };
  for (const input of utxos.inputs) {
    if (!input.collateral && !input.reference) add(input.address, input.amount, -1n);
  }
  for (const out of utxos.outputs) {
    if (!out.collateral) add(out.address, out.amount, 1n);
  }
  return [...deltas]
    .filter(([, delta]) => delta !== 0n)
    .map(([key, delta]) => ({ time, key, delta }));
}

/** All balance changes of `unit` up to `until` (POSIX ms). */
export async function fetchBalanceChanges(
  fetcher: IFetcher,
  unit: string,
  until: number,
): Promise<BalanceChange[]> {
  const changes: BalanceChange[] = [];
  for (const tx of await assetTransactions(fetcher, unit)) {
    const time = tx.block_time * 1000;
    if (time > until) break;
    const utxos = (await fetcher.get(`txs/${tx.tx_hash}/utxos`)) as TxUtxos;
    changes.push(...balanceChangesIn(utxos, unit, time));
  }
  return changes;
}

type PlutusJson = { constructor?: number; fields?: PlutusJson[]; int?: number | string; bytes?: string };

/**
 * The key and entitlement of a `Claim` spend redeemer (constructor 4 of
 * `VaultSpendRedeemer`), or null for any other redeemer.
 */
export function claimOf(redeemer: PlutusJson): { key: string; entitlement: bigint } | null {
  if (typeof redeemer.constructor !== "number" || redeemer.constructor !== 4) return null;
  const [key, entitlement] = redeemer.fields ?? [];
  if (key?.bytes === undefined || entitlement?.int === undefined) return null;
  return { key: key.bytes, entitlement: BigInt(entitlement.int) };
}

/** The redeemers `scriptHash` was spent with, in transactions that moved `unit`. */
async function spendRedeemers(
  fetcher: IFetcher,
  unit: string,
  scriptHash: string,
): Promise<PlutusJson[]> {
  const all: PlutusJson[] = [];
  for (const tx of await assetTransactions(fetcher, unit)) {
    const redeemers = (await fetcher.get(`txs/${tx.tx_hash}/redeemers`)) as {
      purpose: string;
      script_hash: string;
      redeemer_data_hash: string;
    }[];
    for (const r of redeemers) {
      if (r.purpose !== "spend" || r.script_hash !== scriptHash) continue;
      const { json_value } = (await fetcher.get(`scripts/datum/${r.redeemer_data_hash}`)) as {
        json_value: PlutusJson;
      };
      all.push(json_value);
    }
  }
  return all;
}

/**
 * What each key has claimed from the vault whose state token is `vaultUnit`:
 * a claim records the key's entitlement, so the last claim per key wins.
 */
export async function fetchClaimed(
  fetcher: IFetcher,
  vaultUnit: string,
  scriptHash: string,
): Promise<Amounts> {
  const claimed: Amounts = new Map();
  for (const redeemer of await spendRedeemers(fetcher, vaultUnit, scriptHash)) {
    const claim = claimOf(redeemer);
    if (claim !== null) claimed.set(claim.key, claim.entitlement);
  }
  return claimed;
}

/**
 * The key and amount of an allowlisted `Contribute` (constructor 0 of
 * `SaleSpendRedeemer`, with `Some` allowance), or null for any other redeemer.
 */
export function contributionOf(redeemer: PlutusJson): { key: string; amount: bigint } | null {
  if (typeof redeemer.constructor !== "number" || redeemer.constructor !== 0) return null;
  const [amount, allowance] = redeemer.fields ?? [];
  const key = allowance?.fields?.[0]?.fields?.[0]?.bytes;
  if (amount?.int === undefined || key === undefined) return null;
  return { key, amount: BigInt(amount.int) };
}

/** What each key has paid into the allowlisted sale whose state token is `saleUnit`. */
export async function fetchPaid(
  fetcher: IFetcher,
  saleUnit: string,
  scriptHash: string,
): Promise<Amounts> {
  const paid: Amounts = new Map();
  for (const redeemer of await spendRedeemers(fetcher, saleUnit, scriptHash)) {
    const c = contributionOf(redeemer);
    if (c !== null) paid.set(c.key, (paid.get(c.key) ?? 0n) + c.amount);
  }
  return paid;
}
