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
  minCoin,
  mint,
  networkConfig,
  output,
  type OutputParams,
  referenceInput,
  resolveScriptHash,
  scriptAddress,
  serializeAddressObj,
  spend,
  TxBuilder,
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

import { type Asset, EMPTY_ROOT, feeFor, TX_TTL_MS, unitOf } from "./campaign.js";
import {
  type Blueprint,
  bundledBlueprint,
  findSettingsUtxo,
  findValidator,
  LANGUAGE_VERSION,
  type SettingsRef,
} from "./contract.js";
import { type CrowdfundInput, crowdfundScripts } from "./crowdfund.js";
import { constr, readDatum } from "./plutus-json.js";
import { chainTime, decodeSettings, MAX_FEE_BPS } from "./settings.js";
import { type GrantDatum, grantDatumToData } from "./vesting.js";

// Framework-agnostic bindings for the `sale` validator (token launches). A
// claim from a vesting sale mints a grant under the deployed vesting script,
// which is derived from the Settings and registry deployments.

/** Off-chain mirror of `SaleDatum` (../on-chain/lib/launch.ak). */
export type SaleDatum = {
  saleId: string;
  /** Payment key hash. */
  creator: string;
  saleAsset: Asset;
  payAsset: Asset;
  /** A pay unit buys `priceNum / priceDen` sale tokens. */
  priceNum: bigint;
  priceDen: bigint;
  softCap: bigint;
  hardCap: bigint;
  start: number;
  end: number;
  allowlistRoot: string | null;
  vesting: { cliff: number; end: number } | null;
  feeBps: number;
  /** Bech32 address. */
  feeAddress: string;
  raised: bigint;
  outstanding: bigint;
  contributedRoot: string;
  withdrawn: boolean;
};

export function saleDatumToData(d: SaleDatum): Data {
  return mConStr0([
    d.saleId,
    d.creator,
    d.saleAsset.policyId,
    d.saleAsset.assetName,
    d.payAsset.policyId,
    d.payAsset.assetName,
    d.priceNum,
    d.priceDen,
    d.softCap,
    d.hardCap,
    d.start,
    d.end,
    option(d.allowlistRoot, (root) => root),
    option(d.vesting, (v) => mConStr0([v.cliff, v.end])),
    d.feeBps,
    addressToData(d.feeAddress),
    d.raised,
    d.outstanding,
    d.contributedRoot,
    d.withdrawn ? mConStr1([]) : mConStr0([]),
  ]);
}

/** Decode a sale UTxO's inline datum (CBOR hex). */
export function decodeSaleDatum(datumCbor: string, networkId: number): SaleDatum {
  const { fields: f, bytes, int, address, option: opt } = readDatum(
    datumCbor,
    "SaleDatum",
    20,
    networkId,
  );
  const allowlist = opt(f[12], "allowlist_root");
  const vesting = opt(f[13], "vesting");
  return {
    saleId: bytes(f[0], "sale_id"),
    creator: bytes(f[1], "creator"),
    saleAsset: { policyId: bytes(f[2], "sale_policy"), assetName: bytes(f[3], "sale_name") },
    payAsset: { policyId: bytes(f[4], "pay_policy"), assetName: bytes(f[5], "pay_name") },
    priceNum: int(f[6], "price_num"),
    priceDen: int(f[7], "price_den"),
    softCap: int(f[8], "soft_cap"),
    hardCap: int(f[9], "hard_cap"),
    start: Number(int(f[10], "start")),
    end: Number(int(f[11], "end")),
    allowlistRoot: allowlist === null ? null : bytes(allowlist, "allowlist_root"),
    vesting:
      vesting === null
        ? null
        : {
            cliff: Number(int(vesting.fields?.[0], "vesting.cliff")),
            end: Number(int(vesting.fields?.[1], "vesting.end")),
          },
    feeBps: Number(int(f[14], "fee_bps")),
    feeAddress: address(f[15], "fee_address"),
    raised: int(f[16], "raised"),
    outstanding: int(f[17], "outstanding"),
    contributedRoot: bytes(f[18], "contributed_root"),
    withdrawn: constr(f[19]) === 1,
  };
}

/** Receipt token name: the first 28 bytes of the sale id, as on-chain. */
export const saleReceiptName = (saleId: string): string => saleId.slice(0, 56);

/** Sale tokens bought by `pay` units, rounded down, as on-chain. */
export const tokensFor = (
  d: Pick<SaleDatum, "priceNum" | "priceDen">,
  pay: bigint,
): bigint => (pay * d.priceNum) / d.priceDen;

export const saleSucceeded = (d: SaleDatum): boolean => d.raised >= d.softCap;

/** An allowlisted buyer's proofs (see ./sale-allowlist.ts). */
export type Allowance = {
  key: string;
  cap: bigint;
  capProof: Data;
  paidBefore: bigint | null;
  paidProof: Data;
};

// Redeemers, in the constructor order of `SaleMintRedeemer` and
// `SaleSpendRedeemer`.

export const createSaleRedeemer = (
  seed: { txHash: string; outputIndex: number },
  outIx: number,
): Data => mConStr0([outputRefToData(seed), outIx]);
export const saleReceiptsRedeemer = (saleId: string): Data => mConStr1([saleId]);
export const burnSaleRedeemer = (): Data => mConStr2([]);

export const saleContributeRedeemer = (amount: bigint, allowance: Allowance | null): Data =>
  mConStr0([
    amount,
    option(allowance, (a) =>
      mConStr0([
        a.key,
        a.cap,
        a.capProof,
        option(a.paidBefore, (paid) => paid),
        a.paidProof,
      ]),
    ),
  ]);
export const saleClaimRedeemer = (amount: bigint, beneficiary: string, grantIx: number): Data =>
  mConStr1([amount, addressToData(beneficiary), grantIx]);
export const saleRefundRedeemer = (amount: bigint): Data => mConStr2([amount]);
export const saleWithdrawRedeemer = (feeIx: number): Data => mConStr3([feeIx]);
export const saleReclaimRedeemer = (): Data => mConStr(4, []);
export const saleCloseRedeemer = (): Data => mConStr(5, []);

/** Parameters to open a sale. Times are POSIX ms. */
export type CreateSaleParams = {
  saleAsset: Asset;
  payAsset: Asset;
  priceNum: bigint;
  priceDen: bigint;
  softCap: bigint;
  hardCap: bigint;
  start: number;
  end: number;
  allowlistRoot: string | null;
  vesting: { cliff: number; end: number } | null;
};

/** Reject parameters the validator would reject, with a clear reason. */
export function assertSaleParams(p: CreateSaleParams): void {
  const fail = (why: string) => {
    throw new Error(`Invalid sale: ${why}`);
  };
  if (p.saleAsset.policyId === "" || p.payAsset.policyId === "") {
    fail("both assets must be native tokens, not ada");
  }
  if (unitOf(p.saleAsset) === unitOf(p.payAsset)) fail("the two assets must differ");
  if (p.priceNum <= 0n || p.priceDen <= 0n) fail("the price must be positive");
  if (p.softCap <= 0n || p.softCap > p.hardCap) fail("need 0 < softCap <= hardCap");
  if (tokensFor(p, p.hardCap) <= 0n) fail("the hard cap buys no tokens");
  if (p.start >= p.end) fail("start must be before end");
  if (p.vesting !== null) {
    const { cliff, end } = p.vesting;
    if (!(p.end <= cliff && cliff <= end && p.end < end)) {
      fail("need sale end <= vesting cliff <= vesting end, after the sale");
    }
  }
}

/** The `sale` validator bound to a Settings instance and the vesting script. */
export function saleScript(
  blueprint: Blueprint,
  settings: SettingsRef,
  vestingHash: string,
  networkId: number,
): { code: string; hash: string; address: string } {
  const code = applyParamsToScript(findValidator(blueprint, "sale.spend"), [
    settings.policyId,
    settings.tokenName,
    vestingHash,
  ]);
  const hash = resolveScriptHash(code, LANGUAGE_VERSION);
  return { code, hash, address: serializeAddressObj(scriptAddress(hash), networkId) };
}

/** A sale UTxO and its decoded datum. */
export type Sale = { utxo: UTxO; datum: SaleDatum };

/**
 * Ada locked with a new sale. Its UTxO needs more as it takes in payments, and
 * the buffer covers that without asking each buyer to add some.
 */
export const SALE_LOVELACE = 5_000_000n;

const SALE = "sale";
const GRANT = "grant";
const FEE = "fee";

export class SaleContract {
  readonly script: { code: string; hash: string; address: string };
  private readonly vesting: { code: string; hash: string; address: string };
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
    this.vesting = crowdfundScripts(blueprint, input.settings, input.registry, this.networkId).vesting;
    this.script = saleScript(blueprint, input.settings, this.vesting.hash, this.networkId);
  }

  get policyId(): string {
    return this.script.hash;
  }

  private get plutus() {
    return { code: this.script.code, version: LANGUAGE_VERSION };
  }

  /** The sale holding state token `saleId`. */
  async findSale(saleId: string): Promise<Sale> {
    const utxos = await this.input.provider.fetchAddressUTxOs(
      this.script.address,
      this.policyId + saleId,
    );
    const utxo = utxos.find((u) => u.output.plutusData !== undefined);
    if (utxo === undefined) throw new Error(`Sale ${saleId} not found at ${this.script.address}`);
    return { utxo, datum: decodeSaleDatum(utxo.output.plutusData!, this.networkId) };
  }

  /** Every sale on chain, newest end first. */
  async listSales(): Promise<Sale[]> {
    const utxos = await this.input.provider.fetchAddressUTxOs(this.script.address);
    const sales: Sale[] = [];
    for (const utxo of utxos) {
      if (utxo.output.plutusData === undefined) continue;
      // Anyone can send anything to the address: only a UTxO whose datum names
      // a state token it holds is a sale.
      let datum: SaleDatum;
      try {
        datum = decodeSaleDatum(utxo.output.plutusData, this.networkId);
      } catch {
        continue;
      }
      if (utxo.output.amount.some((a) => a.unit === this.policyId + datum.saleId)) {
        sales.push({ utxo, datum });
      }
    }
    return sales.sort((a, b) => b.datum.end - a.datum.end);
  }

  private async settingsUtxo(): Promise<UTxO> {
    const utxo = await findSettingsUtxo(this.input.provider, this.input.settings);
    if (utxo === undefined) {
      throw new Error("Settings UTxO not found. Launch it first (`just settings-init`).");
    }
    return utxo;
  }

  private async openSettings() {
    const utxo = await this.settingsUtxo();
    const { state } = decodeSettings(utxo.output.plutusData!, this.networkId);
    if (state.paused) throw new Error("The protocol is paused");
    if (state.feeBps > MAX_FEE_BPS) throw new Error("Settings fee is above the maximum");
    return { utxo, state };
  }

  private async window(now?: number): Promise<{ from: number; until: number }> {
    const time = now ?? (await chainTime(this.input.provider));
    return {
      from: slotStart(this.builder, time),
      until: slotStart(this.builder, time + TX_TTL_MS),
    };
  }

  private async afterEnd(d: SaleDatum, now?: number) {
    const window = await this.window(now);
    if (window.from < d.end) {
      throw new Error(`Opens when the sale ends, ${new Date(d.end).toISOString()}`);
    }
    return window;
  }

  /**
   * An output holding at least `floor` lovelace, and more if the ledger's
   * minimum for its size is higher. The wallet pays any difference.
   */
  private async scriptOutput(
    params: Omit<OutputParams, "value">,
    assets: Record<string, bigint>,
    floor: bigint,
  ) {
    const { coinsPerUtxoSize } = await this.input.provider.fetchProtocolParameters(Number.NaN); // latest
    const min = minCoin(output({ ...params, value: assets }), { coinsPerUtxoSize });
    return output({ ...params, value: { ...assets, lovelace: min > floor ? min : floor } });
  }

  /** The sale's next UTxO: never less ada than before, topped up as needed. */
  private continuing(sale: Sale, datum: SaleDatum, deltas: [Asset, bigint][]) {
    const value: Record<string, bigint> = {};
    for (const { unit, quantity } of sale.utxo.output.amount) {
      value[unit] = (value[unit] ?? 0n) + BigInt(quantity);
    }
    for (const [asset, delta] of deltas) {
      const unit = unitOf(asset);
      value[unit] = (value[unit] ?? 0n) + delta;
      if (value[unit] === 0n) delete value[unit];
    }
    const { lovelace = 0n, ...assets } = value;
    return this.scriptOutput(
      {
        label: SALE,
        address: sale.utxo.output.address,
        datum: { type: "inline", data: saleDatumToData(datum) },
      },
      assets,
      lovelace,
    );
  }

  private spendSale(sale: Sale, redeemer: Data) {
    return spend.plutus({ utxo: sale.utxo, script: this.plutus, redeemer: { data: redeemer } });
  }

  private receipts(saleId: string, quantity: bigint) {
    return mint.plutus({
      script: this.plutus,
      redeemer: { data: saleReceiptsRedeemer(saleId) },
      assets: { [saleReceiptName(saleId)]: quantity },
    });
  }

  private async creatorGuard(d: SaleDatum) {
    const { changeAddress } = await this.builder.readPayer(this.input.wallet);
    if (deserializeAddress(changeAddress).pubKeyHash !== d.creator) {
      throw new Error("Only the sale's creator can do this");
    }
    return guard.pubKey({ keyHash: d.creator });
  }

  /** Open a sale (wallet = creator), depositing every token it can sell. */
  async create(p: CreateSaleParams, now?: number): Promise<{ built: BuiltTx; saleId: string }> {
    assertSaleParams(p);
    const settings = await this.openSettings();
    const { from, until } = await this.window(now);
    if (p.end <= until) throw new Error("The end must be after the transaction's validity");

    const { utxos, changeAddress } = await this.builder.readPayer(this.input.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    const seedRef = { txHash: seed.txHash, outputIndex: seed.outputIndex };
    const saleId = nftNameFromRef(seedRef);
    const datum: SaleDatum = {
      ...p,
      saleId,
      creator: deserializeAddress(changeAddress).pubKeyHash,
      feeBps: settings.state.feeBps,
      feeAddress: settings.state.feeAddress,
      raised: 0n,
      outstanding: 0n,
      contributedRoot: EMPTY_ROOT,
      withdrawn: false,
    };
    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seed }),
        mint.plutus({
          script: this.plutus,
          redeemer: { data: (tx) => createSaleRedeemer(seedRef, tx.output(SALE)) },
          assets: { [saleId]: 1n },
        }),
        await this.scriptOutput(
          {
            label: SALE,
            address: this.script.address,
            datum: { type: "inline", data: saleDatumToData(datum) },
          },
          { [this.policyId + saleId]: 1n, [unitOf(p.saleAsset)]: tokensFor(p, p.hardCap) },
          SALE_LOVELACE,
        ),
        referenceInput({ utxo: settings.utxo }),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
    return { built, saleId };
  }

  /**
   * Pay `amount` and receive as many receipts. An allowlisted sale also needs
   * the buyer's proofs and the contributions root after this payment.
   */
  async contribute(
    saleId: string,
    amount: bigint,
    allowed: { allowance: Allowance; contributedRootAfter: string } | null,
    now?: number,
  ): Promise<BuiltTx> {
    if (amount <= 0n) throw new Error("amount must be positive");
    const sale = await this.findSale(saleId);
    const d = sale.datum;
    if (d.raised + amount > d.hardCap) {
      throw new Error(`Only ${d.hardCap - d.raised} is left before the hard cap`);
    }
    if (d.allowlistRoot !== null && allowed === null) {
      throw new Error("This sale has an allowlist");
    }
    const time = now ?? (await chainTime(this.input.provider));
    const from = slotStart(this.builder, time);
    const until = slotStart(this.builder, Math.min(time + TX_TTL_MS, d.end - 1));
    if (from < d.start) throw new Error("The sale has not started");
    if (until <= from) throw new Error("The sale has ended");
    const settings = await this.openSettings();
    const { changeAddress } = await this.builder.readPayer(this.input.wallet);
    const allowance = d.allowlistRoot === null ? null : allowed!.allowance;
    return this.builder.build(
      [
        this.spendSale(sale, saleContributeRedeemer(amount, allowance)),
        await this.continuing(
          sale,
          {
            ...d,
            raised: d.raised + amount,
            outstanding: d.outstanding + amount,
            contributedRoot:
              d.allowlistRoot === null ? d.contributedRoot : allowed!.contributedRootAfter,
          },
          [[d.payAsset, amount]],
        ),
        this.receipts(saleId, amount),
        output({
          address: changeAddress,
          value: { [this.policyId + saleReceiptName(saleId)]: amount },
        }),
        ...(allowance === null ? [] : [guard.pubKey({ keyHash: allowance.key })]),
        referenceInput({ utxo: settings.utxo }),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
  }

  /**
   * Burn `amount` receipts of a successful sale. The tokens go to the wallet,
   * or, if the sale vests, into a grant to the wallet; creating a grant is
   * refused while the protocol is paused.
   */
  async claim(saleId: string, amount: bigint, now?: number): Promise<BuiltTx> {
    const sale = await this.findSale(saleId);
    const d = sale.datum;
    if (!saleSucceeded(d)) throw new Error("The soft cap was missed: use refund");
    if (amount <= 0n || amount > d.outstanding) throw new Error("Invalid amount");
    const { from, until } = await this.afterEnd(d, now);
    const { changeAddress } = await this.builder.readPayer(this.input.wallet);
    const owed = tokensFor(d, amount);
    const next = await this.continuing(sale, { ...d, outstanding: d.outstanding - amount }, [
      [d.saleAsset, -owed],
    ]);
    if (d.vesting === null || owed === 0n) {
      return this.builder.build(
        [
          this.spendSale(sale, saleClaimRedeemer(amount, changeAddress, 0)),
          next,
          this.receipts(saleId, -amount),
          validity({ from, until }),
        ],
        { payer: this.input.wallet },
      );
    }
    const settings = await this.openSettings();
    const ref = { txHash: sale.utxo.input.txHash, outputIndex: sale.utxo.input.outputIndex };
    const grant: GrantDatum = {
      grantId: nftNameFromRef(ref),
      grantor: changeAddress,
      beneficiary: changeAddress,
      asset: d.saleAsset,
      total: owed,
      claimed: 0n,
      start: d.end,
      cliff: d.vesting.cliff,
      end: d.vesting.end,
      cancellable: false,
      feeBps: settings.state.feeBps,
      feeAddress: settings.state.feeAddress,
    };
    return this.builder.build(
      [
        spend.plutus({
          utxo: sale.utxo,
          script: this.plutus,
          redeemer: { data: (tx) => saleClaimRedeemer(amount, changeAddress, tx.output(GRANT)) },
        }),
        next,
        this.receipts(saleId, -amount),
        mint.plutus({
          script: { code: this.vesting.code, version: LANGUAGE_VERSION },
          // `CreateGrant`, seeded by the sale UTxO.
          redeemer: { data: (tx) => mConStr0([outputRefToData(ref), tx.output(GRANT)]) },
          assets: { [grant.grantId]: 1n },
        }),
        output({
          label: GRANT,
          address: this.vesting.address,
          value: { [unitOf(d.saleAsset)]: owed, [this.vesting.hash + grant.grantId]: 1n },
          datum: { type: "inline", data: grantDatumToData(grant) },
        }),
        referenceInput({ utxo: settings.utxo }),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
  }

  /** Burn `amount` receipts of a missed sale for the payment back. */
  async refund(saleId: string, amount: bigint, now?: number): Promise<BuiltTx> {
    const sale = await this.findSale(saleId);
    const d = sale.datum;
    if (saleSucceeded(d)) throw new Error("The soft cap was met: use claim");
    if (amount <= 0n || amount > d.outstanding) throw new Error("Invalid amount");
    const { from, until } = await this.afterEnd(d, now);
    return this.builder.build(
      [
        this.spendSale(sale, saleRefundRedeemer(amount)),
        await this.continuing(sale, { ...d, outstanding: d.outstanding - amount }, [
          [d.payAsset, -amount],
        ]),
        this.receipts(saleId, -amount),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
  }

  /** Take the proceeds and the unsold tokens of a successful sale (creator). */
  async withdraw(saleId: string, now?: number): Promise<BuiltTx> {
    const sale = await this.findSale(saleId);
    const d = sale.datum;
    if (!saleSucceeded(d)) throw new Error("The soft cap was missed: use reclaim");
    if (d.withdrawn) throw new Error("Already withdrawn");
    const { from, until } = await this.afterEnd(d, now);
    const fee = feeFor(d.raised, d.feeBps);
    const unsold = tokensFor(d, d.hardCap - d.raised);
    return this.builder.build(
      [
        spend.plutus({
          utxo: sale.utxo,
          script: this.plutus,
          redeemer: { data: (tx) => saleWithdrawRedeemer(fee > 0n ? tx.output(FEE) : 0) },
        }),
        await this.continuing(sale, { ...d, withdrawn: true }, [
          [d.payAsset, -d.raised],
          [d.saleAsset, -unsold],
        ]),
        ...(fee > 0n
          ? [
              output({
                label: FEE,
                address: d.feeAddress,
                value: { [unitOf(d.payAsset)]: fee },
                datum: { type: "inline", data: d.saleId },
              }),
            ]
          : []),
        await this.creatorGuard(d),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
  }

  /** Take back the sale tokens of a missed sale (creator). */
  async reclaim(saleId: string, now?: number): Promise<BuiltTx> {
    const sale = await this.findSale(saleId);
    const d = sale.datum;
    if (saleSucceeded(d)) throw new Error("The soft cap was met: use withdraw");
    const unit = unitOf(d.saleAsset);
    const held = sale.utxo.output.amount
      .filter((a) => a.unit === unit)
      .reduce((sum, a) => sum + BigInt(a.quantity), 0n);
    if (held === 0n) throw new Error("Already reclaimed");
    const { from, until } = await this.afterEnd(d, now);
    return this.builder.build(
      [
        this.spendSale(sale, saleReclaimRedeemer()),
        await this.continuing(sale, d, [[d.saleAsset, -held]]),
        await this.creatorGuard(d),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
  }

  /** Close a sale once every receipt is burned (creator). */
  async close(saleId: string, now?: number): Promise<BuiltTx> {
    const sale = await this.findSale(saleId);
    const d = sale.datum;
    if (d.outstanding > 0n) throw new Error(`${d.outstanding} receipts are still outstanding`);
    if (saleSucceeded(d) && !d.withdrawn) throw new Error("Withdraw first");
    const { from, until } = await this.afterEnd(d, now);
    return this.builder.build(
      [
        this.spendSale(sale, saleCloseRedeemer()),
        mint.plutus({
          script: this.plutus,
          redeemer: { data: burnSaleRedeemer() },
          assets: { [saleId]: -1n },
        }),
        await this.creatorGuard(d),
        validity({ from, until }),
      ],
      { payer: this.input.wallet },
    );
  }
}
