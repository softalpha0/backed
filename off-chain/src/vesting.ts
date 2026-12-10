import {
  applyParamsToScript,
  type Data,
  mConStr0,
  mConStr1,
  mConStr2,
  resolveScriptHash,
} from "@meshsdk/core";
import { addressToData, outputRefToData } from "@contracts-library/meshjs";

import { type Blueprint, findValidator, LANGUAGE_VERSION, type SettingsRef } from "./contract.js";
import type { Asset } from "./campaign.js";
import { readDatum } from "./plutus-json.js";

// Bindings for the `vesting` validator that the crowdfund needs: the grant
// datum and the parameterised script. Framework-agnostic.

/** Off-chain mirror of `GrantDatum` (../on-chain/lib/grant.ak). */
export type GrantDatum = {
  grantId: string;
  /** Bech32 address. */
  grantor: string;
  /** Bech32 address. */
  beneficiary: string;
  asset: Asset;
  total: bigint;
  claimed: bigint;
  start: number;
  cliff: number;
  end: number;
  cancellable: boolean;
  feeBps: number;
  /** Bech32 address. */
  feeAddress: string;
};

export function grantDatumToData(d: GrantDatum): Data {
  return mConStr0([
    d.grantId,
    addressToData(d.grantor),
    addressToData(d.beneficiary),
    d.asset.policyId,
    d.asset.assetName,
    d.total,
    d.claimed,
    d.start,
    d.cliff,
    d.end,
    // Aiken's `False` is constructor 0, `True` constructor 1.
    d.cancellable ? mConStr1([]) : mConStr0([]),
    d.feeBps,
    addressToData(d.feeAddress),
  ]);
}

export function decodeGrantDatum(datumCbor: string, networkId: number): GrantDatum {
  const { fields: f, bytes, int, address, field } = readDatum(
    datumCbor,
    "GrantDatum",
    13,
    networkId,
  );
  return {
    grantId: bytes(f[0], "grant_id"),
    grantor: address(f[1], "grantor"),
    beneficiary: address(f[2], "beneficiary"),
    asset: { policyId: bytes(f[3], "asset_policy"), assetName: bytes(f[4], "asset_name") },
    total: int(f[5], "total"),
    claimed: int(f[6], "claimed"),
    start: Number(int(f[7], "start")),
    cliff: Number(int(f[8], "cliff")),
    end: Number(int(f[9], "end")),
    cancellable: Number(field(f[10], "cancellable").constructor) === 1,
    feeBps: Number(int(f[11], "fee_bps")),
    feeAddress: address(f[12], "fee_address"),
  };
}

/** `CreateGrantFromCrowdfund { seed, out_ix }`, constructor 2 of `GrantMintRedeemer`. */
export const createGrantFromCrowdfundRedeemer = (
  seed: { txHash: string; outputIndex: number },
  outIx: number,
): Data => mConStr2([outputRefToData(seed), outIx]);

/** The `vesting` validator bound to a Settings instance and a registry. */
export function vestingScript(
  blueprint: Blueprint,
  settings: SettingsRef,
  registryPolicy: string,
): { code: string; hash: string } {
  const code = applyParamsToScript(findValidator(blueprint, "vesting.spend"), [
    settings.policyId,
    settings.tokenName,
    registryPolicy,
  ]);
  return { code, hash: resolveScriptHash(code, LANGUAGE_VERSION) };
}
