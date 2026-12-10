import { nftNameFromRef } from "@contracts-library/meshjs";
import { pubKeyAddress, resolveDataHash, serializeAddressObj, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { bundledBlueprint } from "./contract.js";
import {
  assertCrowdfundParams,
  burnCrowdfundRedeemer,
  closeRedeemer,
  contributeRedeemer,
  type CreateCrowdfundParams,
  createCrowdfundRedeemer,
  type CrowdfundDatum,
  crowdfundDatumToData,
  crowdfundScripts,
  decodeCrowdfundDatum,
  finalizeRedeemer,
  grantFor,
  matchRedeemer,
  receiptName,
  receiptsRedeemer,
  refundRedeemer,
  returnMatchingRedeemer,
} from "./crowdfund.js";
import { settingsRefFor } from "./settings.js";

const address = (hash: string) => serializeAddressObj(pubKeyAddress(hash), 0);

const DATUM: CrowdfundDatum = {
  crowdfundId: "11".repeat(32),
  creator: address("c0".repeat(28)),
  asset: { policyId: "cc".repeat(28), assetName: "464e44" },
  goal: 1_000_000n,
  deadline: 100_000,
  raised: 1_200_000n,
  vestCliff: 10_000,
  vestDuration: 50_000,
  matching: { sponsor: address("5b".repeat(28)), amount: 300_000n },
  feeBps: 100,
  feeAddress: address("fe".repeat(28)),
};

const alternativeOf = (data: unknown) => (data as { alternative: number }).alternative;

describe("crowdfund datum", () => {
  // The same datums are hashed on-chain in validators/crowdfund.ak
  // (`datums_match_the_off_chain_encoding`).
  it("encodes exactly as the on-chain type", () => {
    expect(resolveDataHash(crowdfundDatumToData(DATUM))).toBe(
      "8d728800363f9edf4d13fc88e353531e37ca363f7aaff9378f73575979761951",
    );
    expect(resolveDataHash(crowdfundDatumToData({ ...DATUM, matching: null }))).toBe(
      "1c18c980f7c98d7165058d679d85799ab1b6c4fe57dc3ae98d82ef7afdab07bb",
    );
  });

  it("round-trips through CBOR, with and without matching", () => {
    for (const datum of [DATUM, { ...DATUM, matching: null }]) {
      const cbor = serializeData(crowdfundDatumToData(datum), "Mesh");
      expect(decodeCrowdfundDatum(cbor, 0)).toEqual(datum);
    }
  });

  it("rejects data that is not a crowdfund datum", () => {
    expect(() => decodeCrowdfundDatum(serializeData([1, 2], "Mesh"), 0)).toThrow(
      /CrowdfundDatum/,
    );
  });
});

describe("receipts", () => {
  it("are named by the first 28 bytes of the crowdfund id", () => {
    const id = "ab".repeat(16) + "cd".repeat(16);
    expect(receiptName(id)).toBe(id.slice(0, 56));
    expect(receiptName(id)).toHaveLength(56);
  });
});

describe("grantFor", () => {
  const ref = { txHash: "33".repeat(32), outputIndex: 1 };

  it("vests the contributions and the matching to the creator, from the deadline", () => {
    expect(grantFor(DATUM, ref)).toEqual({
      grantId: nftNameFromRef(ref),
      grantor: DATUM.creator,
      beneficiary: DATUM.creator,
      asset: DATUM.asset,
      total: 1_500_000n,
      claimed: 0n,
      start: 100_000,
      cliff: 110_000,
      end: 150_000,
      cancellable: false,
      feeBps: 100,
      feeAddress: DATUM.feeAddress,
    });
  });

  it("vests only the contributions without matching", () => {
    expect(grantFor({ ...DATUM, matching: null }, ref).total).toBe(1_200_000n);
  });
});

describe("redeemers", () => {
  it("use the on-chain constructor order", () => {
    const seed = { txHash: "00".repeat(32), outputIndex: 0 };
    expect(alternativeOf(createCrowdfundRedeemer(seed, 0))).toBe(0);
    expect(alternativeOf(receiptsRedeemer(DATUM.crowdfundId))).toBe(1);
    expect(alternativeOf(burnCrowdfundRedeemer())).toBe(2);
    expect(alternativeOf(contributeRedeemer(1n))).toBe(0);
    expect(alternativeOf(matchRedeemer(DATUM.creator, 1n))).toBe(1);
    expect(alternativeOf(refundRedeemer(1n))).toBe(2);
    expect(alternativeOf(returnMatchingRedeemer(1))).toBe(3);
    expect(alternativeOf(finalizeRedeemer(0))).toBe(4);
    expect(alternativeOf(closeRedeemer())).toBe(5);
  });
});

describe("assertCrowdfundParams", () => {
  const PARAMS: CreateCrowdfundParams = {
    asset: DATUM.asset,
    goal: 1_000n,
    deadline: 100_000,
    vestCliff: 0,
    vestDuration: 1,
  };

  it("accepts valid parameters", () => {
    expect(() => assertCrowdfundParams(PARAMS)).not.toThrow();
  });

  it.each([
    ["ada as the asset", { asset: { policyId: "", assetName: "" } }, /native token/],
    ["a zero goal", { goal: 0n }, /goal/],
    ["a zero vesting duration", { vestDuration: 0 }, /vestDuration/],
    ["a negative cliff", { vestCliff: -1 }, /vestCliff/],
    ["a cliff after vesting ends", { vestCliff: 2 }, /vestCliff/],
  ] as const)("rejects %s", (_, change, message) => {
    expect(() => assertCrowdfundParams({ ...PARAMS, ...change } as CreateCrowdfundParams)).toThrow(
      message,
    );
  });
});

const hasCrowdfund =
  bundledBlueprint !== null &&
  bundledBlueprint.validators.some((v) => v.title.endsWith("crowdfund.spend"));

describe("deployment scripts", () => {
  const settings = settingsRefFor(
    { seedUtxo: { txHash: "00".repeat(32), outputIndex: 0 }, authKeyHash: "00".repeat(28), applyDelay: 0 },
    0,
  );
  const scripts = (outputIndex: number) =>
    crowdfundScripts(bundledBlueprint!, settings, { seedUtxo: { txHash: "44".repeat(32), outputIndex } }, 0);

  it.runIf(hasCrowdfund)("derive vesting from the registry and crowdfund from vesting", () => {
    const a = scripts(0);
    const b = scripts(1);
    for (const hash of [a.registry.policyId, a.vesting.hash, a.crowdfund.hash]) {
      expect(hash).toMatch(/^[0-9a-f]{56}$/);
    }
    // Another registry seed gives another registry, so other vesting and
    // crowdfund scripts: each deployment's scripts only trust each other.
    expect(b.registry.policyId).not.toBe(a.registry.policyId);
    expect(b.vesting.hash).not.toBe(a.vesting.hash);
    expect(b.crowdfund.hash).not.toBe(a.crowdfund.hash);
    expect(a.crowdfund.address.startsWith("addr_test")).toBe(true);
  });
});
