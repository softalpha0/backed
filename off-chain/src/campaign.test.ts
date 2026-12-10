import { pubKeyAddress, serializeAddressObj, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  activateRootRedeemer,
  assertCreateParams,
  burnVaultRedeemer,
  CampaignContract,
  claimRedeemer,
  type CreateVaultParams,
  createVaultRedeemer,
  decodeVaultDatum,
  EMPTY_ROOT,
  feeFor,
  fundRedeemer,
  getCampaignValidator,
  postRootRedeemer,
  reclaimRedeemer,
  rejectRootRedeemer,
  type VaultDatum,
  vaultDatumToData,
} from "./campaign.js";
import { bundledBlueprint } from "./contract.js";
import { settingsRefFor } from "./settings.js";

const address = (hash: string) => serializeAddressObj(pubKeyAddress(hash, "5a".repeat(28)), 0);

const DATUM: VaultDatum = {
  vaultId: "11".repeat(32),
  sponsor: address("5b".repeat(28)),
  operator: { kind: "key", hash: "0b".repeat(28) },
  guardian: { kind: "script", hash: "9a".repeat(28) },
  rejectionsLeft: 2,
  asset: { policyId: "cc".repeat(28), assetName: "525744" },
  qualifying: { policyId: "dd".repeat(28), assetName: "484f4c44" },
  epochBudget: 100_000n,
  start: 1_700_000_000_000,
  end: 1_700_000_100_000,
  epochLength: 10_000,
  disputeDelay: 5_000,
  grace: 50_000,
  activeRoot: EMPTY_ROOT,
  pending: null,
  claimedRoot: EMPTY_ROOT,
  feeBps: 100,
  feeAddress: address("fe".repeat(28)),
};

const PARAMS: CreateVaultParams = {
  asset: DATUM.asset,
  amount: 1_000_000n,
  qualifying: DATUM.qualifying,
  epochBudget: 100_000n,
  start: 0,
  end: 100_000,
  epochLength: 10_000,
  disputeDelay: 5_000,
  grace: 50_000,
  operator: { kind: "key", hash: "0b".repeat(28) },
  guardian: { kind: "key", hash: "9a".repeat(28) },
  rejections: 2,
};

const alternativeOf = (data: unknown) => (data as { alternative: number }).alternative;

describe("vault datum", () => {
  it("round-trips through CBOR", () => {
    const cbor = serializeData(vaultDatumToData(DATUM), "Mesh");
    expect(decodeVaultDatum(cbor, 0)).toEqual(DATUM);
  });

  it("round-trips a pending root", () => {
    const withPending: VaultDatum = {
      ...DATUM,
      activeRoot: "ab".repeat(32),
      pending: { root: "cd".repeat(32), claimableAt: 1_700_000_050_000 },
      claimedRoot: "ef".repeat(32),
    };
    const cbor = serializeData(vaultDatumToData(withPending), "Mesh");
    expect(decodeVaultDatum(cbor, 0)).toEqual(withPending);
  });

  it("rejects data that is not a vault datum", () => {
    expect(() => decodeVaultDatum(serializeData([1, 2], "Mesh"), 0)).toThrow();
  });
});

describe("redeemers", () => {
  it("use the on-chain constructor order", () => {
    const seed = { txHash: "00".repeat(32), outputIndex: 0 };
    expect(alternativeOf(createVaultRedeemer(seed, 0))).toBe(0);
    expect(alternativeOf(burnVaultRedeemer())).toBe(1);
    expect(alternativeOf(fundRedeemer(1n))).toBe(0);
    expect(alternativeOf(postRootRedeemer(EMPTY_ROOT))).toBe(1);
    expect(alternativeOf(activateRootRedeemer())).toBe(2);
    expect(alternativeOf(rejectRootRedeemer())).toBe(3);
    const claim = {
      key: "a1".repeat(28),
      entitlement: 1n,
      entitlementProof: [],
      claimedBefore: null,
      claimedProof: [],
    };
    expect(alternativeOf(claimRedeemer(claim, 1, 2))).toBe(4);
    expect(alternativeOf(reclaimRedeemer(0))).toBe(5);
  });
});

describe("feeFor", () => {
  it("rounds up and never exceeds the amount", () => {
    expect(feeFor(600_000n, 100)).toBe(6_000n);
    expect(feeFor(1n, 1)).toBe(1n);
    expect(feeFor(10_001n, 1)).toBe(2n);
    expect(feeFor(123n, 0)).toBe(0n);
    expect(feeFor(19n, 500)).toBeLessThanOrEqual(19n);
  });
});

describe("assertCreateParams", () => {
  it("accepts valid parameters", () => {
    expect(() => assertCreateParams(PARAMS)).not.toThrow();
  });

  it.each([
    ["ada as the reward", { asset: { policyId: "", assetName: "" } }, /native token/],
    ["no funds", { amount: 0n }, /amount/],
    ["no epoch budget", { epochBudget: 0n }, /epochBudget/],
    ["end before start", { end: 0 }, /start must be before end/],
    ["zero epoch length", { epochLength: 0 }, /epochLength/],
    ["zero dispute delay", { disputeDelay: 0 }, /disputeDelay/],
    ["grace not above the delay", { grace: 5_000 }, /grace/],
    ["guardian = operator", { guardian: { kind: "key", hash: "0b".repeat(28) } }, /guardian/],
    ["zero rejections", { rejections: 0 }, /rejections/],
    ["four rejections", { rejections: 4 }, /rejections/],
  ] as const)("rejects %s", (_, change, message) => {
    expect(() => assertCreateParams({ ...PARAMS, ...change } as CreateVaultParams)).toThrow(
      message,
    );
  });
});

const hasCampaign =
  bundledBlueprint !== null &&
  bundledBlueprint.validators.some((v) => v.title.endsWith("campaign.spend"));

describe("campaign script", () => {
  it.runIf(hasCampaign)("is bundled and bound to the Settings instance", () => {
    expect(getCampaignValidator(bundledBlueprint!).length).toBeGreaterThan(0);
    const settings = (outputIndex: number) =>
      settingsRefFor(
        {
          seedUtxo: { txHash: "00".repeat(32), outputIndex },
          authKeyHash: "00".repeat(28),
          applyDelay: 0,
        },
        0,
      );
    const contract = (outputIndex: number) =>
      new CampaignContract({
        provider: undefined as never,
        wallet: undefined as never,
        network: "preview",
        settings: settings(outputIndex),
      });
    expect(contract(0).policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(contract(0).address.startsWith("addr_test")).toBe(true);
    expect(contract(1).policyId).not.toBe(contract(0).policyId);
  });
});
