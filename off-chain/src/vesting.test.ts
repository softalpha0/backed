import { pubKeyAddress, resolveDataHash, serializeAddressObj, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  createGrantFromCrowdfundRedeemer,
  decodeGrantDatum,
  type GrantDatum,
  grantDatumToData,
} from "./vesting.js";

const address = (hash: string) => serializeAddressObj(pubKeyAddress(hash), 0);

const GRANT: GrantDatum = {
  grantId: "22".repeat(32),
  grantor: address("c0".repeat(28)),
  beneficiary: address("c0".repeat(28)),
  asset: { policyId: "cc".repeat(28), assetName: "464e44" },
  total: 1_500_000n,
  claimed: 0n,
  start: 100_000,
  cliff: 110_000,
  end: 150_000,
  cancellable: false,
  feeBps: 100,
  feeAddress: address("fe".repeat(28)),
};

describe("grant datum", () => {
  // The same datums are hashed on-chain in validators/crowdfund.ak
  // (`datums_match_the_off_chain_encoding`).
  it("encodes exactly as the on-chain type", () => {
    expect(resolveDataHash(grantDatumToData(GRANT))).toBe(
      "1470c1ebf7f7a89a63b04e66722c6bab7149b1c01e713c23d84886973f5f2d6c",
    );
    expect(resolveDataHash(grantDatumToData({ ...GRANT, cancellable: true }))).toBe(
      "5598de66ba05beb394976bba3168798dcb2eeea97777efdbe01ff94bde7673f2",
    );
  });

  it("round-trips through CBOR", () => {
    for (const grant of [GRANT, { ...GRANT, cancellable: true, claimed: 5n }]) {
      expect(decodeGrantDatum(serializeData(grantDatumToData(grant), "Mesh"), 0)).toEqual(grant);
    }
  });

  it("creates crowdfund grants with the third mint redeemer", () => {
    const redeemer = createGrantFromCrowdfundRedeemer({ txHash: "00".repeat(32), outputIndex: 0 }, 0);
    expect((redeemer as { alternative: number }).alternative).toBe(2);
  });
});
