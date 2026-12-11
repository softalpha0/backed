import { pubKeyAddress, resolveDataHash, serializeAddressObj, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { EMPTY_ROOT } from "./campaign.js";
import { bundledBlueprint } from "./contract.js";
import { crowdfundScripts } from "./crowdfund.js";
import { contributionOf } from "./history.js";
import { allowlistRoot, prepareContribution } from "./sale-allowlist.js";
import {
  assertSaleParams,
  burnSaleRedeemer,
  type CreateSaleParams,
  createSaleRedeemer,
  decodeSaleDatum,
  type SaleDatum,
  saleClaimRedeemer,
  saleCloseRedeemer,
  saleContributeRedeemer,
  saleDatumToData,
  saleReceiptsRedeemer,
  saleReclaimRedeemer,
  saleRefundRedeemer,
  saleScript,
  saleWithdrawRedeemer,
  tokensFor,
} from "./sale.js";
import { settingsRefFor } from "./settings.js";

const address = (hash: string) => serializeAddressObj(pubKeyAddress(hash), 0);

const DATUM: SaleDatum = {
  saleId: "11".repeat(32),
  creator: "c0".repeat(28),
  saleAsset: { policyId: "cc".repeat(28), assetName: "474f4f44" },
  payAsset: { policyId: "dd".repeat(28), assetName: "555344" },
  priceNum: 3n,
  priceDen: 2n,
  softCap: 1_000n,
  hardCap: 10_000n,
  start: 1_000,
  end: 100_000,
  allowlistRoot: "ab".repeat(32),
  vesting: { cliff: 100_010, end: 100_100 },
  feeBps: 100,
  feeAddress: address("fe".repeat(28)),
  raised: 4_000n,
  outstanding: 3_000n,
  contributedRoot: "ef".repeat(32),
  withdrawn: true,
};

const PLAIN: SaleDatum = { ...DATUM, allowlistRoot: null, vesting: null, withdrawn: false };

const PARAMS: CreateSaleParams = { ...PLAIN };

describe("sale datum", () => {
  // The same datums are hashed on-chain in validators/sale.ak
  // (`datums_match_the_off_chain_encoding`).
  it("encodes exactly as the on-chain type", () => {
    expect(resolveDataHash(saleDatumToData(DATUM))).toBe("201c1b25e7fe44dcdc1902001f09cbf9d2988adf31579f2f74e90a3fb5f5c950");
    expect(resolveDataHash(saleDatumToData(PLAIN))).toBe("bdd6ec8b850d2e26a9d79babee72a8b901be05d08cb0c0562a3701b51dc1d328");
  });

  it("round-trips through CBOR, with and without the optional fields", () => {
    for (const datum of [DATUM, PLAIN]) {
      expect(decodeSaleDatum(serializeData(saleDatumToData(datum), "Mesh"), 0)).toEqual(datum);
    }
  });

  it("rejects data that is not a sale datum", () => {
    expect(() => decodeSaleDatum(serializeData([1, 2], "Mesh"), 0)).toThrow(/SaleDatum/);
  });
});

describe("price", () => {
  it("rounds down, so parts never exceed the whole", () => {
    expect(tokensFor(DATUM, 3n)).toBe(4n);
    expect(tokensFor(DATUM, 1n) + tokensFor(DATUM, 2n)).toBeLessThanOrEqual(tokensFor(DATUM, 3n));
  });
});

describe("assertSaleParams", () => {
  it("accepts valid parameters", () => {
    expect(() => assertSaleParams(PARAMS)).not.toThrow();
  });

  it.each<[string, Partial<CreateSaleParams>]>([
    ["ada as the sale asset", { saleAsset: { policyId: "", assetName: "" } }],
    ["ada as the pay asset", { payAsset: { policyId: "", assetName: "" } }],
    ["the same asset twice", { payAsset: PARAMS.saleAsset }],
    ["a zero price", { priceNum: 0n }],
    ["a soft cap above the hard cap", { softCap: 10_001n }],
    ["a hard cap that buys nothing", { priceNum: 1n, priceDen: 20_000n }],
    ["an end before the start", { end: 999 }],
    ["a cliff before the sale ends", { vesting: { cliff: 99_999, end: 100_100 } }],
    ["a cliff after vesting ends", { vesting: { cliff: 100_101, end: 100_100 } }],
  ])("rejects %s", (_, change) => {
    expect(() => assertSaleParams({ ...PARAMS, ...change })).toThrow(/Invalid sale/);
  });
});

describe("redeemers", () => {
  it("use the on-chain constructor order", () => {
    const alt = (d: unknown) => (d as { alternative: number }).alternative;
    const seed = { txHash: "33".repeat(32), outputIndex: 1 };
    expect([createSaleRedeemer(seed, 0), saleReceiptsRedeemer("11"), burnSaleRedeemer()].map(alt))
      .toEqual([0, 1, 2]);
    expect(
      [
        saleContributeRedeemer(1n, null),
        saleClaimRedeemer(1n, DATUM.feeAddress, 0),
        saleRefundRedeemer(1n),
        saleWithdrawRedeemer(0),
        saleReclaimRedeemer(),
        saleCloseRedeemer(),
      ].map(alt),
    ).toEqual([0, 1, 2, 3, 4, 5]);
  });
});

describe("allowlist", () => {
  const alice = "a1".repeat(28);
  const bob = "b2".repeat(28);
  const allowlist = new Map([
    [alice, 800n],
    [bob, 500n],
  ]);

  it("records a first and a later contribution", async () => {
    const first = await prepareContribution(allowlist, new Map(), alice, 500n);
    expect(first.allowance.paidBefore).toBeNull();
    const paid = new Map([[alice, 500n]]);
    expect(first.contributedRootAfter).toBe(await allowlistRoot(paid));
    const second = await prepareContribution(allowlist, paid, alice, 300n);
    expect(second.allowance.paidBefore).toBe(500n);
    expect(second.contributedRootAfter).not.toBe(EMPTY_ROOT);
  });

  it("refuses strangers and amounts over the cap", async () => {
    await expect(prepareContribution(allowlist, new Map(), "cc".repeat(28), 1n)).rejects.toThrow(
      /not on the allowlist/,
    );
    await expect(
      prepareContribution(allowlist, new Map([[bob, 400n]]), bob, 101n),
    ).rejects.toThrow(/Over the cap/);
  });

  it("is rebuilt from contribute redeemers", () => {
    const redeemer = {
      constructor: 0,
      fields: [{ int: 500 }, { constructor: 0, fields: [{ constructor: 0, fields: [{ bytes: alice }] }] }],
    };
    expect(contributionOf(redeemer)).toEqual({ key: alice, amount: 500n });
    expect(contributionOf({ constructor: 2, fields: [{ int: 500 }] })).toBeNull();
  });
});

describe("sale script", () => {
  it("is bound to the Settings instance and the vesting script", () => {
    const settings = settingsRefFor(
      { seedUtxo: { txHash: "22".repeat(32), outputIndex: 0 }, authKeyHash: "aa".repeat(28), applyDelay: 0 },
      0,
    );
    const vesting = crowdfundScripts(
      bundledBlueprint!,
      settings,
      { seedUtxo: { txHash: "33".repeat(32), outputIndex: 0 } },
      0,
    ).vesting;
    const script = saleScript(bundledBlueprint!, settings, vesting.hash, 0);
    expect(script.address).toMatch(/^addr_test1w/);
    expect(saleScript(bundledBlueprint!, settings, "00".repeat(28), 0).hash).not.toBe(script.hash);
  });
});
