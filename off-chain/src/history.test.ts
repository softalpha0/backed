import { pubKeyAddress, scriptAddress, serializeAddressObj } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { balanceChangesIn, claimOf, paymentKeyOf } from "./history.js";

const ALICE = "a1".repeat(28);
const BOB = "b2".repeat(28);
const UNIT = "dd".repeat(28) + "484f4c44";

const keyAddress = (hash: string) => serializeAddressObj(pubKeyAddress(hash), 0);
const POOL = serializeAddressObj(scriptAddress("ee".repeat(28)), 0);
const held = (quantity: number) => [
  { unit: "lovelace", quantity: "2000000" },
  { unit: UNIT, quantity: String(quantity) },
];

describe("balanceChangesIn", () => {
  it("nets each payment key's change in the token", () => {
    const utxos = {
      inputs: [{ address: keyAddress(ALICE), amount: held(100) }],
      outputs: [
        { address: keyAddress(BOB), amount: held(30) },
        { address: keyAddress(ALICE), amount: held(70) },
      ],
    };
    expect(balanceChangesIn(utxos, UNIT, 5_000)).toEqual([
      { time: 5_000, key: ALICE, delta: -30n },
      { time: 5_000, key: BOB, delta: 30n },
    ]);
  });

  it("ignores script addresses, so pools earn nothing", () => {
    const utxos = {
      inputs: [{ address: keyAddress(ALICE), amount: held(100) }],
      outputs: [{ address: POOL, amount: held(100) }],
    };
    expect(balanceChangesIn(utxos, UNIT, 0)).toEqual([{ time: 0, key: ALICE, delta: -100n }]);
  });

  it("ignores collateral, collateral returns and reference inputs", () => {
    const utxos = {
      inputs: [
        { address: keyAddress(ALICE), amount: held(100), collateral: true },
        { address: keyAddress(BOB), amount: held(100), reference: true },
      ],
      outputs: [{ address: keyAddress(ALICE), amount: held(100), collateral: true }],
    };
    expect(balanceChangesIn(utxos, UNIT, 0)).toEqual([]);
  });

  it("has no payment key for script addresses", () => {
    expect(paymentKeyOf(keyAddress(ALICE))).toBe(ALICE);
    expect(paymentKeyOf(POOL)).toBeNull();
    expect(paymentKeyOf("not an address")).toBeNull();
  });
});

describe("claimOf", () => {
  it("reads the key and entitlement of a Claim redeemer", () => {
    const claim = {
      constructor: 4,
      fields: [{ bytes: ALICE }, { int: 600_000 }, { list: [] }],
    };
    expect(claimOf(claim)).toEqual({ key: ALICE, entitlement: 600_000n });
  });

  it("ignores every other vault redeemer", () => {
    expect(claimOf({ constructor: 1, fields: [{ bytes: "00" }] })).toBeNull();
    expect(claimOf({ constructor: 2, fields: [] })).toBeNull();
  });
});
