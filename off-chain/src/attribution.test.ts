import { describe, expect, it } from "vitest";

import {
  type AttributionParams,
  type BalanceChange,
  computeEntitlements,
  epochCount,
  finishedEpochs,
  totalOf,
} from "./attribution.js";

const ALICE = "a1".repeat(28);
const BOB = "b2".repeat(28);

// Three epochs of 10 ms, 1_000 reward units each.
const PARAMS: AttributionParams = { start: 0, end: 30, epochLength: 10, epochBudget: 1_000n };

// Alice holds 100 throughout; Bob receives 100 at t = 5.
const CHANGES: BalanceChange[] = [
  { time: -100, key: ALICE, delta: 100n },
  { time: 5, key: BOB, delta: 100n },
];

describe("attribution", () => {
  it("splits each epoch's budget by time-weighted holdings, rounding down", () => {
    // Epoch 0: Alice 100×10, Bob 100×5 → 666 and 333 (1 unit left over).
    expect(computeEntitlements(PARAMS, CHANGES, 1)).toEqual(
      new Map([
        [ALICE, 666n],
        [BOB, 333n],
      ]),
    );
  });

  it("is cumulative over finished epochs", () => {
    // Epoch 1: equal holdings → 500 each.
    expect(computeEntitlements(PARAMS, CHANGES, 2)).toEqual(
      new Map([
        [ALICE, 1_166n],
        [BOB, 833n],
      ]),
    );
  });

  it("does not depend on the order the history arrives in", () => {
    const transfer: BalanceChange[] = [
      ...CHANGES,
      { time: 15, key: ALICE, delta: -50n },
      { time: 15, key: BOB, delta: 50n },
    ];
    const reversed = [...transfer].reverse();
    expect(computeEntitlements(PARAMS, reversed, 3)).toEqual(
      computeEntitlements(PARAMS, transfer, 3),
    );
  });

  it("follows transfers between keys", () => {
    // From t = 15 Alice holds 50 and Bob 150: epoch 1 weights 750 / 1250.
    const transfer: BalanceChange[] = [
      ...CHANGES,
      { time: 15, key: ALICE, delta: -50n },
      { time: 15, key: BOB, delta: 50n },
    ];
    const epoch1 = (key: string) =>
      computeEntitlements(PARAMS, transfer, 2).get(key)! -
      computeEntitlements(PARAMS, transfer, 1).get(key)!;
    expect(epoch1(ALICE)).toBe(375n);
    expect(epoch1(BOB)).toBe(625n);
  });

  it("never hands out more than the budgets of the epochs counted", () => {
    const many: BalanceChange[] = Array.from({ length: 7 }, (_, i) => ({
      time: i,
      key: (i + 10).toString(16).repeat(56).slice(0, 56),
      delta: BigInt(3 + i),
    }));
    for (let epochs = 1; epochs <= 3; epochs++) {
      expect(totalOf(computeEntitlements(PARAMS, many, epochs))).toBeLessThanOrEqual(
        BigInt(epochs) * PARAMS.epochBudget,
      );
    }
  });

  it("gives nothing for an epoch nobody held the token in", () => {
    const late: BalanceChange[] = [{ time: 20, key: ALICE, delta: 1n }];
    expect(computeEntitlements(PARAMS, late, 2)).toEqual(new Map());
    expect(computeEntitlements(PARAMS, late, 3)).toEqual(new Map([[ALICE, 1_000n]]));
  });

  it("rejects a history with a negative balance", () => {
    expect(() =>
      computeEntitlements(PARAMS, [{ time: 1, key: ALICE, delta: -1n }], 1),
    ).toThrow(/incomplete/);
  });

  it("rejects more epochs than the vault has", () => {
    expect(() => computeEntitlements(PARAMS, CHANGES, 4)).toThrow(/epochs/);
  });

  it("counts epochs, including a short last one", () => {
    expect(epochCount(PARAMS)).toBe(3);
    expect(epochCount({ ...PARAMS, end: 25 })).toBe(3);
    expect(finishedEpochs(PARAMS, 9)).toBe(0);
    expect(finishedEpochs(PARAMS, 10)).toBe(1);
    expect(finishedEpochs({ ...PARAMS, end: 25 }, 25)).toBe(3);
    expect(finishedEpochs(PARAMS, 1_000)).toBe(3);
  });
});
