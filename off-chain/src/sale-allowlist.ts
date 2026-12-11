import type { Data } from "@meshsdk/core";

import type { Amounts } from "./attribution.js";
import { buildTrie, proofToData, rootOf } from "./entitlements.js";
import type { Allowance } from "./sale.js";

// Proofs for allowlisted sales (Node only, like the trie library). The
// allowlist maps a payment key hash to its cap; the contributions trie maps it
// to what it has paid so far.

async function prove(amounts: Amounts, key: string, missing: boolean): Promise<Data> {
  const trie = await buildTrie(amounts);
  if (missing && trie.isEmpty()) return [];
  return proofToData((await trie.prove(Buffer.from(key, "hex"), missing)).toJSON());
}

export async function allowlistRoot(allowlist: Amounts): Promise<string> {
  return rootOf(await buildTrie(allowlist));
}

/** The proofs for `key` paying `amount`, and the contributions root after it. */
export async function prepareContribution(
  allowlist: Amounts,
  paid: Amounts,
  key: string,
  amount: bigint,
): Promise<{ allowance: Allowance; contributedRootAfter: string }> {
  const cap = allowlist.get(key);
  if (cap === undefined) throw new Error(`${key} is not on the allowlist`);
  const before = paid.get(key) ?? null;
  const total = (before ?? 0n) + amount;
  if (total > cap) throw new Error(`Over the cap: ${cap - (before ?? 0n)} left for this wallet`);
  return {
    allowance: {
      key,
      cap,
      capProof: await prove(allowlist, key, false),
      paidBefore: before,
      paidProof: await prove(paid, key, before === null),
    },
    contributedRootAfter: rootOf(await buildTrie(new Map(paid).set(key, total))),
  };
}
