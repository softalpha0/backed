import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeAddress,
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
  scriptAddress,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";
import {
  addressToData,
  nftNameFromRef,
  option,
  outputRefToData,
  slotStart,
} from "@contracts-library/meshjs";

import { type Asset, TX_TTL_MS, unitOf } from "./campaign.js";
import {
  type Blueprint,
  bundledBlueprint,
  findSettingsUtxo,
  findValidator,
  type GiftCardProvider,
  LANGUAGE_VERSION,
  type SeedUtxo,
  type SettingsRef,
} from "./contract.js";
import { readDatum } from "./plutus-json.js";
import { chainTime, decodeSettings, MAX_FEE_BPS } from "./settings.js";
import {
  createGrantFromCrowdfundRedeemer,
  type GrantDatum,
  grantDatumToData,
  vestingScript,
} from "./vesting.js";

// Framework-agnostic bindings for the `crowdfund` validator, the deployment
// `registry` it is recognised through, and the vesting grant it finalizes
// into.
//
// The scripts are derived in a fixed order, because each names the one before:
// the registry policy (from its seed), the vesting script (Settings + registry
// policy), the crowdfund script (Settings + vesting hash). The registry UTxO
// then records the crowdfund hash for the vesting validator to read.

/**
 * Everything needed to re-derive the registry: its one-shot seed UTxO.
 * Public chain data, persisted next to the Settings deployment.
 */
export type RegistryDeployment = { seedUtxo: SeedUtxo };

/** Name of the single registry token. */
export const REGISTRY_TOKEN = "";

export type Matching = {
  /** Bech32 address. */
  sponsor: string;
  amount: bigint;
};

/** Off-chain mirror of `CrowdfundDatum` (../on-chain/lib/crowdfunding.ak). */
export type CrowdfundDatum = {
  crowdfundId: string;
  /** Bech32 address. Beneficiary and grantor of the grant. */
  creator: string;
  asset: Asset;
  goal: bigint;
  deadline: number;
  raised: bigint;
  vestCliff: number;
  vestDuration: number;
  matching: Matching | null;
  feeBps: number;
  /** Bech32 address. */
  feeAddress: string;
};

export function crowdfundDatumToData(d: CrowdfundDatum): Data {
  return mConStr0([
    d.crowdfundId,
    addressToData(d.creator),
    d.asset.policyId,
    d.asset.assetName,
    d.goal,
    d.deadline,
    d.raised,
    d.vestCliff,
    d.vestDuration,
    option(d.matching, (m) => mConStr0([addressToData(m.sponsor), m.amount])),
    d.feeBps,
    addressToData(d.feeAddress),
  ]);
}

/** Decode a crowdfund UTxO's inline datum (CBOR hex). */
export function decodeCrowdfundDatum(datumCbor: string, networkId: number): CrowdfundDatum {
  const { fields: f, bytes, int, address, option: opt } = readDatum(
    datumCbor,
    "CrowdfundDatum",
    12,
    networkId,
  );
  const matching = opt(f[9], "matching");
  return {
    crowdfundId: bytes(f[0], "crowdfund_id"),
    creator: address(f[1], "creator"),
    asset: { policyId: bytes(f[2], "asset_policy"), assetName: bytes(f[3], "asset_name") },
    goal: int(f[4], "goal"),
    deadline: Number(int(f[5], "deadline")),
    raised: int(f[6], "raised"),
    vestCliff: Number(int(f[7], "vest_cliff")),
    vestDuration: Number(int(f[8], "vest_duration")),
    matching:
      matching === null
        ? null
        : {
            sponsor: address(matching.fields?.[0], "matching.sponsor"),
            amount: int(matching.fields?.[1], "matching.amount"),
          },
    feeBps: Number(int(f[10], "fee_bps")),
    feeAddress: address(f[11], "fee_address"),
  };
}

/** Receipt token name: the first 28 bytes of the crowdfund id, as on-chain. */
export const receiptName = (crowdfundId: string): string => crowdfundId.slice(0, 56);

/** The matching amount locked in the crowdfund. */
export const matched = (d: CrowdfundDatum): bigint => d.matching?.amount ?? 0n;

/** The grant finalizing `d` must create; `crowdfundRef` is the crowdfund UTxO. */
export function grantFor(d: CrowdfundDatum, crowdfundRef: SeedUtxo): GrantDatum {
  return {
    grantId: nftNameFromRef(crowdfundRef),
    grantor: d.creator,
    beneficiary: d.creator,
    asset: d.asset,
    total: d.raised + matched(d),
    claimed: 0n,
    start: d.deadline,
    cliff: d.deadline + d.vestCliff,
    end: d.deadline + d.vestDuration,
    cancellable: false,
    feeBps: d.feeBps,
    feeAddress: d.feeAddress,
  };
}

// Redeemers, in the constructor order of `CrowdfundMintRedeemer` and
// `CrowdfundSpendRedeemer`.

export const createCrowdfundRedeemer = (seed: SeedUtxo, outIx: number): Data =>
  mConStr0([outputRefToData(seed), outIx]);
export const receiptsRedeemer = (crowdfundId: string): Data => mConStr1([crowdfundId]);
export const burnCrowdfundRedeemer = (): Data => mConStr2([]);
export const contributeRedeemer = (amount: bigint): Data => mConStr0([amount]);
export const matchRedeemer = (sponsor: string, amount: bigint): Data =>
  mConStr1([addressToData(sponsor), amount]);
export const refundRedeemer = (amount: bigint): Data => mConStr2([amount]);
export const returnMatchingRedeemer = (payoutIx: number): Data => mConStr3([payoutIx]);
export const finalizeRedeemer = (grantIx: number): Data => mConStr(4, [grantIx]);
export const closeRedeemer = (): Data => mConStr(5, []);

/** Parameters to open a crowdfund. Times are POSIX ms. */
export type CreateCrowdfundParams = {
  asset: Asset;
  goal: bigint;
  deadline: number;
  /** The grant's cliff and end, measured from the deadline. */
  vestCliff: number;
  vestDuration: number;
  /** Defaults to the wallet's change address. */
  creator?: string;
};

/** Reject parameters the validator would reject, with a clear reason. */
export function assertCrowdfundParams(p: CreateCrowdfundParams): void {
  const fail = (why: string) => {
    throw new Error(`Invalid crowdfund: ${why}`);
  };
  if (p.asset.policyId === "") fail("the asset must be a native token, not ada");
  if (p.goal <= 0n) fail("goal must be positive");
  if (p.vestDuration <= 0) fail("vestDuration must be positive");
  if (p.vestCliff < 0 || p.vestCliff > p.vestDuration) {
    fail("vestCliff must be from 0 to vestDuration");
  }
}

/** The three scripts of a deployment, in derivation order. */
export type CrowdfundScripts = {
  registry: { code: string; policyId: string; address: string };
  vesting: { code: string; hash: string; address: string };
  crowdfund: { code: string; hash: string; address: string };
};

export function crowdfundScripts(
  blueprint: Blueprint,
  settings: SettingsRef,
  registry: RegistryDeployment,
  networkId: number,
): CrowdfundScripts {
  const at = (hash: string) => serializeAddressObj(scriptAddress(hash), networkId);
  const registryCode = applyParamsToScript(findValidator(blueprint, "registry.mint"), [
    outputRefToData(registry.seedUtxo),
  ]);
  const registryPolicy = resolveScriptHash(registryCode, LANGUAGE_VERSION);
  const vesting = vestingScript(blueprint, settings, registryPolicy);
  const crowdfundCode = applyParamsToScript(findValidator(blueprint, "crowdfund.spend"), [
    settings.policyId,
    settings.tokenName,
    vesting.hash,
  ]);
  const crowdfundHash = resolveScriptHash(crowdfundCode, LANGUAGE_VERSION);
  return {
    registry: { code: registryCode, policyId: registryPolicy, address: at(registryPolicy) },
    vesting: { ...vesting, address: at(vesting.hash) },
    crowdfund: { code: crowdfundCode, hash: crowdfundHash, address: at(crowdfundHash) },
  };
}

export type RegistryInput = {
  provider: GiftCardProvider;
  network: NetworkInput;
  wallet: TxWallet;
  settings: SettingsRef;
};

/**
 * Mint the registry token, recording the crowdfund script hash, into the
 * registry's own (never spendable) address. Returns the built, UNSIGNED
 * transaction and the deployment to persist.
 */
export async function launchRegistry(
  input: RegistryInput,
  blueprint: Blueprint | null = bundledBlueprint,
): Promise<{ built: BuiltTx; deployment: RegistryDeployment; scripts: CrowdfundScripts }> {
  if (blueprint === null) throw new Error("No blueprint was bundled.");
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");
  const deployment: RegistryDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
  };
  const scripts = crowdfundScripts(
    blueprint,
    input.settings,
    deployment,
    networkConfig(input.network).networkId,
  );
  const built = await builder.build(
    [
      spend.pubKey({ utxo: seed }),
      mint.plutus({
        script: { code: scripts.registry.code, version: LANGUAGE_VERSION },
        redeemer: { data: (tx) => tx.output(RECORD) },
        assets: { [REGISTRY_TOKEN]: 1n },
      }),
      output({
        label: RECORD,
        address: scripts.registry.address,
        value: { [scripts.registry.policyId + REGISTRY_TOKEN]: 1n },
        datum: { type: "inline", data: scripts.crowdfund.hash },
      }),
    ],
    { payer: input.wallet },
  );
  return { built, deployment, scripts };
}

export type CrowdfundInput = RegistryInput & { registry: RegistryDeployment };

/** A crowdfund UTxO and its decoded datum. */
export type Crowdfund = { utxo: UTxO; datum: CrowdfundDatum };

const RECORD = "registry";
const FUND = "crowdfund";
const GRANT = "grant";
const PAYOUT = "payout";

export class CrowdfundContract {
  readonly scripts: CrowdfundScripts;
  private readonly input: CrowdfundInput;
  private readonly builder: TxBuilder;
  private readonly networkId: number;

  constructor(input: CrowdfundInput, blueprint: Blueprint | null = bundledBlueprint) {
    if (blueprint === null) {
      throw new Error(
        "No blueprint was bundled. Build the on-chain component, then the off-chain one.",
      );
    }
    this.input = input;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.networkId = networkConfig(input.network).networkId;
    this.scripts = crowdfundScripts(blueprint, input.settings, input.registry, this.networkId);
  }

  get policyId(): string {
    return this.scripts.crowdfund.hash;
  }

  get address(): string {
    return this.scripts.crowdfund.address;
  }

  private get script() {
    return { code: this.scripts.crowdfund.code, version: LANGUAGE_VERSION };
  }

  /** The crowdfund holding state token `crowdfundId`. */
  async findCrowdfund(crowdfundId: string): Promise<Crowdfund> {
    const utxos = await this.input.provider.fetchAddressUTxOs(
      this.address,
      this.policyId + crowdfundId,
    );
    const utxo = utxos.find((u) => u.output.plutusData !== undefined);
    if (utxo === undefined) {
      throw new Error(`Crowdfund ${crowdfundId} not found at ${this.address}`);
    }
    return { utxo, datum: decodeCrowdfundDatum(utxo.output.plutusData!, this.networkId) };
  }

  /** The registry UTxO, read by the vesting validator on finalize. */
  async findRegistry(): Promise<UTxO> {
    const { address, policyId } = this.scripts.registry;
    const utxos = await this.input.provider.fetchAddressUTxOs(address, policyId + REGISTRY_TOKEN);
    const utxo = utxos[0];
    if (utxo === undefined) throw new Error("Registry not found. Launch it first (registry-init).");
    return utxo;
  }

  private async settingsUtxo(): Promise<UTxO> {
    const utxo = await findSettingsUtxo(this.input.provider, this.input.settings);
    if (utxo === undefined) {
      throw new Error("Settings UTxO not found. Launch it first (`just settings-init`).");
    }
    return utxo;
  }

  private async window(now?: number): Promise<{ from: number; until: number }> {
    const time = now ?? (await chainTime(this.input.provider));
    return {
      from: slotStart(this.builder, time),
      until: slotStart(this.builder, time + TX_TTL_MS),
    };
  }

  /** A window ending before `deadline`, for contributions and matching. */
  private async beforeDeadline(d: CrowdfundDatum, now?: number) {
    const time = now ?? (await chainTime(this.input.provider));
    const from = slotStart(this.builder, time);
    const until = slotStart(this.builder, Math.min(time + TX_TTL_MS, d.deadline - 1));
    if (until <= from) throw new Error("The crowdfund's deadline has passed");
    return { from, until };
  }

  /** A window starting at or after `deadline`. */
  private async afterDeadline(d: CrowdfundDatum, now?: number) {
    const window = await this.window(now);
    if (window.from < d.deadline) {
      throw new Error(`Opens at the deadline, ${new Date(d.deadline).toISOString()}`);
    }
    return window;
  }

  private continuing(fund: Crowdfund, datum: CrowdfundDatum, delta: bigint) {
    const value: Record<string, bigint> = {};
    for (const { unit, quantity } of fund.utxo.output.amount) {
      value[unit] = (value[unit] ?? 0n) + BigInt(quantity);
    }
    const unit = unitOf(fund.datum.asset);
    value[unit] = (value[unit] ?? 0n) + delta;
    if (value[unit] === 0n) delete value[unit];
    return output({
      label: FUND,
      address: fund.utxo.output.address,
      value,
      datum: { type: "inline", data: crowdfundDatumToData(datum) },
    });
  }

  private spendFund(fund: Crowdfund, redeemer: Data) {
    return spend.plutus({ utxo: fund.utxo, script: this.script, redeemer: { data: redeemer } });
  }

  private receipts(crowdfundId: string, quantity: bigint) {
    return mint.plutus({
      script: this.script,
      redeemer: { data: receiptsRedeemer(crowdfundId) },
      assets: { [receiptName(crowdfundId)]: quantity },
    });
  }

  /**
   * Open a crowdfund, copying the fee from Settings. Returns the built,
   * UNSIGNED transaction and the crowdfund id.
   */
  async create(
    p: CreateCrowdfundParams,
    now?: number,
  ): Promise<{ built: BuiltTx; crowdfundId: string }> {
    assertCrowdfundParams(p);
    const settingsUtxo = await this.settingsUtxo();
    const { state } = decodeSettings(settingsUtxo.output.plutusData!, this.networkId);
    if (state.paused) throw new Error("The protocol is paused: crowdfunds cannot be created");
    if (state.feeBps > MAX_FEE_BPS) throw new Error("Settings fee is above the maximum");
    const { from, until } = await this.window(now);
    if (p.deadline <= until) throw new Error("The deadline must be after the transaction's validity");

    const { utxos, changeAddress } = await this.builder.readPayer(this.input.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    const seedRef = { txHash: seed.txHash, outputIndex: seed.outputIndex };
    const crowdfundId = nftNameFromRef(seedRef);
    const datum: CrowdfundDatum = {
      crowdfundId,
      creator: p.creator ?? changeAddress,
      asset: p.asset,
      goal: p.goal,
      deadline: p.deadline,
      raised: 0n,
      vestCliff: p.vestCliff,
      vestDuration: p.vestDuration,
      matching: null,
      feeBps: state.feeBps,
      feeAddress: state.feeAddress,
    };
    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seed }),
        mint.plutus({
          script: this.script,
          redeemer: { data: (tx) => createCrowdfundRedeemer(seedRef, tx.output(FUND)) },
          assets: { [crowdfundId]: 1n },
        }),
        output({
          label: FUND,
          address: this.address,
          value: { [this.policyId + crowdfundId]: 1n },
          datum: { type: "inline", data: crowdfundDatumToData(datum) },
        }),
        referenceInput({ utxo: settingsUtxo }),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
    return { built, crowdfundId };
  }

  /** Contribute `amount` and receive as many receipts. Before the deadline. */
  async contribute(crowdfundId: string, amount: bigint, now?: number): Promise<BuiltTx> {
    if (amount <= 0n) throw new Error("amount must be positive");
    const fund = await this.findCrowdfund(crowdfundId);
    const d = fund.datum;
    const { from, until } = await this.beforeDeadline(d, now);
    const { changeAddress } = await this.builder.readPayer(this.input.wallet);
    return this.builder.build(
      [
        this.spendFund(fund, contributeRedeemer(amount)),
        this.continuing(fund, { ...d, raised: d.raised + amount }, amount),
        this.receipts(crowdfundId, amount),
        output({
          address: changeAddress,
          value: { [this.policyId + receiptName(crowdfundId)]: amount },
        }),
        referenceInput({ utxo: await this.settingsUtxo() }),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
  }

  /** Lock `amount` of matching funds (wallet = sponsor). Before the deadline. */
  async match(crowdfundId: string, amount: bigint, now?: number): Promise<BuiltTx> {
    if (amount <= 0n) throw new Error("amount must be positive");
    const fund = await this.findCrowdfund(crowdfundId);
    const d = fund.datum;
    if (d.matching !== null) throw new Error("This crowdfund already has matching funds");
    const { from, until } = await this.beforeDeadline(d, now);
    const { changeAddress: sponsor } = await this.builder.readPayer(this.input.wallet);
    const { pubKeyHash } = deserializeAddress(sponsor);
    return this.builder.build(
      [
        this.spendFund(fund, matchRedeemer(sponsor, amount)),
        this.continuing(fund, { ...d, matching: { sponsor, amount } }, amount),
        guard.pubKey({ keyHash: pubKeyHash }),
        referenceInput({ utxo: await this.settingsUtxo() }),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
  }

  /** Burn `amount` receipts for as many tokens back. After a missed deadline. */
  async refund(crowdfundId: string, amount: bigint, now?: number): Promise<BuiltTx> {
    if (amount <= 0n) throw new Error("amount must be positive");
    const fund = await this.findCrowdfund(crowdfundId);
    const d = fund.datum;
    if (d.raised >= d.goal) throw new Error("The goal was met: there are no refunds");
    if (amount > d.raised) throw new Error(`Only ${d.raised} is left to refund`);
    const { from, until } = await this.afterDeadline(d, now);
    return this.builder.build(
      [
        this.spendFund(fund, refundRedeemer(amount)),
        this.continuing(fund, { ...d, raised: d.raised - amount }, -amount),
        this.receipts(crowdfundId, -amount),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
  }

  /** Send the matching back to the sponsor after a missed goal. Anyone may. */
  async returnMatching(crowdfundId: string, now?: number): Promise<BuiltTx> {
    const fund = await this.findCrowdfund(crowdfundId);
    const d = fund.datum;
    if (d.matching === null) throw new Error("No matching funds to return");
    if (d.raised >= d.goal) throw new Error("The goal was met: matching joins the grant");
    const { from, until } = await this.afterDeadline(d, now);
    return this.builder.build(
      [
        spend.plutus({
          utxo: fund.utxo,
          script: this.script,
          redeemer: { data: (tx) => returnMatchingRedeemer(tx.output(PAYOUT)) },
        }),
        this.continuing(fund, { ...d, matching: null }, -d.matching.amount),
        output({
          label: PAYOUT,
          address: d.matching.sponsor,
          value: { [unitOf(d.asset)]: d.matching.amount },
          datum: { type: "inline", data: d.crowdfundId },
        }),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
  }

  /**
   * Turn a successful crowdfund into its vesting grant to the creator. Anyone
   * may. Returns the built transaction and the grant id.
   */
  async finalize(crowdfundId: string, now?: number): Promise<{ built: BuiltTx; grantId: string }> {
    const fund = await this.findCrowdfund(crowdfundId);
    const d = fund.datum;
    if (d.raised < d.goal) throw new Error(`The goal was missed: ${d.raised} of ${d.goal} raised`);
    const { from, until } = await this.afterDeadline(d, now);
    const ref = { txHash: fund.utxo.input.txHash, outputIndex: fund.utxo.input.outputIndex };
    const grant = grantFor(d, ref);
    const vesting = this.scripts.vesting;
    const built = await this.builder.build(
      [
        spend.plutus({
          utxo: fund.utxo,
          script: this.script,
          redeemer: { data: (tx) => finalizeRedeemer(tx.output(GRANT)) },
        }),
        mint.plutus({
          script: this.script,
          redeemer: { data: burnCrowdfundRedeemer() },
          assets: { [crowdfundId]: -1n },
        }),
        mint.plutus({
          script: { code: vesting.code, version: LANGUAGE_VERSION },
          redeemer: { data: (tx) => createGrantFromCrowdfundRedeemer(ref, tx.output(GRANT)) },
          assets: { [grant.grantId]: 1n },
        }),
        output({
          label: GRANT,
          address: vesting.address,
          value: { [unitOf(d.asset)]: grant.total, [vesting.hash + grant.grantId]: 1n },
          datum: { type: "inline", data: grantDatumToData(grant) },
        }),
        referenceInput({ utxo: await this.findRegistry() }),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
    return { built, grantId: grant.grantId };
  }

  /** Close a missed crowdfund once everything is refunded (creator). */
  async close(crowdfundId: string, now?: number): Promise<BuiltTx> {
    const fund = await this.findCrowdfund(crowdfundId);
    const d = fund.datum;
    if (d.raised > 0n) throw new Error(`${d.raised} is still to be refunded`);
    if (d.matching !== null) throw new Error("Return the matching funds first");
    const { pubKeyHash } = deserializeAddress(d.creator);
    if (!pubKeyHash) throw new Error("The creator address has no payment key");
    const { from, until } = await this.afterDeadline(d, now);
    return this.builder.build(
      [
        this.spendFund(fund, closeRedeemer()),
        mint.plutus({
          script: this.script,
          redeemer: { data: burnCrowdfundRedeemer() },
          assets: { [crowdfundId]: -1n },
        }),
        guard.pubKey({ keyHash: pubKeyHash }),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
  }
}
