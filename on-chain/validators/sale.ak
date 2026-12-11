use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash, blake2b_256}
use aiken/interval.{Finite}
use aiken/merkle_patricia_forestry as mpf
use aiken/primitive/bytearray
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use contracts_library/authorization.{is_authorized}
use contracts_library/dao/utils.{token_name_from_ref}
use fee.{fee_for}
use grant.{GrantDatum}
use helpers
use launch.{
  Allowance, BurnSale, BuyerVesting, Claim, Close, Contribute, CreateSale,
  Receipts, Reclaim, Refund, SaleDatum, SaleMintRedeemer, SaleSpendRedeemer,
  Withdraw, receipt_name, state_token_name_length, succeeded, tokens_for,
}
use payout.{address_is, pays}
use protocol_settings.{BackedParams}
use vault.{encode_amount}

// Token sale at a fixed price with a soft and a hard cap. The creator deposits
// every token the sale can sell; buyers pay a native token and receive receipt
// tokens one-for-one. After the end, if the soft cap was met, receipts are
// burned for sale tokens (directly, or as a vesting grant) and the creator
// takes the proceeds minus the fee. If it was missed, receipts are burned for
// a full refund and the creator takes the sale tokens back.
//
// Settings is read only to create a sale and to contribute. A claim into
// vesting also goes through the vesting script's own creation rules.

validator sale(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  vesting_hash: ScriptHash,
) {
  mint(redeemer: SaleMintRedeemer, own_policy: PolicyId, tx: Transaction) {
    when redeemer is {
      CreateSale { seed, out_ix } ->
        validate_create(
          settings_policy,
          settings_token_name,
          vesting_hash,
          seed,
          out_ix,
          own_policy,
          tx,
        )
      // The spend handler of the sale decides how many receipts may be minted
      // or burned; here only the token name and that sale's presence are
      // checked.
      Receipts { sale_id } -> {
        expect [Pair(name, _)] = assets.tokens(tx.mint, own_policy)
          |> dict.to_pairs
        and {
          name == receipt_name(sale_id),
          list.any(
            tx.inputs,
            fn(input) {
              assets.quantity_of(input.output.value, own_policy, sale_id) == 1
            },
          ),
        }
      }
      // Only state tokens: receipts are burned only through `Receipts`.
      BurnSale ->
        assets.tokens(tx.mint, own_policy)
          |> dict.to_pairs
          |> list.all(
              fn(Pair(name, quantity)) {
                quantity == -1 && bytearray.length(name) == state_token_name_length
              },
            )
    }
  }

  spend(
    datum: Option<SaleDatum>,
    redeemer: SaleSpendRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    expect Some(Input { output: own_output, .. }) = find_input(
      tx.inputs,
      own_ref,
    )
    expect Script(own_policy) = own_output.address.payment_credential
    // Only UTxOs created through `CreateSale` hold a state token.
    expect assets.quantity_of(own_output.value, own_policy, datum.sale_id) == 1
    let own = Sale { datum, output: own_output, policy: own_policy }
    let receipts_minted = assets.quantity_of(
      tx.mint,
      own_policy,
      receipt_name(datum.sale_id),
    )
    let signed_by_creator = is_authorized(
      VerificationKey(datum.creator),
      tx.extra_signatories,
      tx.withdrawals,
    )
    when redeemer is {
      Contribute { amount, allowance } -> {
        let params = protocol_settings.read(
          tx,
          settings_policy,
          settings_token_name,
        )
        expect Finite(lower) = tx.validity_range.lower_bound.bound_type
        expect Finite(upper) = tx.validity_range.upper_bound.bound_type
        let contributed_root = when datum.allowlist_root is {
          None -> datum.contributed_root
          Some(allowlist_root) -> {
            expect Some(allowance) = allowance
            record_allowed(allowlist_root, datum, allowance, amount, tx)
          }
        }
        and {
          !params.pause_protocol,
          amount > 0,
          lower >= datum.start,
          upper < datum.end,
          datum.raised + amount <= datum.hard_cap,
          receipts_minted == amount,
          continues(
            own,
            tx.outputs,
            SaleDatum {
              ..datum,
              raised: datum.raised + amount,
              outstanding: datum.outstanding + amount,
              contributed_root,
            },
            assets.from_asset(datum.pay_policy, datum.pay_name, amount),
          ),
        }
      }
      Claim { amount, beneficiary, grant_ix } -> {
        let owed = tokens_for(datum, amount)
        and {
          ended(datum, tx),
          succeeded(datum),
          amount > 0,
          amount <= datum.outstanding,
          receipts_minted == -amount,
          continues(
            own,
            tx.outputs,
            SaleDatum { ..datum, outstanding: datum.outstanding - amount },
            assets.from_asset(datum.sale_policy, datum.sale_name, -owed),
          ),
          when datum.vesting is {
            Some(schedule) ->
              owed == 0 || creates_buyer_grant(
                vesting_hash,
                datum,
                schedule,
                own_ref,
                beneficiary,
                owed,
                grant_ix,
                tx,
              )
            None -> True
          },
        }
      }
      Refund { amount } -> and {
          ended(datum, tx),
          !succeeded(datum),
          amount > 0,
          amount <= datum.outstanding,
          receipts_minted == -amount,
          continues(
            own,
            tx.outputs,
            SaleDatum { ..datum, outstanding: datum.outstanding - amount },
            assets.from_asset(datum.pay_policy, datum.pay_name, -amount),
          ),
        }
      Withdraw { fee_ix } -> {
        let unsold = tokens_for(datum, datum.hard_cap - datum.raised)
        and {
          ended(datum, tx),
          succeeded(datum),
          !datum.withdrawn,
          signed_by_creator,
          receipts_minted == 0,
          pays(
            tx.outputs,
            fee_ix,
            address_is(datum.fee_address),
            datum.sale_id,
            datum.pay_policy,
            datum.pay_name,
            fee_for(datum.raised, datum.fee_bps),
          ),
          // The proceeds and the unsold tokens leave; what buyers are owed
          // stays.
          continues(
            own,
            tx.outputs,
            SaleDatum { ..datum, withdrawn: True },
            assets.from_asset(datum.pay_policy, datum.pay_name, -datum.raised)
              |> assets.add(datum.sale_policy, datum.sale_name, -unsold),
          ),
        }
      }
      Reclaim -> {
        let held = assets.quantity_of(
          own_output.value,
          datum.sale_policy,
          datum.sale_name,
        )
        and {
          ended(datum, tx),
          !succeeded(datum),
          held > 0,
          signed_by_creator,
          receipts_minted == 0,
          continues(
            own,
            tx.outputs,
            datum,
            assets.from_asset(datum.sale_policy, datum.sale_name, -held),
          ),
        }
      }
      // Burns the state token, so the mint redeemer is `BurnSale`, which
      // cannot touch receipts.
      Close -> and {
          ended(datum, tx),
          datum.outstanding == 0,
          // A successful sale pays its fee through `Withdraw` first.
          !succeeded(datum) || datum.withdrawn,
          signed_by_creator,
          assets.quantity_of(tx.mint, own_policy, datum.sale_id) == -1,
        }
    }
  }

  else(_) {
    fail
  }
}

/// The sale UTxO being spent.
type Sale {
  datum: SaleDatum,
  output: Output,
  policy: PolicyId,
}

fn validate_create(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  vesting_hash: ScriptHash,
  seed: OutputReference,
  out_ix: Int,
  own_policy: PolicyId,
  tx: Transaction,
) -> Bool {
  let params = protocol_settings.read(tx, settings_policy, settings_token_name)
  let sale_id = token_name_from_ref(seed)
  expect Some(_) = find_input(tx.inputs, seed)
  expect Finite(upper) = tx.validity_range.upper_bound.bound_type
  expect [Pair(minted_name, minted_quantity)] = assets.tokens(
    tx.mint,
    own_policy,
  )
    |> dict.to_pairs
  expect  
      Some(Output {
        address,
        value,
        datum: InlineDatum(raw_datum),
        reference_script: None,
      })
    = list.at(tx.outputs, out_ix)
  expect datum: SaleDatum = raw_datum
  let deposit = tokens_for(datum, datum.hard_cap)
  let usable = fn(policy) {
    policy != assets.ada_policy_id && policy != own_policy && policy != vesting_hash
  }
  and {
    !params.pause_protocol,
    minted_name == sale_id,
    minted_quantity == 1,
    address.payment_credential == Script(own_policy),
    datum.sale_id == sale_id,
    usable(datum.sale_policy),
    usable(datum.pay_policy),
    // One balance cannot be both the goods and the payments.
    (datum.sale_policy, datum.sale_name) != (datum.pay_policy, datum.pay_name),
    datum.price_num > 0,
    datum.price_den > 0,
    datum.soft_cap > 0,
    datum.soft_cap <= datum.hard_cap,
    deposit > 0,
    datum.start < datum.end,
    datum.end > upper,
    when datum.vesting is {
      Some(BuyerVesting { cliff, end }) -> and {
          datum.end < end,
          datum.end <= cliff,
          cliff <= end,
        }
      None -> True
    },
    datum.raised == 0,
    datum.outstanding == 0,
    datum.contributed_root == mpf.root(mpf.empty),
    !datum.withdrawn,
    fee.is_frozen_from(datum.fee_bps, datum.fee_address, params),
    assets.match(
      value,
      assets.from_asset(datum.sale_policy, datum.sale_name, deposit)
        |> assets.add(own_policy, sale_id, 1),
      >=,
    ),
  }
}

/// Check the buyer is allowlisted and stays within their cap, and return the
/// contributions root with this payment recorded.
fn record_allowed(
  allowlist_root: ByteArray,
  datum: SaleDatum,
  allowance: launch.Allowance,
  amount: Int,
  tx: Transaction,
) -> ByteArray {
  let Allowance { key, cap, cap_proof, paid_before, paid_proof } = allowance
  expect
    is_authorized(VerificationKey(key), tx.extra_signatories, tx.withdrawals)
  expect
    mpf.from_root(allowlist_root)
      |> mpf.has(key, encode_amount(cap), cap_proof)
  let paid = mpf.from_root(datum.contributed_root)
  when paid_before is {
    None -> {
      expect amount <= cap
      mpf.root(mpf.insert(paid, key, encode_amount(amount), paid_proof))
    }
    Some(before) -> {
      expect before + amount <= cap
      mpf.root(
        mpf.update(
          paid,
          key,
          paid_proof,
          encode_amount(before),
          encode_amount(before + amount),
        ),
      )
    }
  }
}

/// The claim creates a non-cancellable grant of `owed` to `beneficiary`. The
/// grant is named after this sale UTxO, so it cannot serve two claims, and the
/// checked output must hold its state token, without which it could never be
/// spent. The grant's fee is set by the vesting script from Settings.
fn creates_buyer_grant(
  vesting_hash: ScriptHash,
  datum: SaleDatum,
  schedule: launch.BuyerVesting,
  own_ref: OutputReference,
  beneficiary: Address,
  owed: Int,
  grant_ix: Int,
  tx: Transaction,
) -> Bool {
  let grant_id = token_name_from_ref(own_ref)
  expect  
      Some(Output { address: grant_address, value, datum: InlineDatum(raw), .. })
    = list.at(tx.outputs, grant_ix)
  expect grant: GrantDatum = raw
  and {
    grant == GrantDatum {
      grant_id,
      grantor: beneficiary,
      beneficiary,
      asset_policy: datum.sale_policy,
      asset_name: datum.sale_name,
      total: owed,
      claimed: 0,
      start: datum.end,
      cliff: schedule.cliff,
      end: schedule.end,
      cancellable: False,
      fee_bps: grant.fee_bps,
      fee_address: grant.fee_address,
    },
    grant_address == address.from_script(vesting_hash),
    assets.quantity_of(value, vesting_hash, grant_id) == 1,
    assets.quantity_of(value, datum.sale_policy, datum.sale_name) >= owed,
    assets.quantity_of(tx.mint, vesting_hash, grant_id) == 1,
  }
}

fn ended(datum: SaleDatum, tx: Transaction) -> Bool {
  expect Finite(lower) = tx.validity_range.lower_bound.bound_type
  lower >= datum.end
}

/// Exactly one output carries the state token: it sits at the same address,
/// holds `new_datum`, has no reference script, and holds the input's value
/// changed by `delta` (ada may only grow).
fn continues(
  own: Sale,
  outputs: List<Output>,
  new_datum: SaleDatum,
  delta: Assets,
) -> Bool {
  expect [continuing] = list.filter(
    outputs,
    fn(output) {
      assets.quantity_of(output.value, own.policy, own.datum.sale_id) > 0
    },
  )
  and {
    continuing.address == own.output.address,
    continuing.datum == InlineDatum(new_datum),
    continuing.reference_script == None,
    assets.match(continuing.value, assets.merge(own.output.value, delta), >=),
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const sale_hash = #"5a1e5a1e5a1e5a1e5a1e5a1e5a1e5a1e5a1e5a1e5a1e5a1e5a1e5a1e"

const vest_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const goods = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const money = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const creator_key = #"c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0"

const buyer_key = #"b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0"

const opens = 1_000

const closes = 100_000

fn seed() -> OutputReference {
  helpers.mock_output_reference(1)
}

fn own_ref() -> OutputReference {
  helpers.mock_output_reference(2)
}

fn sid() -> AssetName {
  token_name_from_ref(seed())
}

fn gid() -> AssetName {
  token_name_from_ref(own_ref())
}

fn buyer() -> Address {
  address.from_verification_key(buyer_key)
}

/// 3 sale tokens per 2 pay units; 15_000 tokens deposited.
fn base() -> SaleDatum {
  SaleDatum {
    sale_id: sid(),
    creator: creator_key,
    sale_policy: goods,
    sale_name: "GOOD",
    pay_policy: money,
    pay_name: "USD",
    price_num: 3,
    price_den: 2,
    soft_cap: 1_000,
    hard_cap: 10_000,
    start: opens,
    end: closes,
    allowlist_root: None,
    vesting: None,
    fee_bps: helpers.test_fee_bps,
    fee_address: helpers.test_fee_address(),
    raised: 0,
    outstanding: 0,
    contributed_root: mpf.root(mpf.empty),
    withdrawn: False,
  }
}

fn sold(raised: Int) -> SaleDatum {
  SaleDatum { ..base(), raised, outstanding: raised }
}

fn met() -> SaleDatum {
  sold(4_000)
}

fn missed() -> SaleDatum {
  sold(999)
}

fn vested_sale() -> SaleDatum {
  SaleDatum {
    ..met(),
    vesting: Some(BuyerVesting { cliff: closes + 10, end: closes + 100 }),
  }
}

fn holding(datum: SaleDatum, goods_held: Int, money_held: Int) -> Output {
  Output {
    address: address.from_script(sale_hash),
    value: assets.from_lovelace(3_000_000)
      |> assets.add(sale_hash, datum.sale_id, 1)
      |> assets.add(goods, "GOOD", goods_held)
      |> assets.add(money, "USD", money_held),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn before_end() {
  interval.between(opens, closes - 1)
}

fn after_end() {
  interval.after(closes)
}

fn receipts(quantity: Int) -> Assets {
  assets.from_asset(sale_hash, receipt_name(sid()), quantity)
}

fn spending(
  input: Output,
  outputs: List<Output>,
  mint: Assets,
  range,
  signers: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [Input { output_reference: own_ref(), output: input }],
    outputs,
    mint,
    validity_range: range,
    extra_signatories: signers,
  }
}

fn run(datum: SaleDatum, redeemer: SaleSpendRedeemer, tx: Transaction) -> Bool {
  sale.spend(
    helpers.test_settings_policy,
    helpers.test_settings_token_name,
    vest_hash,
    Some(datum),
    redeemer,
    own_ref(),
    tx,
  )
}

// --- create -------------------------------------------------------------------

fn create_tx(datum: SaleDatum, deposit: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [helpers.mock_input(seed())],
    mint: assets.from_asset(sale_hash, sid(), 1),
    outputs: [holding(datum, deposit, 0)],
    validity_range: interval.between(0, closes - 1),
  }
    |> helpers.with_settings(False)
}

fn run_mint(redeemer: SaleMintRedeemer, tx: Transaction) -> Bool {
  sale.mint(
    helpers.test_settings_policy,
    helpers.test_settings_token_name,
    vest_hash,
    redeemer,
    sale_hash,
    tx,
  )
}

fn create(tx: Transaction) -> Bool {
  run_mint(CreateSale { seed: seed(), out_ix: 0 }, tx)
}

fn create_with(datum: SaleDatum) -> Bool {
  create(create_tx(datum, 15_000))
}

test success_create() {
  create_with(base())
}

test success_create_with_vesting() {
  create_with(SaleDatum { ..base(), vesting: vested_sale().vesting })
}

test fail_create_when_paused() fail {
  create(create_tx(base(), 15_000) |> helpers.with_settings(True))
}

test fail_create_without_seed() fail {
  create(
    Transaction {
      ..create_tx(base(), 15_000),
      inputs: [helpers.mock_input(own_ref())],
    },
  )
}

test fail_create_minting_two_state_tokens() fail {
  create(
    Transaction {
      ..create_tx(base(), 15_000),
      mint: assets.from_asset(sale_hash, sid(), 2),
    },
  )
}

test fail_create_minting_receipts_too() fail {
  create(
    Transaction {
      ..create_tx(base(), 15_000),
      mint: assets.add(receipts(5), sale_hash, sid(), 1),
    },
  )
}

test fail_create_underfunded() fail {
  create(create_tx(base(), 14_999))
}

test fail_create_selling_ada() fail {
  create_with(SaleDatum { ..base(), sale_policy: "", sale_name: "" })
}

test fail_create_paid_in_ada() fail {
  create_with(SaleDatum { ..base(), pay_policy: "", pay_name: "" })
}

test fail_create_paid_in_own_receipts() fail {
  create_with(SaleDatum { ..base(), pay_policy: sale_hash })
}

test fail_create_paid_in_the_sale_token() fail {
  create(
    create_tx(
      SaleDatum { ..base(), pay_policy: goods, pay_name: "GOOD" },
      15_000,
    ),
  )
}

test fail_create_with_zero_price() fail {
  create_with(SaleDatum { ..base(), price_num: 0 })
}

test fail_create_with_negative_price() fail {
  create_with(SaleDatum { ..base(), price_num: -3, price_den: -2 })
}

test fail_create_soft_cap_above_hard_cap() fail {
  create_with(SaleDatum { ..base(), soft_cap: 10_001 })
}

test fail_create_with_zero_soft_cap() fail {
  create_with(SaleDatum { ..base(), soft_cap: 0 })
}

test fail_create_start_not_before_end() fail {
  create_with(SaleDatum { ..base(), start: closes })
}

test fail_create_already_ended() fail {
  create(
    Transaction {
      ..create_tx(base(), 15_000),
      validity_range: interval.between(0, closes),
    },
  )
}

test fail_create_vesting_cliff_before_sale_end() fail {
  create_with(
    SaleDatum {
      ..base(),
      vesting: Some(BuyerVesting { cliff: closes - 1, end: closes + 100 }),
    },
  )
}

test fail_create_vesting_cliff_after_vesting_end() fail {
  create_with(
    SaleDatum {
      ..base(),
      vesting: Some(BuyerVesting { cliff: closes + 101, end: closes + 100 }),
    },
  )
}

test fail_create_with_raised() fail {
  create_with(SaleDatum { ..base(), raised: 1 })
}

test fail_create_with_outstanding() fail {
  create_with(SaleDatum { ..base(), outstanding: 1 })
}

test fail_create_with_prefilled_contributions() fail {
  create_with(SaleDatum { ..base(), contributed_root: single(buyer_key, 1) })
}

test fail_create_already_withdrawn() fail {
  create_with(SaleDatum { ..base(), withdrawn: True })
}

test fail_create_choosing_own_fee() fail {
  create_with(SaleDatum { ..base(), fee_bps: 0 })
}

// --- contribute ---------------------------------------------------------------

fn after_paying(datum: SaleDatum, amount: Int) -> SaleDatum {
  SaleDatum {
    ..datum,
    raised: datum.raised + amount,
    outstanding: datum.outstanding + amount,
  }
}

fn pay_tx(datum: SaleDatum, next: SaleDatum, amount: Int) -> Transaction {
  spending(
    holding(datum, 15_000, datum.raised),
    [holding(next, 15_000, datum.raised + amount)],
    receipts(amount),
    before_end(),
    [buyer_key],
  )
    |> helpers.with_settings(False)
}

fn contribute(datum: SaleDatum, amount: Int, tx: Transaction) -> Bool {
  run(datum, Contribute { amount, allowance: None }, tx)
}

test success_contribute() {
  contribute(base(), 500, pay_tx(base(), after_paying(base(), 500), 500))
}

test success_contribute_up_to_hard_cap() {
  let d = sold(9_500)
  contribute(d, 500, pay_tx(d, after_paying(d, 500), 500))
}

test fail_contribute_above_hard_cap() fail {
  let d = sold(9_500)
  contribute(d, 501, pay_tx(d, after_paying(d, 501), 501))
}

test fail_contribute_when_paused() fail {
  contribute(
    base(),
    500,
    pay_tx(base(), after_paying(base(), 500), 500)
      |> helpers.with_settings(True),
  )
}

test fail_contribute_before_start() fail {
  contribute(
    base(),
    500,
    Transaction {
      ..pay_tx(base(), after_paying(base(), 500), 500),
      validity_range: interval.between(opens - 1, closes - 1),
    },
  )
}

test fail_contribute_at_end() fail {
  contribute(
    base(),
    500,
    Transaction {
      ..pay_tx(base(), after_paying(base(), 500), 500),
      validity_range: interval.between(opens, closes),
    },
  )
}

test fail_contribute_nothing() fail {
  contribute(base(), 0, pay_tx(base(), base(), 0))
}

test fail_contribute_minting_extra_receipts() fail {
  contribute(
    base(),
    500,
    Transaction {
      ..pay_tx(base(), after_paying(base(), 500), 500),
      mint: receipts(501),
    },
  )
}

test fail_contribute_without_paying() fail {
  contribute(
    base(),
    500,
    Transaction {
      ..pay_tx(base(), after_paying(base(), 500), 500),
      outputs: [holding(after_paying(base(), 500), 15_000, 0)],
    },
  )
}

test fail_contribute_taking_sale_tokens() fail {
  contribute(
    base(),
    500,
    Transaction {
      ..pay_tx(base(), after_paying(base(), 500), 500),
      outputs: [holding(after_paying(base(), 500), 14_999, 500)],
    },
  )
}

test fail_contribute_changing_price() fail {
  let next = SaleDatum { ..after_paying(base(), 500), price_num: 300 }
  contribute(base(), 500, pay_tx(base(), next, 500))
}

test fail_contribute_not_counting_receipts() fail {
  let next = SaleDatum { ..after_paying(base(), 500), outstanding: 0 }
  contribute(base(), 500, pay_tx(base(), next, 500))
}

test fail_spend_input_without_state_token() fail {
  let tx = pay_tx(base(), after_paying(base(), 500), 500)
  let fake = Output {
    ..holding(base(), 15_000, 0),
    value: assets.from_lovelace(3_000_000) |> assets.add(goods, "GOOD", 15_000),
  }
  contribute(
    base(),
    500,
    Transaction {
      ..tx,
      inputs: [Input { output_reference: own_ref(), output: fake }],
    },
  )
}

// --- allowlist ----------------------------------------------------------------

fn single(key: ByteArray, amount: Int) -> ByteArray {
  mpf.root(mpf.insert(mpf.empty, key, encode_amount(amount), []))
}

fn gated() -> SaleDatum {
  SaleDatum { ..base(), allowlist_root: Some(single(buyer_key, 800)) }
}

fn allowance(cap: Int, paid_before: Option<Int>) -> launch.Allowance {
  Allowance { key: buyer_key, cap, cap_proof: [], paid_before, paid_proof: [] }
}

fn gated_pay(
  datum: SaleDatum,
  amount: Int,
  total: Int,
  a: launch.Allowance,
) -> Bool {
  let next = SaleDatum {
    ..after_paying(datum, amount),
    contributed_root: single(buyer_key, total),
  }
  run(
    datum,
    Contribute { amount, allowance: Some(a) },
    pay_tx(datum, next, amount),
  )
}

fn paid_once() -> SaleDatum {
  SaleDatum {
    ..after_paying(gated(), 500),
    contributed_root: single(buyer_key, 500),
  }
}

test success_allowlisted_first_contribution() {
  gated_pay(gated(), 500, 500, allowance(800, None))
}

test success_allowlisted_up_to_cap() {
  gated_pay(paid_once(), 300, 800, allowance(800, Some(500)))
}

test fail_allowlisted_over_cap() fail {
  gated_pay(gated(), 801, 801, allowance(800, None))
}

test fail_allowlisted_over_cap_across_contributions() fail {
  gated_pay(paid_once(), 301, 801, allowance(800, Some(500)))
}

test fail_allowlist_with_inflated_cap() fail {
  gated_pay(gated(), 900, 900, allowance(900, None))
}

test fail_allowlist_forgetting_earlier_payment() fail {
  gated_pay(paid_once(), 500, 500, allowance(800, None))
}

test fail_allowlist_without_proof() fail {
  contribute(gated(), 500, pay_tx(gated(), after_paying(gated(), 500), 500))
}

test fail_allowlist_without_buyer_signature() fail {
  let next = SaleDatum {
    ..after_paying(gated(), 500),
    contributed_root: single(buyer_key, 500),
  }
  run(
    gated(),
    Contribute { amount: 500, allowance: Some(allowance(800, None)) },
    Transaction { ..pay_tx(gated(), next, 500), extra_signatories: [] },
  )
}

test fail_allowlist_not_recording_payment() fail {
  run(
    gated(),
    Contribute { amount: 500, allowance: Some(allowance(800, None)) },
    pay_tx(gated(), after_paying(gated(), 500), 500),
  )
}

// --- claim --------------------------------------------------------------------

fn burned(datum: SaleDatum, amount: Int) -> SaleDatum {
  SaleDatum { ..datum, outstanding: datum.outstanding - amount }
}

fn claim_tx(datum: SaleDatum, amount: Int, goods_left: Int) -> Transaction {
  spending(
    holding(datum, 15_000, 4_000),
    [holding(burned(datum, amount), goods_left, 4_000)],
    receipts(-amount),
    after_end(),
    [],
  )
}

fn claim(datum: SaleDatum, amount: Int, tx: Transaction) -> Bool {
  run(datum, Claim { amount, beneficiary: buyer(), grant_ix: 1 }, tx)
}

test success_claim() {
  claim(met(), 100, claim_tx(met(), 100, 14_850))
}

test success_claim_rounds_down() {
  // 3 pay units buy 4.5 tokens.
  claim(met(), 3, claim_tx(met(), 3, 14_996))
}

test fail_claim_rounding_up() fail {
  claim(met(), 3, claim_tx(met(), 3, 14_995))
}

test fail_claim_taking_too_much() fail {
  claim(met(), 100, claim_tx(met(), 100, 14_849))
}

test fail_claim_before_end() fail {
  claim(
    met(),
    100,
    Transaction {
      ..claim_tx(met(), 100, 14_850),
      validity_range: interval.after(closes - 1),
    },
  )
}

test fail_claim_when_soft_cap_missed() fail {
  claim(missed(), 100, claim_tx(missed(), 100, 14_850))
}

test fail_claim_without_burning_receipts() fail {
  claim(
    met(),
    100,
    Transaction { ..claim_tx(met(), 100, 14_850), mint: assets.zero },
  )
}

test fail_claim_burning_fewer_receipts() fail {
  claim(
    met(),
    100,
    Transaction { ..claim_tx(met(), 100, 14_850), mint: receipts(-99) },
  )
}

test fail_claim_taking_payments() fail {
  claim(
    met(),
    100,
    Transaction {
      ..claim_tx(met(), 100, 14_850),
      outputs: [holding(burned(met(), 100), 14_850, 3_999)],
    },
  )
}

// --- claim into vesting -------------------------------------------------------

fn expected_grant() -> GrantDatum {
  GrantDatum {
    grant_id: gid(),
    grantor: buyer(),
    beneficiary: buyer(),
    asset_policy: goods,
    asset_name: "GOOD",
    total: 150,
    claimed: 0,
    start: closes,
    cliff: closes + 10,
    end: closes + 100,
    cancellable: False,
    fee_bps: helpers.test_fee_bps,
    fee_address: helpers.test_fee_address(),
  }
}

fn grant_output(grant: GrantDatum) -> Output {
  Output {
    address: address.from_script(vest_hash),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(goods, "GOOD", grant.total)
      |> assets.add(vest_hash, gid(), 1),
    datum: InlineDatum(grant),
    reference_script: None,
  }
}

fn vest_tx(output: Output) -> Transaction {
  spending(
    holding(vested_sale(), 15_000, 4_000),
    [holding(burned(vested_sale(), 100), 14_850, 4_000), output],
    assets.add(receipts(-100), vest_hash, gid(), 1),
    after_end(),
    [],
  )
}

fn vest_claim(tx: Transaction) -> Bool {
  claim(vested_sale(), 100, tx)
}

test success_claim_into_vesting() {
  vest_claim(vest_tx(grant_output(expected_grant())))
}

test fail_vested_claim_paid_directly() fail {
  vest_claim(claim_tx(vested_sale(), 100, 14_850))
}

test fail_vested_claim_with_cancellable_grant() fail {
  vest_claim(
    vest_tx(grant_output(GrantDatum { ..expected_grant(), cancellable: True })),
  )
}

test fail_vested_claim_with_shorter_schedule() fail {
  vest_claim(
    vest_tx(grant_output(GrantDatum { ..expected_grant(), end: closes + 11 })),
  )
}

test fail_vested_claim_with_smaller_grant() fail {
  vest_claim(
    vest_tx(grant_output(GrantDatum { ..expected_grant(), total: 149 })),
  )
}

test fail_vested_claim_grant_outside_vesting_script() fail {
  vest_claim(
    vest_tx(Output { ..grant_output(expected_grant()), address: buyer() }),
  )
}

test fail_vested_claim_grant_without_state_token() fail {
  let output = Output {
    ..grant_output(expected_grant()),
    value: assets.from_lovelace(2_000_000) |> assets.add(goods, "GOOD", 150),
  }
  vest_claim(vest_tx(output))
}

test fail_vested_claim_without_minting_grant() fail {
  vest_claim(
    Transaction {
      ..vest_tx(grant_output(expected_grant())),
      mint: receipts(-100),
    },
  )
}

// --- refund -------------------------------------------------------------------

fn refund_tx(datum: SaleDatum, amount: Int, money_left: Int) -> Transaction {
  spending(
    holding(datum, 15_000, 999),
    [holding(burned(datum, amount), 15_000, money_left)],
    receipts(-amount),
    after_end(),
    [],
  )
}

fn refund(datum: SaleDatum, amount: Int, tx: Transaction) -> Bool {
  run(datum, Refund { amount }, tx)
}

test success_refund_without_settings_or_signature_of_creator() {
  refund(missed(), 100, refund_tx(missed(), 100, 899))
}

test success_refund_after_creator_reclaimed() {
  refund(
    missed(),
    100,
    spending(
      holding(missed(), 0, 999),
      [holding(burned(missed(), 100), 0, 899)],
      receipts(-100),
      after_end(),
      [],
    ),
  )
}

test fail_refund_when_soft_cap_met() fail {
  refund(met(), 100, refund_tx(met(), 100, 899))
}

test fail_refund_before_end() fail {
  refund(
    missed(),
    100,
    Transaction {
      ..refund_tx(missed(), 100, 899),
      validity_range: interval.after(closes - 1),
    },
  )
}

test fail_refund_more_than_burned() fail {
  refund(missed(), 100, refund_tx(missed(), 100, 898))
}

test fail_refund_without_burning() fail {
  refund(
    missed(),
    100,
    Transaction { ..refund_tx(missed(), 100, 899), mint: assets.zero },
  )
}

test fail_refund_taking_sale_tokens() fail {
  refund(
    missed(),
    100,
    Transaction {
      ..refund_tx(missed(), 100, 899),
      outputs: [holding(burned(missed(), 100), 14_999, 899)],
    },
  )
}

// --- withdraw -----------------------------------------------------------------

// 4_000 raised: fee 40, unsold 9_000 tokens, 6_000 stay for buyers.

fn withdrawn(datum: SaleDatum) -> SaleDatum {
  SaleDatum { ..datum, withdrawn: True }
}

fn fee_output(amount: Int, tag: Data) -> Output {
  Output {
    address: helpers.test_fee_address(),
    value: assets.from_lovelace(1_500_000) |> assets.add(money, "USD", amount),
    datum: InlineDatum(tag),
    reference_script: None,
  }
}

fn withdraw_tx(datum: SaleDatum, left: Output, fee: Output) -> Transaction {
  spending(
    holding(datum, 15_000, 4_000),
    [left, fee],
    assets.zero,
    after_end(),
    [creator_key],
  )
}

fn good_withdraw() -> Transaction {
  withdraw_tx(met(), holding(withdrawn(met()), 6_000, 0), fee_output(40, sid()))
}

fn withdraw(datum: SaleDatum, tx: Transaction) -> Bool {
  run(datum, Withdraw { fee_ix: 1 }, tx)
}

test success_withdraw() {
  withdraw(met(), good_withdraw())
}

test fail_withdraw_twice() fail {
  let d = withdrawn(met())
  withdraw(d, withdraw_tx(d, holding(d, 6_000, 0), fee_output(40, sid())))
}

test fail_withdraw_without_creator() fail {
  withdraw(
    met(),
    Transaction { ..good_withdraw(), extra_signatories: [buyer_key] },
  )
}

test fail_withdraw_when_soft_cap_missed() fail {
  withdraw(
    missed(),
    spending(
      holding(missed(), 15_000, 999),
      [holding(withdrawn(missed()), 1_499, 0), fee_output(10, sid())],
      assets.zero,
      after_end(),
      [creator_key],
    ),
  )
}

test fail_withdraw_before_end() fail {
  withdraw(
    met(),
    Transaction {
      ..good_withdraw(),
      validity_range: interval.after(closes - 1),
    },
  )
}

test fail_withdraw_taking_buyer_tokens() fail {
  withdraw(
    met(),
    withdraw_tx(
      met(),
      holding(withdrawn(met()), 5_999, 0),
      fee_output(40, sid()),
    ),
  )
}

test fail_withdraw_underpaying_fee() fail {
  withdraw(
    met(),
    withdraw_tx(
      met(),
      holding(withdrawn(met()), 6_000, 0),
      fee_output(39, sid()),
    ),
  )
}

test fail_withdraw_with_fee_tagged_for_another_sale() fail {
  withdraw(
    met(),
    withdraw_tx(
      met(),
      holding(withdrawn(met()), 6_000, 0),
      fee_output(40, gid()),
    ),
  )
}

test fail_withdraw_not_marking_withdrawn() fail {
  withdraw(
    met(),
    withdraw_tx(met(), holding(met(), 6_000, 0), fee_output(40, sid())),
  )
}

// --- reclaim ------------------------------------------------------------------

fn reclaim_tx(datum: SaleDatum, money_left: Int) -> Transaction {
  spending(
    holding(datum, 15_000, 999),
    [holding(datum, 0, money_left)],
    assets.zero,
    after_end(),
    [creator_key],
  )
}

test success_reclaim() {
  run(missed(), Reclaim, reclaim_tx(missed(), 999))
}

test fail_reclaim_when_soft_cap_met() fail {
  run(met(), Reclaim, reclaim_tx(met(), 999))
}

test fail_reclaim_taking_payments() fail {
  run(missed(), Reclaim, reclaim_tx(missed(), 998))
}

test fail_reclaim_without_creator() fail {
  run(
    missed(),
    Reclaim,
    Transaction { ..reclaim_tx(missed(), 999), extra_signatories: [] },
  )
}

test fail_reclaim_before_end() fail {
  run(
    missed(),
    Reclaim,
    Transaction {
      ..reclaim_tx(missed(), 999),
      validity_range: interval.after(closes - 1),
    },
  )
}

// --- close --------------------------------------------------------------------

fn finished() -> SaleDatum {
  SaleDatum { ..met(), outstanding: 0, withdrawn: True }
}

fn close_tx(datum: SaleDatum) -> Transaction {
  spending(
    holding(datum, 0, 0),
    [],
    assets.from_asset(sale_hash, sid(), -1),
    after_end(),
    [creator_key],
  )
}

test success_close_after_all_claims() {
  run(finished(), Close, close_tx(finished()))
}

test success_close_missed_sale_after_all_refunds() {
  let d = SaleDatum { ..missed(), outstanding: 0 }
  run(d, Close, close_tx(d))
}

test fail_close_with_receipts_outstanding() fail {
  let d = SaleDatum { ..finished(), outstanding: 1 }
  run(d, Close, close_tx(d))
}

test fail_close_successful_sale_before_withdraw() fail {
  let d = SaleDatum { ..finished(), withdrawn: False }
  run(d, Close, close_tx(d))
}

test fail_close_without_creator() fail {
  run(
    finished(),
    Close,
    Transaction { ..close_tx(finished()), extra_signatories: [] },
  )
}

test fail_close_before_end() fail {
  run(
    finished(),
    Close,
    Transaction {
      ..close_tx(finished()),
      validity_range: interval.after(closes - 1),
    },
  )
}

test fail_close_without_burning_state_token() fail {
  run(
    finished(),
    Close,
    Transaction { ..close_tx(finished()), mint: assets.zero },
  )
}

// --- mint rules and double satisfaction ---------------------------------------

fn with_sale_input(mint: Assets) -> Transaction {
  spending(holding(base(), 15_000, 0), [], mint, before_end(), [])
}

test success_receipts_mint_with_sale_spent() {
  run_mint(Receipts { sale_id: sid() }, with_sale_input(receipts(5)))
}

test fail_mint_receipts_without_sale() fail {
  run_mint(
    Receipts { sale_id: sid() },
    Transaction { ..with_sale_input(receipts(5)), inputs: [] },
  )
}

test fail_mint_receipts_under_another_name() fail {
  run_mint(
    Receipts { sale_id: sid() },
    with_sale_input(assets.from_asset(sale_hash, "other", 5)),
  )
}

test fail_burn_sale_burning_receipts() fail {
  run_mint(BurnSale, with_sale_input(receipts(-5)))
}

test fail_burn_sale_minting_state_token() fail {
  run_mint(BurnSale, with_sale_input(assets.from_asset(sale_hash, sid(), 1)))
}

test fail_two_continuing_outputs() fail {
  let next = after_paying(base(), 500)
  let tx = pay_tx(base(), next, 500)
  contribute(
    base(),
    500,
    Transaction {
      ..tx,
      outputs: [holding(next, 15_000, 500), holding(next, 15_000, 500)],
    },
  )
}

test fail_continuing_output_moved() fail {
  let next = after_paying(base(), 500)
  contribute(
    base(),
    500,
    Transaction {
      ..pay_tx(base(), next, 500),
      outputs: [Output { ..holding(next, 15_000, 500), address: buyer() }],
    },
  )
}

// --- encoding -----------------------------------------------------------------

fn sample(extras: Bool) -> SaleDatum {
  SaleDatum {
    ..base(),
    sale_id: #"1111111111111111111111111111111111111111111111111111111111111111",
    allowlist_root: if extras {
      Some(#"abababababababababababababababababababababababababababababababab")
    } else {
      None
    },
    vesting: if extras {
      Some(BuyerVesting { cliff: 100_010, end: 100_100 })
    } else {
      None
    },
    raised: 4_000,
    outstanding: 3_000,
    contributed_root: #"efefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef",
    withdrawn: extras,
  }
}

fn data_hash(datum: SaleDatum) -> ByteArray {
  let data: Data = datum
  blake2b_256(cbor.serialise(data))
}

// The same datums are hashed in off-chain/src/sale.test.ts.
test datums_match_the_off_chain_encoding() {
  and {
    data_hash(sample(True)) == #"201c1b25e7fe44dcdc1902001f09cbf9d2988adf31579f2f74e90a3fb5f5c950",
    data_hash(sample(False)) == #"bdd6ec8b850d2e26a9d79babee72a8b901be05d08cb0c0562a3701b51dc1d328",
  }
}
