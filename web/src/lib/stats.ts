import "server-only";

import { demeterBase, demeterFetch, type Demeter } from "@/lib/demeter";
import { PREPROD, type Deployment } from "@/lib/deployments";

export type Stats = {
  vaults: number | null;
  sales: number | null;
  grants: number | null;
  /** Distinct native tokens locked across every deployment that could be read. */
  tokensLocked: number | null;
};

type Utxo = { amount: { unit: string; quantity: string }[] };

// Blockfrost pages hold at most 100 UTxOs; stop well before Demeter's rate limit.
const MAX_PAGES = 20;

/** The live instances at a deployment, or null if they can't all be read. */
async function readInstances(base: Demeter, d: Deployment): Promise<Utxo[] | null> {
  const instances: Utxo[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await demeterFetch(base, `addresses/${d.address}/utxos?count=100&page=${page}`);
    // Blockfrost answers 404 for an address that has never held anything.
    if (res.status === 404) return instances;
    if (!res.ok) return null;
    const utxos = (await res.json()) as Utxo[];
    instances.push(...utxos.filter((u) => u.amount.some((a) => a.unit.startsWith(d.policyId))));
    if (utxos.length < 100) return instances;
  }
  return null;
}

/** Whether any contract is deployed, so there is something to show. */
export const anyDeployed = Object.values(PREPROD).some((d) => d !== null);

export async function readStats(): Promise<Stats> {
  const base = demeterBase();
  const deployments = [PREPROD.vaults, PREPROD.sales, PREPROD.grants, PREPROD.raises];
  const read = await Promise.all(
    deployments.map((d) => (base && d ? readInstances(base, d).catch(() => null) : null)),
  );
  const [vaults, sales, grants] = read.map((r) => (r === null ? null : r.length));

  // Ada and our own state tokens aren't locked assets.
  const own = deployments.flatMap((d) => (d ? [d.policyId] : []));
  const units = new Set(
    read
      .flatMap((r) => r ?? [])
      .flatMap((u) => u.amount.map((a) => a.unit))
      .filter((unit) => unit !== "lovelace" && !own.some((p) => unit.startsWith(p))),
  );
  const anyRead = read.some((r) => r !== null);
  return { vaults, sales, grants, tokensLocked: anyRead ? units.size : null };
}
