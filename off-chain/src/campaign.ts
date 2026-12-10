import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  guard,
  mConStr,
  mConStr0,
  mConStr1,
  mConStr2,
  mConStr3,
  mint,
  type NetworkInput,
  networkConfig,
  output,
  referenceInput,
  resolveScriptHash,
  serializeAddressObj,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";
import {
  addressToData,
  type Credential,
  credentialToData,
  nftNameFromRef,
  option,
  outputRefToData,
  slotStart,
} from "@contracts-library/meshjs";

import {
  type Blueprint,
  bundledBlueprint,
  findSettingsUtxo,
  findValidator,
  type GiftCardProvider,
  LANGUAGE_VERSION,
  type SettingsRef,
} from "./contract.js";
import { chainTime, decodeSettings, MAX_FEE_BPS } from "./settings.js";

// Framework-agnostic bindings for the `campaign` validator (an incentives
// vault). Like ./contract.ts, no Node-only dependencies: the merkle tries are
// built in ./entitlements.ts (Node), and arrive here as roots and proofs
// already encoded as Plutus data.

/** Root of an empty merkle-patricia-forestry trie. */
export const EMPTY_ROOT = "00".repeat(32);

/** Highest and lowest number of root rejections a guardian can be given. */
export const MIN_REJECTIONS = 1;
export const MAX_REJECTIONS = 3;

/** How long built transactions stay valid. */
export const TX_TTL_MS = 600_000;

export type Asset = { policyId: string; assetName: string };

export const unitOf = (asset: Asset) => asset.policyId + asset.assetName;

export type PendingRoot = { root: string; claimableAt: number };

/** Off-chain mirror of `VaultDatum` (../on-chain/lib/vault.ak). */
export type VaultDatum = {
  vaultId: string;
  /** Bech32 address. */
  sponsor: string;
  operator: Credential;
  guardian: Credential;
  rejectionsLeft: number;
  asset: Asset;
  qualifying: Asset;
  epochBudget: bigint;
  start: number;
  end: number;
  epochLength: number;
  disputeDelay: number;
  grace: number;
  activeRoot: string;
  pending: PendingRoot | null;
  claimedRoot: string;
  feeBps: number;
  /** Bech32 address. */
  feeAddress: string;
};

export function vaultDatumToData(d: VaultDatum): Data {
  return mConStr0([
    d.vaultId,
    addressToData(d.sponsor),
    credentialToData(d.operator),
    credentialToData(d.guardian),
    d.rejectionsLeft,
    d.asset.policyId,
    d.asset.assetName,
    d.qualifying.policyId,
    d.qualifying.assetName,
    d.epochBudget,
    d.start,
    d.end,
    d.epochLength,
    d.disputeDelay,
    d.grace,
    d.activeRoot,
    option(d.pending, (p) => mConStr0([p.root, p.claimableAt])),
    d.claimedRoot,
    d.feeBps,
    addressToData(d.feeAddress),
  ]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

function field(value: PlutusJson | undefined, what: string): PlutusJson {
  if (value === undefined) throw new Error(`Vault datum is missing ${what}`);
  return value;
}

const bytes = (v: PlutusJson | undefined, what: string) => {
  const b = field(v, what).bytes;
  if (b === undefined) throw new Error(`Vault datum field ${what} is not bytes`);
  return b;
};

const int = (v: PlutusJson | undefined, what: string) => {
  const i = field(v, what).int;
  if (i === undefined) throw new Error(`Vault datum field ${what} is not an integer`);
  return BigInt(i);
};

/** Every JS object has a `constructor` property, so check its type. */
const constr = (v: PlutusJson | undefined) => {
  const c = v?.constructor;
  return typeof c === "number" || typeof c === "bigint" ? Number(c) : null;
};

function decodeCredential(v: PlutusJson | undefined, what: string): Credential {
  const hash = bytes(field(v, what).fields?.[0], what);
  switch (constr(v)) {
    case 0:
      return { kind: "key", hash };
    case 1:
      return { kind: "script", hash };
    default:
      throw new Error(`Vault datum field ${what} is not a credential`);
  }
}

/** Decode a vault UTxO's inline datum (CBOR hex). */
export function decodeVaultDatum(datumCbor: string, networkId: number): VaultDatum {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  if (constr(json) !== 0 || json.fields?.length !== 20) {
    throw new Error("Not a VaultDatum");
  }
  const f = json.fields;
  const address = (v: PlutusJson | undefined) =>
    serializeAddressObj(field(v, "address") as never, networkId);
  const pending =
    constr(f[16]) === 0
      ? (() => {
          const p = field(f[16]!.fields?.[0], "pending");
          return {
            root: bytes(p.fields?.[0], "pending.root"),
            claimableAt: Number(int(p.fields?.[1], "pending.claimable_at")),
          };
        })()
      : null;
  return {
    vaultId: bytes(f[0], "vault_id"),
    sponsor: address(f[1]),
    operator: decodeCredential(f[2], "operator"),
    guardian: decodeCredential(f[3], "guardian"),
    rejectionsLeft: Number(int(f[4], "rejections_left")),
    asset: { policyId: bytes(f[5], "asset_policy"), assetName: bytes(f[6], "asset_name") },
    qualifying: {
      policyId: bytes(f[7], "qualifying_policy"),
      assetName: bytes(f[8], "qualifying_name"),
    },
    epochBudget: int(f[9], "epoch_budget"),
    start: Number(int(f[10], "start")),
    end: Number(int(f[11], "end")),
    epochLength: Number(int(f[12], "epoch_length")),
    disputeDelay: Number(int(f[13], "dispute_delay")),
    grace: Number(int(f[14], "grace")),
    activeRoot: bytes(f[15], "active_root"),
    pending,
    claimedRoot: bytes(f[17], "claimed_root"),
    feeBps: Number(int(f[18], "fee_bps")),
    feeAddress: address(f[19]),
  };
}

// Redeemers, in the constructor order of `VaultMintRedeemer` and
// `VaultSpendRedeemer`.

export const createVaultRedeemer = (
  seed: { txHash: string; outputIndex: number },
  outIx: number,
): Data => mConStr0([outputRefToData(seed), outIx]);
export const burnVaultRedeemer = (): Data => mConStr1([]);
export const fundRedeemer = (amount: bigint): Data => mConStr0([amount]);
export const postRootRedeemer = (root: string): Data => mConStr1([root]);
export const activateRootRedeemer = (): Data => mConStr2([]);
export const rejectRootRedeemer = (): Data => mConStr3([]);

/** A key's claim, with both proofs already encoded as Plutus data. */
export type ClaimInput = {
  key: string;
  entitlement: bigint;
  entitlementProof: Data;
  /** Null for the key's first claim. */
  claimedBefore: bigint | null;
  claimedProof: Data;
};

export const claimRedeemer = (c: ClaimInput, payoutIx: number, feeIx: number): Data =>
  mConStr(4, [
    c.key,
    c.entitlement,
    c.entitlementProof,
    option(c.claimedBefore, (v) => v),
    c.claimedProof,
    payoutIx,
    feeIx,
  ]);
export const reclaimRedeemer = (payoutIx: number): Data => mConStr(5, [payoutIx]);

/** Fee on `amount`, rounded up, as on-chain. */
export const feeFor = (amount: bigint, feeBps: number): bigint =>
  (amount * BigInt(feeBps) + 9_999n) / 10_000n;

/** The compiled `campaign` validator in a blueprint. */
export function getCampaignValidator(blueprint: Blueprint): string {
  return findValidator(blueprint, "campaign.spend");
}

/** Parameters to create a vault. Times are POSIX ms. */
export type CreateVaultParams = {
  asset: Asset;
  amount: bigint;
  qualifying: Asset;
  epochBudget: bigint;
  start: number;
  end: number;
  epochLength: number;
  disputeDelay: number;
  grace: number;
  operator: Credential;
  guardian: Credential;
  rejections: number;
  /** Defaults to the wallet's change address. */
  sponsor?: string;
};

/** Reject parameters the validator would reject, with a clear reason. */
export function assertCreateParams(p: CreateVaultParams): void {
  const fail = (why: string) => {
    throw new Error(`Invalid vault: ${why}`);
  };
  if (p.asset.policyId === "") fail("the reward token must be a native token, not ada");
  if (p.amount <= 0n) fail("amount must be positive");
  if (p.epochBudget <= 0n) fail("epochBudget must be positive");
  if (!(p.start < p.end)) fail("start must be before end");
  if (p.epochLength <= 0) fail("epochLength must be positive");
  if (p.disputeDelay <= 0) fail("disputeDelay must be positive");
  if (!(p.grace > p.disputeDelay)) fail("grace must be longer than disputeDelay");
  if (p.guardian.kind === p.operator.kind && p.guardian.hash === p.operator.hash) {
    fail("the guardian must differ from the operator");
  }
  if (
    !Number.isInteger(p.rejections) ||
    p.rejections < MIN_REJECTIONS ||
    p.rejections > MAX_REJECTIONS
  ) {
    fail(`rejections must be from ${MIN_REJECTIONS} to ${MAX_REJECTIONS}`);
  }
}

export type CampaignInput = {
  provider: GiftCardProvider;
  network: NetworkInput;
  wallet: TxWallet;
  /** The Settings instance read when creating and funding a vault. */
  settings: SettingsRef;
};

/** A vault UTxO and its decoded datum. */
export type Vault = { utxo: UTxO; datum: VaultDatum };

const VAULT = "vault";
const PAYOUT = "payout";
const FEE = "fee";

export class CampaignContract {
  readonly policyId: string;
  readonly address: string;
  private readonly code: string;
  private readonly input: CampaignInput;
  private readonly builder: TxBuilder;
  private readonly networkId: number;

  constructor(input: CampaignInput, blueprint: Blueprint | null = bundledBlueprint) {
    if (blueprint === null) {
      throw new Error(
        "No blueprint was bundled. Build the on-chain component, then the off-chain one.",
      );
    }
    this.input = input;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.networkId = networkConfig(input.network).networkId;
    this.code = applyParamsToScript(getCampaignValidator(blueprint), [
      input.settings.policyId,
      input.settings.tokenName,
    ]);
    this.policyId = resolveScriptHash(this.code, LANGUAGE_VERSION);
    this.address = this.builder.scriptAddress({ code: this.code, version: LANGUAGE_VERSION });
  }

  private get script() {
    return { code: this.code, version: LANGUAGE_VERSION };
  }

  /** The vault holding state token `vaultId`. */
  async findVault(vaultId: string): Promise<Vault> {
    const utxos = await this.input.provider.fetchAddressUTxOs(
      this.address,
      this.policyId + vaultId,
    );
    const utxo = utxos.find((u) => u.output.plutusData !== undefined);
    if (utxo === undefined) throw new Error(`Vault ${vaultId} not found at ${this.address}`);
    return { utxo, datum: decodeVaultDatum(utxo.output.plutusData!, this.networkId) };
  }

  private async settingsUtxo(): Promise<UTxO> {
    const utxo = await findSettingsUtxo(this.input.provider, this.input.settings);
    if (utxo === undefined) {
      throw new Error("Settings UTxO not found. Launch it first (`just settings-init`).");
    }
    return utxo;
  }

  /** Slot-aligned "now" and an upper bound `TX_TTL_MS` later. */
  private async window(now?: number): Promise<{ from: number; until: number }> {
    const time = now ?? (await chainTime(this.input.provider));
    return {
      from: slotStart(this.builder, time),
      until: slotStart(this.builder, time + TX_TTL_MS),
    };
  }

  private continuing(vault: Vault, datum: VaultDatum, delta: bigint) {
    const value: Record<string, bigint> = {};
    for (const { unit, quantity } of vault.utxo.output.amount) {
      value[unit] = (value[unit] ?? 0n) + BigInt(quantity);
    }
    const unit = unitOf(vault.datum.asset);
    value[unit] = (value[unit] ?? 0n) + delta;
    return output({
      label: VAULT,
      address: vault.utxo.output.address,
      value,
      datum: { type: "inline", data: vaultDatumToData(datum) },
    });
  }

  private tagged(label: string, address: string, vault: VaultDatum, amount: bigint) {
    return output({
      label,
      address,
      value: { [unitOf(vault.asset)]: amount },
      datum: { type: "inline", data: vault.vaultId },
    });
  }

  /**
   * Create a vault funded with `amount` of the reward token, copying the fee
   * from Settings. Returns the built, UNSIGNED transaction and the vault id.
   */
  async createVault(p: CreateVaultParams): Promise<{ built: BuiltTx; vaultId: string }> {
    assertCreateParams(p);
    const settingsUtxo = await this.settingsUtxo();
    const { state } = decodeSettings(settingsUtxo.output.plutusData!, this.networkId);
    if (state.paused) throw new Error("The protocol is paused: vaults cannot be created");
    if (state.feeBps > MAX_FEE_BPS) throw new Error("Settings fee is above the maximum");

    const { utxos, changeAddress } = await this.builder.readPayer(this.input.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    const vaultId = nftNameFromRef(seed);
    const datum: VaultDatum = {
      vaultId,
      sponsor: p.sponsor ?? changeAddress,
      operator: p.operator,
      guardian: p.guardian,
      rejectionsLeft: p.rejections,
      asset: p.asset,
      qualifying: p.qualifying,
      epochBudget: p.epochBudget,
      start: p.start,
      end: p.end,
      epochLength: p.epochLength,
      disputeDelay: p.disputeDelay,
      grace: p.grace,
      activeRoot: EMPTY_ROOT,
      pending: null,
      claimedRoot: EMPTY_ROOT,
      feeBps: state.feeBps,
      feeAddress: state.feeAddress,
    };

    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seed }),
        mint.plutus({
          script: this.script,
          redeemer: { data: (tx) => createVaultRedeemer(seed, tx.output(VAULT)) },
          assets: { [vaultId]: 1n },
        }),
        output({
          label: VAULT,
          address: this.address,
          value: { [unitOf(p.asset)]: p.amount, [this.policyId + vaultId]: 1n },
          datum: { type: "inline", data: vaultDatumToData(datum) },
        }),
        referenceInput({ utxo: settingsUtxo }),
      ],
      { payer: this.input.wallet },
    );
    return { built, vaultId };
  }

  /** Add `amount` of the reward token. Anyone may fund; not after `end`. */
  async fund(vaultId: string, amount: bigint, now?: number): Promise<BuiltTx> {
    if (amount <= 0n) throw new Error("amount must be positive");
    const vault = await this.findVault(vaultId);
    const { from, until } = await this.window(now);
    if (until >= vault.datum.end) throw new Error("The vault has ended; it can no longer be funded");
    return this.builder.build(
      [
        spend.plutus({ utxo: vault.utxo, script: this.script, redeemer: { data: fundRedeemer(amount) } }),
        this.continuing(vault, vault.datum, amount),
        referenceInput({ utxo: await this.settingsUtxo() }),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
  }

  /**
   * Post `root` as pending (operator). A pending root that has matured is
   * promoted first; one still in its delay is replaced.
   */
  async postRoot(
    vaultId: string,
    root: string,
    operatorKey: string,
    now?: number,
  ): Promise<{ built: BuiltTx; claimableAt: number }> {
    const vault = await this.findVault(vaultId);
    const d = vault.datum;
    const { from, until } = await this.window(now);
    const claimableAt = until + d.disputeDelay;
    if (claimableAt >= d.end + d.grace) {
      throw new Error("Too late: the root would only become claimable after end + grace");
    }
    let activeRoot = d.activeRoot;
    if (d.pending !== null) {
      if (from >= d.pending.claimableAt) activeRoot = d.pending.root;
      else if (until >= d.pending.claimableAt) {
        throw new Error(
          `The pending root matures at ${new Date(d.pending.claimableAt).toISOString()}; ` +
            "post again after that",
        );
      }
    }
    const posted: VaultDatum = { ...d, activeRoot, pending: { root, claimableAt } };
    const built = await this.builder.build(
      [
        spend.plutus({ utxo: vault.utxo, script: this.script, redeemer: { data: postRootRedeemer(root) } }),
        this.continuing(vault, posted, 0n),
        guard.pubKey({ keyHash: operatorKey }),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
    return { built, claimableAt };
  }

  /** Make a matured pending root active. Anyone may do this. */
  async activateRoot(vaultId: string, now?: number): Promise<BuiltTx> {
    const vault = await this.findVault(vaultId);
    const { pending } = vault.datum;
    if (pending === null) throw new Error("No pending root");
    const { from, until } = await this.window(now);
    if (from < pending.claimableAt) {
      throw new Error(`The root matures at ${new Date(pending.claimableAt).toISOString()}`);
    }
    const activated = { ...vault.datum, activeRoot: pending.root, pending: null };
    return this.builder.build(
      [
        spend.plutus({ utxo: vault.utxo, script: this.script, redeemer: { data: activateRootRedeemer() } }),
        this.continuing(vault, activated, 0n),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
  }

  /** Reject the pending root (guardian), before it matures. */
  async rejectRoot(vaultId: string, guardianKey: string, now?: number): Promise<BuiltTx> {
    const vault = await this.findVault(vaultId);
    const d = vault.datum;
    if (d.pending === null) throw new Error("No pending root");
    if (d.rejectionsLeft <= 0) throw new Error("The guardian has no rejections left");
    const time = now ?? (await chainTime(this.input.provider));
    const from = slotStart(this.builder, time);
    // The whole range must end before the root matures.
    const until = slotStart(this.builder, Math.min(time + TX_TTL_MS, d.pending.claimableAt - 1));
    if (until <= from) throw new Error("The pending root is about to mature; too late to reject");
    const rejected = { ...d, pending: null, rejectionsLeft: d.rejectionsLeft - 1 };
    return this.builder.build(
      [
        spend.plutus({ utxo: vault.utxo, script: this.script, redeemer: { data: rejectRootRedeemer() } }),
        this.continuing(vault, rejected, 0n),
        guard.pubKey({ keyHash: guardianKey }),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
  }

  /**
   * Claim `entitlement − claimedBefore` for `claim.key`, paid to `payTo`,
   * whose payment key must be `claim.key`. `claimedRootAfter` is the claimed
   * trie's root once this claim is recorded (see ./entitlements.ts).
   */
  async claim(
    vaultId: string,
    claim: ClaimInput,
    claimedRootAfter: string,
    payTo: string,
  ): Promise<BuiltTx> {
    if (deserializeAddress(payTo).pubKeyHash !== claim.key) {
      throw new Error("The payout address must belong to the claiming key");
    }
    const vault = await this.findVault(vaultId);
    const d = vault.datum;
    const amount = claim.entitlement - (claim.claimedBefore ?? 0n);
    if (amount <= 0n) throw new Error("Nothing new to claim");
    const fee = feeFor(amount, d.feeBps);
    return this.builder.build(
      [
        spend.plutus({
          utxo: vault.utxo,
          script: this.script,
          redeemer: {
            data: (tx) =>
              claimRedeemer(claim, tx.output(PAYOUT), fee > 0n ? tx.output(FEE) : 0),
          },
        }),
        this.continuing(vault, { ...d, claimedRoot: claimedRootAfter }, -amount),
        this.tagged(PAYOUT, payTo, d, amount - fee),
        fee > 0n && this.tagged(FEE, d.feeAddress, d, fee),
        guard.pubKey({ keyHash: claim.key }),
      ],
      { payer: this.input.wallet },
    );
  }

  /** After `end + grace`, the sponsor takes back the rest and closes the vault. */
  async reclaim(vaultId: string, now?: number): Promise<BuiltTx> {
    const vault = await this.findVault(vaultId);
    const d = vault.datum;
    const { pubKeyHash } = deserializeAddress(d.sponsor);
    if (!pubKeyHash) throw new Error("The sponsor address has no payment key");
    const { from, until } = await this.window(now);
    if (from <= d.end + d.grace) {
      throw new Error(`Reclaim opens after ${new Date(d.end + d.grace).toISOString()}`);
    }
    const remaining = vault.utxo.output.amount
      .filter((a) => a.unit === unitOf(d.asset))
      .reduce((sum, a) => sum + BigInt(a.quantity), 0n);
    return this.builder.build(
      [
        spend.plutus({
          utxo: vault.utxo,
          script: this.script,
          redeemer: { data: (tx) => reclaimRedeemer(remaining > 0n ? tx.output(PAYOUT) : 0) },
        }),
        mint.plutus({
          script: this.script,
          redeemer: { data: burnVaultRedeemer() },
          assets: { [vaultId]: -1n },
        }),
        remaining > 0n && this.tagged(PAYOUT, d.sponsor, d, remaining),
        guard.pubKey({ keyHash: pubKeyHash }),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
  }
}
