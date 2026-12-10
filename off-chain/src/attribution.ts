// Attribution: how much of the reward each key earned, from the time-weighted
// holdings of the qualifying token. Pure and deterministic, so the operator,
// the verify page and anyone else get the same entitlements, and the same
// root, from the same chain history.
//
// Epoch k covers [start + k·epochLength, start + (k+1)·epochLength), cut at
// `end`. In each epoch a key's weight is the integral of its balance over time
// (units × ms). The epoch's budget is split by weight, rounded down; what
// rounding leaves stays in the vault for the sponsor. Entitlements are
// cumulative over finished epochs.

/** Key hash (hex) to amount. */
export type Amounts = Map<string, bigint>;

export type AttributionParams = {
  start: number;
  end: number;
  epochLength: number;
  epochBudget: bigint;
};

/**
 * A change in one key's balance of the qualifying token at `time` (POSIX ms).
 * It counts from `time` on. Only payment-key addresses are tracked: balances
 * at script addresses (pools, contracts) earn nothing.
 */
export type BalanceChange = { time: number; key: string; delta: bigint };

/** Number of epochs. The last one may be shorter. */
export function epochCount(p: AttributionParams): number {
  return Math.ceil((p.end - p.start) / p.epochLength);
}

/** Epochs that have fully ended by `asOf`. */
export function finishedEpochs(p: AttributionParams, asOf: number): number {
  let k = 0;
  while (k < epochCount(p) && epochBounds(p, k).to <= asOf) k++;
  return k;
}

function epochBounds(p: AttributionParams, k: number): { from: number; to: number } {
  const from = p.start + k * p.epochLength;
  return { from, to: Math.min(from + p.epochLength, p.end) };
}

/** Changes in a canonical order: time, then key, then delta. */
function canonical(changes: readonly BalanceChange[]): BalanceChange[] {
  return [...changes].sort(
    (a, b) =>
      a.time - b.time ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) ||
      (a.delta < b.delta ? -1 : a.delta > b.delta ? 1 : 0),
  );
}

/**
 * Cumulative entitlements over the first `epochs` epochs. `changes` must hold
 * every change since the qualifying token existed, up to the end of those
 * epochs.
 */
export function computeEntitlements(
  p: AttributionParams,
  changes: readonly BalanceChange[],
  epochs: number,
): Amounts {
  if (p.epochLength <= 0 || p.end <= p.start || p.epochBudget <= 0n) {
    throw new Error("Invalid attribution parameters");
  }
  if (epochs > epochCount(p)) throw new Error("More epochs than the vault has");

  const events = canonical(changes);
  const balances = new Map<string, bigint>();
  const entitlements: Amounts = new Map();
  let next = 0;

  const applyUntil = (time: number) => {
    while (next < events.length && events[next]!.time <= time) {
      const { key, delta } = events[next]!;
      const balance = (balances.get(key) ?? 0n) + delta;
      if (balance < 0n) throw new Error(`History is incomplete: negative balance for ${key}`);
      balances.set(key, balance);
      next++;
    }
  };

  for (let k = 0; k < epochs; k++) {
    const { from, to } = epochBounds(p, k);
    const weights = new Map<string, bigint>();
    let cursor = from;
    while (cursor < to) {
      applyUntil(cursor);
      const nextChange = next < events.length ? events[next]!.time : Infinity;
      const until = Math.min(nextChange, to);
      const span = BigInt(until - cursor);
      for (const [key, balance] of balances) {
        if (balance > 0n) weights.set(key, (weights.get(key) ?? 0n) + balance * span);
      }
      cursor = until;
    }

    const total = [...weights.values()].reduce((sum, w) => sum + w, 0n);
    if (total === 0n) continue;
    for (const [key, weight] of weights) {
      const share = (p.epochBudget * weight) / total;
      if (share > 0n) entitlements.set(key, (entitlements.get(key) ?? 0n) + share);
    }
  }
  return new Map([...entitlements].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Sum of all entitlements. */
export function totalOf(amounts: Amounts): bigint {
  return [...amounts.values()].reduce((sum, a) => sum + a, 0n);
}
