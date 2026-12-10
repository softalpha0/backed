import { describe, expect, it } from "vitest";

import type { AttributionParams, BalanceChange } from "./attribution.js";
import { EMPTY_ROOT } from "./campaign.js";
import {
  buildTrie,
  encodeAmount,
  entitlementsMatching,
  prepareClaim,
  rootOf,
} from "./entitlements.js";

const ALICE = "a1".repeat(28);
const BOB = "b2".repeat(28);

// The same tries as `single(alice, 600_000)` and `pair(alice, 800_000, bob,
// 300_000)` in the on-chain tests (validators/campaign.ak), which pin the same
// roots: both sides hash keys and values the same way.
const SINGLE_ALICE_600K = "f3320535c4d087aa3ea1d3b445ce381ac92032ee191a9485b46520d43a4dc721";
const PAIR_ALICE_800K_BOB_300K =
  "1f3f78e769062096a322e82d82822cf78afa79913d8f8a02eb756bcda2a48d6a";

describe("entitlement tries", () => {
  it("encodes amounts as 8 bytes, big-endian", () => {
    expect(encodeAmount(600_000n).toString("hex")).toBe("00000000000927c0");
    expect(() => encodeAmount(-1n)).toThrow(/range/);
    expect(() => encodeAmount(1n << 64n)).toThrow(/range/);
  });

  it("computes the same roots as the on-chain code", async () => {
    expect(rootOf(await buildTrie(new Map([[ALICE, 600_000n]])))).toBe(SINGLE_ALICE_600K);
    expect(
      rootOf(
        await buildTrie(
          new Map([
            [BOB, 300_000n],
            [ALICE, 800_000n],
          ]),
        ),
      ),
    ).toBe(PAIR_ALICE_800K_BOB_300K);
  });

  it("uses 32 zero bytes for an empty trie, and leaves out zero amounts", async () => {
    expect(rootOf(await buildTrie(new Map()))).toBe(EMPTY_ROOT);
    expect(rootOf(await buildTrie(new Map([[ALICE, 0n]])))).toBe(EMPTY_ROOT);
  });
});

describe("prepareClaim", () => {
  const entitlements = new Map([
    [ALICE, 800_000n],
    [BOB, 300_000n],
  ]);

  it("proves a first claim as absent from the claimed trie", async () => {
    const { claim, claimedRootAfter, amount } = await prepareClaim(entitlements, new Map(), BOB);
    expect(amount).toBe(300_000n);
    expect(claim.claimedBefore).toBeNull();
    expect(claim.claimedProof).toEqual([]);
    // Bob's neighbour in the entitlement trie is Alice's leaf: one Leaf step.
    expect(claim.entitlementProof).toMatchObject([{ alternative: 2 }]);
    expect(claimedRootAfter).toBe(rootOf(await buildTrie(new Map([[BOB, 300_000n]]))));
  });

  it("pays only the increase on a later claim", async () => {
    const claimed = new Map([[ALICE, 600_000n]]);
    const { claim, claimedRootAfter, amount } = await prepareClaim(entitlements, claimed, ALICE);
    expect(amount).toBe(200_000n);
    expect(claim.claimedBefore).toBe(600_000n);
    expect(claimedRootAfter).toBe(rootOf(await buildTrie(new Map([[ALICE, 800_000n]]))));
  });

  it("refuses when there is nothing new to claim", async () => {
    await expect(
      prepareClaim(entitlements, new Map([[BOB, 300_000n]]), BOB),
    ).rejects.toThrow(/Nothing to claim/);
    await expect(prepareClaim(entitlements, new Map(), "c3".repeat(28))).rejects.toThrow(
      /Nothing to claim/,
    );
  });
});

describe("entitlementsMatching", () => {
  const params: AttributionParams = { start: 0, end: 30, epochLength: 10, epochBudget: 1_000n };
  const changes: BalanceChange[] = [{ time: 0, key: ALICE, delta: 1n }];

  it("finds the number of epochs a posted root covers", async () => {
    const twoEpochs = rootOf(await buildTrie(new Map([[ALICE, 2_000n]])));
    expect(await entitlementsMatching(params, changes, twoEpochs, 3)).toEqual({
      epochs: 2,
      entitlements: new Map([[ALICE, 2_000n]]),
    });
  });

  it("returns null for a root this history cannot produce", async () => {
    const forged = rootOf(await buildTrie(new Map([[BOB, 2_000n]])));
    expect(await entitlementsMatching(params, changes, forged, 3)).toBeNull();
  });
});
