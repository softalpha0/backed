import { Trie } from "@aiken-lang/merkle-patricia-forestry";
import { type Data, mConStr0, mConStr1, mConStr2 } from "@meshsdk/core";

import {
  type Amounts,
  type AttributionParams,
  type BalanceChange,
  computeEntitlements,
} from "./attribution.js";
import { type ClaimInput, EMPTY_ROOT } from "./campaign.js";

// Merkle-patricia-forestry tries for incentives vaults (Node only: the trie
// library uses Node built-ins). Both tries map a 28-byte payment key hash to
// an amount encoded as 8 bytes, big-endian, as `encode_amount` does on-chain:
//   - entitlements: cumulative amount each key may claim (posted as a root);
//   - claimed: amount each key has claimed so far (kept by the contract).

const MAX_AMOUNT = (1n << 64n) - 1n;

/** An amount as 8 bytes, big-endian. */
export function encodeAmount(amount: bigint): Buffer {
  if (amount < 0n || amount > MAX_AMOUNT) throw new Error(`Amount out of range: ${amount}`);
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(amount);
  return buffer;
}

/** Build a trie from `amounts`. Zero amounts are left out. */
export async function buildTrie(amounts: Amounts): Promise<Trie> {
  const items = [...amounts]
    .filter(([, amount]) => amount > 0n)
    .map(([key, amount]) => ({ key: Buffer.from(key, "hex"), value: encodeAmount(amount) }));
  return Trie.fromList(items);
}

/** The trie's root as hex; an empty trie's root is 32 zero bytes. */
export function rootOf(trie: Trie): string {
  return trie.isEmpty() ? EMPTY_ROOT : trie.hash.toString("hex");
}

type ProofStep =
  | { type: "branch"; skip: number; neighbors: string }
  | { type: "fork"; skip: number; neighbor: { nibble: number; prefix: string; root: string } }
  | { type: "leaf"; skip: number; neighbor: { key: string; value: string } };

/**
 * A proof as the on-chain `Proof` (a list of `ProofStep`): `Branch` is
 * constructor 0, `Fork` 1, `Leaf` 2.
 */
export function proofToData(steps: object): Data {
  return (steps as ProofStep[]).map((step) => {
    switch (step.type) {
      case "branch":
        return mConStr0([step.skip, step.neighbors]);
      case "fork":
        return mConStr1([
          step.skip,
          mConStr0([step.neighbor.nibble, step.neighbor.prefix, step.neighbor.root]),
        ]);
      case "leaf":
        return mConStr2([step.skip, step.neighbor.key, step.neighbor.value]);
    }
  });
}

/** Proof that `key` is in `trie` (or, with `allowMissing`, that it is not). */
async function proveKey(trie: Trie, key: string, allowMissing: boolean): Promise<Data> {
  // Absence from an empty trie needs no steps.
  if (allowMissing && trie.isEmpty()) return [];
  const proof = await trie.prove(Buffer.from(key, "hex"), allowMissing);
  return proofToData(proof.toJSON());
}

/**
 * Everything a claim needs: the redeemer's fields and the claimed trie's root
 * once this claim is recorded. `entitlements` must be the set the vault's
 * active root was built from, and `claimed` the amounts claimed so far.
 */
export async function prepareClaim(
  entitlements: Amounts,
  claimed: Amounts,
  key: string,
): Promise<{ claim: ClaimInput; claimedRootAfter: string; amount: bigint }> {
  const entitlement = entitlements.get(key) ?? 0n;
  const before = claimed.get(key) ?? null;
  const amount = entitlement - (before ?? 0n);
  if (amount <= 0n) throw new Error(`Nothing to claim for ${key}`);

  const entitlementTrie = await buildTrie(entitlements);
  const claimedTrie = await buildTrie(claimed);
  const claim: ClaimInput = {
    key,
    entitlement,
    entitlementProof: await proveKey(entitlementTrie, key, false),
    claimedBefore: before,
    claimedProof: await proveKey(claimedTrie, key, before === null),
  };
  const after = new Map(claimed).set(key, entitlement);
  return { claim, claimedRootAfter: rootOf(await buildTrie(after)), amount };
}

/**
 * The entitlements whose trie has root `root`: attribution over the first k
 * epochs, for the largest k ≤ `maxEpochs` that matches. Null if none does,
 * which means the root was not produced by this attribution from this history.
 */
export async function entitlementsMatching(
  params: AttributionParams,
  changes: readonly BalanceChange[],
  root: string,
  maxEpochs: number,
): Promise<{ epochs: number; entitlements: Amounts } | null> {
  for (let epochs = maxEpochs; epochs >= 1; epochs--) {
    const entitlements = computeEntitlements(params, changes, epochs);
    if (rootOf(await buildTrie(entitlements)) === root) return { epochs, entitlements };
  }
  return null;
}
