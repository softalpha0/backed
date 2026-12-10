import { mConStr0, pubKeyAddress, serializeAddressObj, serializeData } from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  type BackedParams,
  decodeSettings,
  MAX_FEE_BPS,
  protocolSettingsData,
  type SettingsDeployment,
  settingsRefFor,
} from "./settings.js";

// Offline: Settings script derivation and datum encoding are pure.
const DEPLOYMENT: SettingsDeployment = {
  seedUtxo: {
    txHash: "0000000000000000000000000000000000000000000000000000000000000000",
    outputIndex: 0,
  },
  authKeyHash: "00000000000000000000000000000000000000000000000000000000",
  applyDelay: 0,
};

const KEY_HASH = "fe".repeat(28);
const STAKE_HASH = "5a".repeat(28);
const FEE_ADDRESS = serializeAddressObj(pubKeyAddress(KEY_HASH, STAKE_HASH), 0);

function params(paused: boolean, feeBps = 100): BackedParams {
  return { paused, feeBps, feeAddress: FEE_ADDRESS };
}

describe("ProtocolSettings off-chain", () => {
  it("derives the settings NFT and address from a deployment", () => {
    const ref = settingsRefFor(DEPLOYMENT, 0);
    expect(ref.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(ref.tokenName).toBe("73657474696e6773"); // "settings"
    expect(ref.address.startsWith("addr_test")).toBe(true);
  });

  it("binds the instance to its seed UTxO", () => {
    const other = { ...DEPLOYMENT, seedUtxo: { ...DEPLOYMENT.seedUtxo, outputIndex: 1 } };
    expect(settingsRefFor(other, 0).policyId).not.toBe(
      settingsRefFor(DEPLOYMENT, 0).policyId,
    );
  });

  it.each([true, false])("round-trips pause_protocol = %s through the datum", (paused) => {
    const cbor = serializeData(
      settingsDatumToData({
        current: protocolSettingsData(params(paused)),
        next: protocolSettingsData(params(!paused, 250)),
        nextApply: 1_700_000_000_000,
      }),
      "Mesh",
    );
    expect(decodeSettings(cbor, 0).state).toEqual({
      ...params(paused),
      pending: { ...params(!paused, 250), applyAfter: 1_700_000_000_000 },
    });
  });

  it("round-trips an enterprise fee address", () => {
    const enterprise = serializeAddressObj(pubKeyAddress(KEY_HASH), 0);
    const cbor = serializeData(
      settingsDatumToData({
        current: protocolSettingsData({ paused: false, feeBps: 0, feeAddress: enterprise }),
        next: null,
        nextApply: null,
      }),
      "Mesh",
    );
    expect(decodeSettings(cbor, 0).state.feeAddress).toBe(enterprise);
  });

  it.each([-1, MAX_FEE_BPS + 1, 1.5])("refuses to encode feeBps = %s", (feeBps) => {
    expect(() => protocolSettingsData(params(false, feeBps))).toThrow(/feeBps/);
  });

  it("decodes a datum with no pending proposal", () => {
    const cbor = serializeData(
      settingsDatumToData({
        current: protocolSettingsData(params(false)),
        next: null,
        nextApply: null,
      }),
      "Mesh",
    );
    expect(decodeSettings(cbor, 0).state).toEqual({ ...params(false), pending: null });
  });

  it("rejects a value that is not a ProtocolSettings record", () => {
    const cbor = serializeData(
      settingsDatumToData({ current: mConStr0([5]), next: null, nextApply: null }),
      "Mesh",
    );
    expect(() => decodeSettings(cbor, 0)).toThrow(/not a ProtocolSettings record/);
  });
});
