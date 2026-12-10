use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/interval.{Finite}
use cardano/address.{Address, Script}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Spend, Transaction, find_input,
  placeholder,
}
use contracts_library/authorization.{is_authorized}
use crowdfunding.{
  Close, Contribute, CrowdfundSpendRedeemer, Finalize, registered_crowdfund,
}
use fee.{fee_for, max_fee_bps}
use grant.{
  BurnGrant, CancelGrant, Claim, CreateGrant, CreateGrantFromCrowdfund,
  GrantDatum, GrantMintRedeemer, GrantSpendRedeemer, grant_id_from_seed, vested,
}
use helpers
use payout.{address_is, distinct_outputs, pays}
use protocol_settings.{BackedParams}

// Linear vesting with a cliff, a protocol fee and an optional cancel.
//
// One script does both jobs: its mint handler creates and burns the per-grant
// state token (policy id = this script's hash), and its spend handler guards
// the locked tokens. Settings is read only when a grant is created directly;
// a grant created by finalizing a crowdfund takes its fee from the crowdfund,
// and claim and cancel depend on the grant's own datum alone, so no admin
// action can block funds that are already locked.

validator vesting(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  registry_policy: PolicyId,
) {
  mint(redeemer: GrantMintRedeemer, own_policy: PolicyId, tx: Transaction) {
    when redeemer is {
      CreateGrant { seed, out_ix } ->
        validate_create(
          settings_policy,
          settings_token_name,
          seed,
          out_ix,
          own_policy,
          tx,
        )
      CreateGrantFromCrowdfund { seed, out_ix } ->
        validate_create_from_crowdfund(
          registry_policy,
          seed,
          out_ix,
          own_policy,
          tx,
        )
      // Which grant may be burned, and when, is decided by the spend handler
      // of the UTxO holding the token.
      BurnGrant ->
        assets.tokens(tx.mint, own_policy)
          |> dict.values
          |> list.all(fn(quantity) { quantity == -1 })
    }
  }

  spend(
    datum: Option<GrantDatum>,
    redeemer: GrantSpendRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    expect Some(Input { output: own_output, .. }) = find_input(
      tx.inputs,
      own_ref,
    )
    expect Script(own_policy) = own_output.address.payment_credential
    // Only UTxOs created through `CreateGrant` hold a state token.
    expect assets.quantity_of(own_output.value, own_policy, datum.grant_id) == 1
    when redeemer is {
      Claim { amount, payout_ix, fee_ix } ->
        validate_claim(
          datum,
          own_output,
          own_policy,
          amount,
          payout_ix,
          fee_ix,
          tx,
        )
      CancelGrant { payout_ix, refund_ix, fee_ix } ->
        validate_cancel(datum, own_policy, payout_ix, refund_ix, fee_ix, tx)
    }
  }

  else(_) {
    fail
  }
}

fn validate_create(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  seed: OutputReference,
  out_ix: Int,
  own_policy: PolicyId,
  tx: Transaction,
) -> Bool {
  let params = protocol_settings.read(tx, settings_policy, settings_token_name)
  expect Some(_) = find_input(tx.inputs, seed)
  and {
    !params.pause_protocol,
    creates_grant(
      seed,
      out_ix,
      own_policy,
      tx,
      fn(datum) { fee.is_frozen_from(datum.fee_bps, datum.fee_address, params) },
    ),
  }
}

fn validate_create_from_crowdfund(
  registry_policy: PolicyId,
  seed: OutputReference,
  out_ix: Int,
  own_policy: PolicyId,
  tx: Transaction,
) -> Bool {
  let crowdfund_hash = registered_crowdfund(
    tx.reference_inputs,
    registry_policy,
  )
  expect Some(Input { output: crowdfund_utxo, .. }) = find_input(
    tx.inputs,
    seed,
  )
  // Only a crowdfund being finalized creates a grant this way, never one being
  // contributed to or closed in the same transaction.
  expect Some(raw_redeemer) = pairs.get_first(tx.redeemers, Spend(seed))
  expect Finalize { .. }: CrowdfundSpendRedeemer = raw_redeemer
  and {
    crowdfund_utxo.address.payment_credential == Script(crowdfund_hash),
    creates_grant(
      seed,
      out_ix,
      own_policy,
      tx,
      fn(datum) { datum.fee_bps >= 0 && datum.fee_bps <= max_fee_bps },
    ),
  }
}

/// The checks every new grant needs: one state token named after `seed`, and
/// a well-formed grant at `out_ix` holding exactly its total. `fee_ok` decides
/// where the fee may come from.
fn creates_grant(
  seed: OutputReference,
  out_ix: Int,
  own_policy: PolicyId,
  tx: Transaction,
  fee_ok: fn(GrantDatum) -> Bool,
) -> Bool {
  let grant_id = grant_id_from_seed(seed)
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
  expect datum: GrantDatum = raw_datum
  let locked = assets.from_asset(
    datum.asset_policy,
    datum.asset_name,
    datum.total,
  )
    |> assets.add(own_policy, grant_id, 1)
  and {
    minted_name == grant_id,
    minted_quantity == 1,
    address.payment_credential == Script(own_policy),
    datum.grant_id == grant_id,
    datum.claimed == 0,
    datum.total > 0,
    datum.start < datum.end,
    datum.start <= datum.cliff,
    datum.cliff <= datum.end,
    // Ada is not supported as the vested asset, and a grant cannot vest
    // another grant's state token.
    datum.asset_policy != assets.ada_policy_id,
    datum.asset_policy != own_policy,
    fee_ok(datum),
    // Exactly the scheduled total and the state token, plus any ada.
    assets.match(value, locked, >=),
  }
}

fn validate_claim(
  datum: GrantDatum,
  own_output: Output,
  own_policy: PolicyId,
  amount: Int,
  payout_ix: Int,
  fee_ix: Int,
  tx: Transaction,
) -> Bool {
  // The lower bound is never after the time the transaction is included, so
  // nothing is released early.
  expect Finite(now) = tx.validity_range.lower_bound.bound_type
  let new_claimed = datum.claimed + amount
  let fee = fee_for(amount, datum.fee_bps)
  let payout = amount - fee
  and {
    is_authorized(
      datum.beneficiary.payment_credential,
      tx.extra_signatories,
      tx.withdrawals,
    ),
    amount > 0,
    new_claimed <= vested(datum, now),
    distinct_outputs([(payout_ix, payout), (fee_ix, fee)]),
    pays_asset(tx.outputs, payout_ix, datum.beneficiary, datum, payout),
    pays_asset(tx.outputs, fee_ix, datum.fee_address, datum, fee),
    if new_claimed == datum.total {
      burns_state_token(tx, own_policy, datum)
    } else {
      continues(tx.outputs, own_output, own_policy, datum, new_claimed, amount)
    },
  }
}

fn validate_cancel(
  datum: GrantDatum,
  own_policy: PolicyId,
  payout_ix: Int,
  refund_ix: Int,
  fee_ix: Int,
  tx: Transaction,
) -> Bool {
  // The upper bound is never before the time the transaction is included, so
  // the grantor cannot backdate the cancel to pay the beneficiary less.
  expect Finite(now) = tx.validity_range.upper_bound.bound_type
  let vested_now = vested(datum, now)
  let owed = vested_now - datum.claimed
  let fee = fee_for(owed, datum.fee_bps)
  let payout = owed - fee
  let refund = datum.total - vested_now
  and {
    datum.cancellable,
    is_authorized(
      datum.grantor.payment_credential,
      tx.extra_signatories,
      tx.withdrawals,
    ),
    owed >= 0,
    distinct_outputs([(payout_ix, payout), (fee_ix, fee), (refund_ix, refund)]),
    pays_asset(tx.outputs, payout_ix, datum.beneficiary, datum, payout),
    pays_asset(tx.outputs, fee_ix, datum.fee_address, datum, fee),
    pays_asset(tx.outputs, refund_ix, datum.grantor, datum, refund),
    burns_state_token(tx, own_policy, datum),
  }
}

/// The output at `ix` pays at least `amount` of the grant's asset to `to`,
/// tagged with the grant's id.
fn pays_asset(
  outputs: List<Output>,
  ix: Int,
  to: Address,
  datum: GrantDatum,
  amount: Int,
) -> Bool {
  pays(
    outputs,
    ix,
    address_is(to),
    datum.grant_id,
    datum.asset_policy,
    datum.asset_name,
    amount,
  )
}

fn burns_state_token(
  tx: Transaction,
  own_policy: PolicyId,
  datum: GrantDatum,
) -> Bool {
  assets.quantity_of(tx.mint, own_policy, datum.grant_id) == -1
}

/// Exactly one output carries the state token: it sits at the same address,
/// keeps the datum except for `claimed`, and holds the input's value minus the
/// claimed `amount`.
fn continues(
  outputs: List<Output>,
  own_output: Output,
  own_policy: PolicyId,
  datum: GrantDatum,
  new_claimed: Int,
  amount: Int,
) -> Bool {
  expect [continuing] = list.filter(
    outputs,
    fn(output) {
      assets.quantity_of(output.value, own_policy, datum.grant_id) > 0
    },
  )
  let remaining = assets.add(
    own_output.value,
    datum.asset_policy,
    datum.asset_name,
    -amount,
  )
  and {
    continuing.address == own_output.address,
    continuing.datum == InlineDatum(
      GrantDatum { ..datum, claimed: new_claimed },
    ),
    continuing.reference_script == None,
    assets.match(continuing.value, remaining, >=),
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const vesting_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const token_policy = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const token_name = "USDM"

const grantor_key = #"a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0"

const beneficiary_key =
  #"b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0"

const total = 1_000_000

// Schedule: start 1_000, cliff 3_000, end 11_000 (10 s of linear release).
const start = 1_000

const cliff = 3_000

const end = 11_000

fn seed() -> OutputReference {
  helpers.mock_output_reference(1)
}

fn own_ref() -> OutputReference {
  helpers.mock_output_reference(2)
}

fn gid() -> AssetName {
  grant_id_from_seed(seed())
}

fn grantor() -> Address {
  address.from_verification_key(grantor_key)
}

fn beneficiary() -> Address {
  address.from_verification_key(beneficiary_key)
}

fn script_address() -> Address {
  address.from_script(vesting_hash)
}

fn base_datum() -> GrantDatum {
  GrantDatum {
    grant_id: gid(),
    grantor: grantor(),
    beneficiary: beneficiary(),
    asset_policy: token_policy,
    asset_name: token_name,
    total,
    claimed: 0,
    start,
    cliff,
    end,
    cancellable: True,
    fee_bps: helpers.test_fee_bps,
    fee_address: helpers.test_fee_address(),
  }
}

fn grant_value(datum: GrantDatum, amount: Int) -> Assets {
  assets.from_lovelace(2_000_000)
    |> assets.add(datum.asset_policy, datum.asset_name, amount)
    |> assets.add(vesting_hash, datum.grant_id, 1)
}

fn grant_output(datum: GrantDatum) -> Output {
  Output {
    address: script_address(),
    value: grant_value(datum, datum.total - datum.claimed),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn payment(to: Address, amount: Int, tag: Data) -> Output {
  Output {
    address: to,
    value: assets.from_lovelace(1_500_000)
      |> assets.add(token_policy, token_name, amount),
    datum: InlineDatum(tag),
    reference_script: None,
  }
}

// --- create -------------------------------------------------------------------

fn create_tx(datum: GrantDatum) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [helpers.mock_input(seed())],
    mint: assets.from_asset(vesting_hash, gid(), 1),
    outputs: [grant_output(datum)],
  }
    |> helpers.with_settings(False)
}

fn run_create(tx: Transaction) -> Bool {
  vesting.mint(
    helpers.test_settings_policy,
    helpers.test_settings_token_name,
    helpers.test_registry_policy,
    CreateGrant { seed: seed(), out_ix: 0 },
    vesting_hash,
    tx,
  )
}

test success_create_grant() {
  run_create(create_tx(base_datum()))
}

test success_create_without_cliff() {
  run_create(create_tx(GrantDatum { ..base_datum(), cliff: start }))
}

test fail_create_without_spending_seed() fail {
  run_create(
    Transaction {
      ..create_tx(base_datum()),
      inputs: [helpers.mock_input(helpers.mock_output_reference(7))],
    },
  )
}

test fail_create_with_wrong_token_name() fail {
  run_create(
    Transaction {
      ..create_tx(base_datum()),
      mint: assets.from_asset(vesting_hash, "other", 1),
    },
  )
}

test fail_create_minting_two_state_tokens() fail {
  run_create(
    Transaction {
      ..create_tx(base_datum()),
      mint: assets.from_asset(vesting_hash, gid(), 2),
    },
  )
}

test fail_create_minting_an_extra_token_name() fail {
  run_create(
    Transaction {
      ..create_tx(base_datum()),
      mint: assets.from_asset(vesting_hash, gid(), 1)
        |> assets.add(vesting_hash, "extra", 1),
    },
  )
}

test fail_create_when_paused() fail {
  run_create(create_tx(base_datum()) |> helpers.with_settings(True))
}

test fail_create_without_settings_reference() fail {
  run_create(Transaction { ..create_tx(base_datum()), reference_inputs: [] })
}

test fail_create_with_ada_as_asset() fail {
  run_create(
    create_tx(GrantDatum { ..base_datum(), asset_policy: #"", asset_name: #"" }),
  )
}

test fail_create_vesting_a_state_token() fail {
  run_create(
    create_tx(GrantDatum { ..base_datum(), asset_policy: vesting_hash }),
  )
}

test fail_create_with_fee_below_settings() fail {
  run_create(create_tx(GrantDatum { ..base_datum(), fee_bps: 0 }))
}

test fail_create_with_fee_address_not_from_settings() fail {
  run_create(create_tx(GrantDatum { ..base_datum(), fee_address: grantor() }))
}

test fail_create_with_fee_above_max() fail {
  let params = BackedParams {
    ..helpers.test_params(False),
    fee_bps: max_fee_bps + 1,
  }
  run_create(
    Transaction {
      ..create_tx(GrantDatum { ..base_datum(), fee_bps: max_fee_bps + 1 }),
      reference_inputs: [helpers.mock_settings_input_with(params)],
    },
  )
}

test fail_create_with_negative_fee() fail {
  let params = BackedParams { ..helpers.test_params(False), fee_bps: -1 }
  run_create(
    Transaction {
      ..create_tx(GrantDatum { ..base_datum(), fee_bps: -1 }),
      reference_inputs: [helpers.mock_settings_input_with(params)],
    },
  )
}

test fail_create_with_claimed_already_set() fail {
  let datum = GrantDatum { ..base_datum(), claimed: 1 }
  run_create(
    Transaction {
      ..create_tx(datum),
      outputs: [
        Output { ..grant_output(datum), value: grant_value(datum, total) },
      ],
    },
  )
}

test fail_create_with_zero_total() fail {
  run_create(create_tx(GrantDatum { ..base_datum(), total: 0 }))
}

test fail_create_with_end_not_after_start() fail {
  run_create(create_tx(GrantDatum { ..base_datum(), end: start, cliff: start }))
}

test fail_create_with_cliff_before_start() fail {
  run_create(create_tx(GrantDatum { ..base_datum(), cliff: start - 1 }))
}

test fail_create_with_cliff_after_end() fail {
  run_create(create_tx(GrantDatum { ..base_datum(), cliff: end + 1 }))
}

test fail_create_locking_less_than_total() fail {
  let datum = base_datum()
  run_create(
    Transaction {
      ..create_tx(datum),
      outputs: [
        Output { ..grant_output(datum), value: grant_value(datum, total - 1) },
      ],
    },
  )
}

test fail_create_with_unscheduled_tokens() fail {
  let datum = base_datum()
  run_create(
    Transaction {
      ..create_tx(datum),
      outputs: [
        Output {
          ..grant_output(datum),
          value: grant_value(datum, total)
            |> assets.add(token_policy, "junk", 1),
        },
      ],
    },
  )
}

test fail_create_output_not_at_script() fail {
  let datum = base_datum()
  run_create(
    Transaction {
      ..create_tx(datum),
      outputs: [Output { ..grant_output(datum), address: grantor() }],
    },
  )
}

test fail_create_with_reference_script() fail {
  let datum = base_datum()
  run_create(
    Transaction {
      ..create_tx(datum),
      outputs: [Output { ..grant_output(datum), reference_script: Some(#"00") }],
    },
  )
}

test fail_create_with_grant_id_not_from_seed() fail {
  // The right token is minted and locked; only the datum names another id.
  let datum = base_datum()
  run_create(
    Transaction {
      ..create_tx(datum),
      outputs: [
        Output {
          ..grant_output(datum),
          datum: InlineDatum(GrantDatum { ..datum, grant_id: "forged" }),
        },
      ],
    },
  )
}

test fail_burn_redeemer_minting_a_token() fail {
  vesting.mint(
    helpers.test_settings_policy,
    helpers.test_settings_token_name,
    helpers.test_registry_policy,
    BurnGrant,
    vesting_hash,
    Transaction {
      ..placeholder,
      mint: assets.from_asset(vesting_hash, gid(), 1),
    },
  )
}

// --- create from a crowdfund ---------------------------------------------------

fn crowdfund_input(script: ByteArray) -> Input {
  Input {
    output_reference: seed(),
    output: Output {
      address: address.from_script(script),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(token_policy, token_name, total),
      datum: InlineDatum(Void),
      reference_script: None,
    },
  }
}

fn finalize_redeemer() -> Data {
  let redeemer: Data = Finalize { grant_ix: 0 }
  redeemer
}

/// Finalizing the registered crowdfund at `seed()` into the grant `datum`.
fn from_crowdfund_tx(datum: GrantDatum) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [crowdfund_input(helpers.test_crowdfund_hash)],
    reference_inputs: [helpers.mock_registry_input(helpers.test_crowdfund_hash)],
    mint: assets.from_asset(vesting_hash, gid(), 1),
    outputs: [grant_output(datum)],
    redeemers: [Pair(Spend(seed()), finalize_redeemer())],
  }
}

fn run_from_crowdfund(tx: Transaction) -> Bool {
  vesting.mint(
    helpers.test_settings_policy,
    helpers.test_settings_token_name,
    helpers.test_registry_policy,
    CreateGrantFromCrowdfund { seed: seed(), out_ix: 0 },
    vesting_hash,
    tx,
  )
}

fn non_cancellable() -> GrantDatum {
  GrantDatum { ..base_datum(), cancellable: False }
}

test success_create_grant_from_crowdfund() {
  run_from_crowdfund(from_crowdfund_tx(non_cancellable()))
}

test success_create_grant_from_crowdfund_while_paused() {
  run_from_crowdfund(
    from_crowdfund_tx(non_cancellable())
      |> helpers.with_settings(True)
      |> fn(tx) {
          Transaction {
            ..tx,
            reference_inputs: [
              helpers.mock_registry_input(helpers.test_crowdfund_hash),
              ..tx.reference_inputs
            ],
          }
        },
  )
}

// The crowdfund froze its fee when it was created; a later Settings change
// must not stop it from finalizing.
test success_create_grant_from_crowdfund_with_fee_no_longer_in_settings() {
  run_from_crowdfund(
    from_crowdfund_tx(GrantDatum { ..non_cancellable(), fee_bps: 0 }),
  )
}

test fail_grant_from_crowdfund_without_registry() fail {
  run_from_crowdfund(
    Transaction { ..from_crowdfund_tx(non_cancellable()), reference_inputs: [] },
  )
}

test fail_grant_from_fake_crowdfund() fail {
  run_from_crowdfund(
    Transaction {
      ..from_crowdfund_tx(non_cancellable()),
      inputs: [
        crowdfund_input(
          #"0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f",
        ),
      ],
    },
  )
}

test fail_grant_from_crowdfund_registered_for_another_script() fail {
  run_from_crowdfund(
    Transaction {
      ..from_crowdfund_tx(non_cancellable()),
      reference_inputs: [helpers.mock_registry_input(vesting_hash)],
    },
  )
}

test fail_grant_from_crowdfund_without_spending_it() fail {
  run_from_crowdfund(
    Transaction {
      ..from_crowdfund_tx(non_cancellable()),
      inputs: [helpers.mock_input(helpers.mock_output_reference(7))],
    },
  )
}

test fail_grant_from_crowdfund_on_contribute() fail {
  let contribute: Data = Contribute { amount: 1 }
  run_from_crowdfund(
    Transaction {
      ..from_crowdfund_tx(non_cancellable()),
      redeemers: [Pair(Spend(seed()), contribute)],
    },
  )
}

test fail_grant_from_crowdfund_on_close() fail {
  let close: Data = Close
  run_from_crowdfund(
    Transaction {
      ..from_crowdfund_tx(non_cancellable()),
      redeemers: [Pair(Spend(seed()), close)],
    },
  )
}

test fail_grant_from_crowdfund_with_fee_above_max() fail {
  run_from_crowdfund(
    from_crowdfund_tx(
      GrantDatum { ..non_cancellable(), fee_bps: max_fee_bps + 1 },
    ),
  )
}

test fail_grant_from_crowdfund_with_negative_fee() fail {
  run_from_crowdfund(
    from_crowdfund_tx(GrantDatum { ..non_cancellable(), fee_bps: -1 }),
  )
}

test fail_grant_from_crowdfund_with_wrong_token_name() fail {
  run_from_crowdfund(
    Transaction {
      ..from_crowdfund_tx(non_cancellable()),
      mint: assets.from_asset(vesting_hash, "other", 1),
    },
  )
}

test fail_grant_from_crowdfund_with_zero_total() fail {
  run_from_crowdfund(
    from_crowdfund_tx(GrantDatum { ..non_cancellable(), total: 0 }),
  )
}

// --- claim --------------------------------------------------------------------

// At now = 6_000, half of the schedule has elapsed: 500_000 vested.
const half_vested = 500_000

fn grant_input(datum: GrantDatum) -> Input {
  Input { output_reference: own_ref(), output: grant_output(datum) }
}

/// A claim of `amount` at `now`: continuing output at 0 (unless it empties the
/// grant), then the payout at 1 and the fee at 2.
fn claim_tx(datum: GrantDatum, amount: Int, now: Int) -> Transaction {
  let new_claimed = datum.claimed + amount
  let fee = fee_for(amount, datum.fee_bps)
  let pay = [
    payment(datum.beneficiary, amount - fee, datum.grant_id),
    payment(datum.fee_address, fee, datum.grant_id),
  ]
  let outputs = if new_claimed == datum.total {
    pay
  } else {
    [grant_output(GrantDatum { ..datum, claimed: new_claimed }), ..pay]
  }
  Transaction {
    ..placeholder,
    inputs: [grant_input(datum)],
    outputs,
    mint: if new_claimed == datum.total {
      assets.from_asset(vesting_hash, datum.grant_id, -1)
    } else {
      assets.zero
    },
    validity_range: interval.after(now),
    extra_signatories: [beneficiary_key],
  }
}

fn run_claim(datum: GrantDatum, amount: Int, tx: Transaction) -> Bool {
  let new_claimed = datum.claimed + amount
  let (payout_ix, fee_ix) = if new_claimed == datum.total {
    (0, 1)
  } else {
    (1, 2)
  }
  vesting.spend(
    helpers.test_settings_policy,
    helpers.test_settings_token_name,
    helpers.test_registry_policy,
    Some(datum),
    Claim { amount, payout_ix, fee_ix },
    own_ref(),
    tx,
  )
}

fn with_outputs(tx: Transaction, outputs: List<Output>) -> Transaction {
  Transaction { ..tx, outputs }
}

test success_claim_vested_half() {
  let datum = base_datum()
  run_claim(datum, half_vested, claim_tx(datum, half_vested, 6_000))
}

test success_claim_less_than_vested() {
  let datum = base_datum()
  run_claim(datum, 1_000, claim_tx(datum, 1_000, 6_000))
}

test success_claim_second_tranche() {
  let datum = GrantDatum { ..base_datum(), claimed: half_vested }
  run_claim(datum, 250_000, claim_tx(datum, 250_000, 8_500))
}

test success_final_claim_burns_state_token() {
  let datum = GrantDatum { ..base_datum(), claimed: half_vested }
  run_claim(
    datum,
    total - half_vested,
    claim_tx(datum, total - half_vested, end),
  )
}

test success_claim_while_paused() {
  let datum = base_datum()
  run_claim(
    datum,
    half_vested,
    claim_tx(datum, half_vested, 6_000) |> helpers.with_settings(True),
  )
}

test success_claim_with_zero_fee_needs_no_fee_output() {
  let datum = GrantDatum { ..base_datum(), fee_bps: 0 }
  let tx = claim_tx(datum, half_vested, 6_000)
  expect [continuing, payout, _fee] = tx.outputs
  run_claim(datum, half_vested, tx |> with_outputs([continuing, payout]))
}

test fail_claim_before_cliff() fail {
  let datum = base_datum()
  run_claim(datum, 1, claim_tx(datum, 1, cliff - 1))
}

test fail_claim_more_than_vested() fail {
  let datum = base_datum()
  run_claim(datum, half_vested + 1, claim_tx(datum, half_vested + 1, 6_000))
}

test fail_claim_already_claimed_amount_again() fail {
  let datum = GrantDatum { ..base_datum(), claimed: half_vested }
  run_claim(datum, 1, claim_tx(datum, 1, 6_000))
}

test fail_claim_zero_amount() fail {
  let datum = base_datum()
  run_claim(datum, 0, claim_tx(datum, 0, 6_000))
}

test fail_claim_negative_amount() fail {
  let datum = GrantDatum { ..base_datum(), claimed: half_vested }
  run_claim(datum, -1, claim_tx(datum, -1, 6_000))
}

test fail_claim_without_beneficiary_signature() fail {
  let datum = base_datum()
  run_claim(
    datum,
    half_vested,
    Transaction {
      ..claim_tx(datum, half_vested, 6_000),
      extra_signatories: [grantor_key],
    },
  )
}

test fail_claim_without_lower_bound() fail {
  let datum = base_datum()
  run_claim(
    datum,
    half_vested,
    Transaction {
      ..claim_tx(datum, half_vested, 6_000),
      validity_range: interval.before(6_000),
    },
  )
}

test fail_claim_payout_to_wrong_address() fail {
  let datum = base_datum()
  let tx = claim_tx(datum, half_vested, 6_000)
  expect [continuing, _payout, fee] = tx.outputs
  let stolen = payment(grantor(), half_vested - 5_000, datum.grant_id)
  run_claim(datum, half_vested, tx |> with_outputs([continuing, stolen, fee]))
}

test fail_claim_payout_too_small() fail {
  let datum = base_datum()
  let tx = claim_tx(datum, half_vested, 6_000)
  expect [continuing, _payout, fee] = tx.outputs
  let short = payment(beneficiary(), half_vested - 5_001, datum.grant_id)
  run_claim(datum, half_vested, tx |> with_outputs([continuing, short, fee]))
}

test fail_claim_payout_without_grant_tag() fail {
  let datum = base_datum()
  let tx = claim_tx(datum, half_vested, 6_000)
  expect [continuing, payout, fee] = tx.outputs
  let untagged = Output { ..payout, datum: transaction.NoDatum }
  run_claim(datum, half_vested, tx |> with_outputs([continuing, untagged, fee]))
}

test fail_claim_payout_tagged_for_another_grant() fail {
  let datum = base_datum()
  let tx = claim_tx(datum, half_vested, 6_000)
  expect [continuing, _payout, fee] = tx.outputs
  let other = payment(beneficiary(), half_vested - 5_000, "another grant")
  run_claim(datum, half_vested, tx |> with_outputs([continuing, other, fee]))
}

test fail_claim_fee_too_small() fail {
  let datum = base_datum()
  let tx = claim_tx(datum, half_vested, 6_000)
  expect [continuing, payout, _fee] = tx.outputs
  let short = payment(datum.fee_address, 4_999, datum.grant_id)
  run_claim(datum, half_vested, tx |> with_outputs([continuing, payout, short]))
}

test fail_claim_fee_to_wrong_address() fail {
  let datum = base_datum()
  let tx = claim_tx(datum, half_vested, 6_000)
  expect [continuing, payout, _fee] = tx.outputs
  let wrong = payment(beneficiary(), 5_000, datum.grant_id)
  run_claim(datum, half_vested, tx |> with_outputs([continuing, payout, wrong]))
}

test fail_claim_without_fee_output() fail {
  let datum = base_datum()
  let tx = claim_tx(datum, half_vested, 6_000)
  expect [continuing, payout, _fee] = tx.outputs
  run_claim(datum, half_vested, tx |> with_outputs([continuing, payout]))
}

test fail_claim_payout_and_fee_share_one_output() fail {
  // The beneficiary is also the fee address: one output must not count twice.
  let datum = GrantDatum { ..base_datum(), fee_address: beneficiary() }
  let tx = claim_tx(datum, half_vested, 6_000)
  expect [continuing, payout, _fee] = tx.outputs
  vesting.spend(
    helpers.test_settings_policy,
    helpers.test_settings_token_name,
    helpers.test_registry_policy,
    Some(datum),
    Claim { amount: half_vested, payout_ix: 1, fee_ix: 1 },
    own_ref(),
    tx |> with_outputs([continuing, payout]),
  )
}

test fail_claim_without_continuing_output() fail {
  let datum = base_datum()
  let tx = claim_tx(datum, half_vested, 6_000)
  expect [_continuing, payout, fee] = tx.outputs
  // Indices shift down by one, so point the redeemer at them directly.
  vesting.spend(
    helpers.test_settings_policy,
    helpers.test_settings_token_name,
    helpers.test_registry_policy,
    Some(datum),
    Claim { amount: half_vested, payout_ix: 0, fee_ix: 1 },
    own_ref(),
    tx |> with_outputs([payout, fee]),
  )
}

test fail_claim_continuing_with_unchanged_claimed() fail {
  let datum = base_datum()
  let tx = claim_tx(datum, half_vested, 6_000)
  expect [continuing, payout, fee] = tx.outputs
  let stale = Output { ..continuing, datum: InlineDatum(datum) }
  run_claim(datum, half_vested, tx |> with_outputs([stale, payout, fee]))
}

test fail_claim_continuing_with_changed_beneficiary() fail {
  let datum = base_datum()
  let tx = claim_tx(datum, half_vested, 6_000)
  expect [continuing, payout, fee] = tx.outputs
  let hijacked = Output {
    ..continuing,
    datum: InlineDatum(
      GrantDatum { ..datum, claimed: half_vested, beneficiary: grantor() },
    ),
  }
  run_claim(datum, half_vested, tx |> with_outputs([hijacked, payout, fee]))
}

test fail_claim_continuing_with_changed_schedule() fail {
  let datum = base_datum()
  let tx = claim_tx(datum, half_vested, 6_000)
  expect [continuing, payout, fee] = tx.outputs
  let rushed = Output {
    ..continuing,
    datum: InlineDatum(GrantDatum { ..datum, claimed: half_vested, end: 6_000 }),
  }
  run_claim(datum, half_vested, tx |> with_outputs([rushed, payout, fee]))
}

test fail_claim_continuing_value_short() fail {
  let datum = base_datum()
  let tx = claim_tx(datum, half_vested, 6_000)
  expect [continuing, payout, fee] = tx.outputs
  let drained = Output {
    ..continuing,
    value: grant_value(datum, total - half_vested - 1),
  }
  run_claim(datum, half_vested, tx |> with_outputs([drained, payout, fee]))
}

test fail_claim_continuing_to_other_address() fail {
  let datum = base_datum()
  let tx = claim_tx(datum, half_vested, 6_000)
  expect [continuing, payout, fee] = tx.outputs
  let moved = Output {
    ..continuing,
    address: address.from_script(vesting_hash)
      |> address.with_delegation_key(beneficiary_key),
  }
  run_claim(datum, half_vested, tx |> with_outputs([moved, payout, fee]))
}

test fail_claim_continuing_with_reference_script() fail {
  let datum = base_datum()
  let tx = claim_tx(datum, half_vested, 6_000)
  expect [continuing, payout, fee] = tx.outputs
  let with_script = Output { ..continuing, reference_script: Some(#"00") }
  run_claim(datum, half_vested, tx |> with_outputs([with_script, payout, fee]))
}

test fail_final_claim_without_burning_state_token() fail {
  let datum = GrantDatum { ..base_datum(), claimed: half_vested }
  run_claim(
    datum,
    total - half_vested,
    Transaction {
      ..claim_tx(datum, total - half_vested, end),
      mint: assets.zero,
    },
  )
}

test fail_claim_input_without_state_token() fail {
  // A look-alike UTxO with a copied datum but no state token, spent in a
  // final claim that burns the real grant's token.
  let datum = GrantDatum { ..base_datum(), claimed: half_vested }
  let amount = total - half_vested
  let fake = Input {
    output_reference: own_ref(),
    output: Output {
      ..grant_output(datum),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(token_policy, token_name, amount),
    },
  }
  run_claim(
    datum,
    amount,
    Transaction { ..claim_tx(datum, amount, end), inputs: [fake] },
  )
}

// --- cancel -------------------------------------------------------------------

/// A cancel at `now`: payout at 0, fee at 1, refund to the grantor at 2.
fn cancel_tx(datum: GrantDatum, now: Int) -> Transaction {
  let vested_now = vested(datum, now)
  let owed = vested_now - datum.claimed
  let fee = fee_for(owed, datum.fee_bps)
  Transaction {
    ..placeholder,
    inputs: [grant_input(datum)],
    outputs: [
      payment(datum.beneficiary, owed - fee, datum.grant_id),
      payment(datum.fee_address, fee, datum.grant_id),
      payment(datum.grantor, datum.total - vested_now, datum.grant_id),
    ],
    mint: assets.from_asset(vesting_hash, datum.grant_id, -1),
    validity_range: interval.between(now - 1_000, now),
    extra_signatories: [grantor_key],
  }
}

fn run_cancel(datum: GrantDatum, tx: Transaction) -> Bool {
  vesting.spend(
    helpers.test_settings_policy,
    helpers.test_settings_token_name,
    helpers.test_registry_policy,
    Some(datum),
    CancelGrant { payout_ix: 0, fee_ix: 1, refund_ix: 2 },
    own_ref(),
    tx,
  )
}

test success_cancel_mid_vesting() {
  let datum = base_datum()
  run_cancel(datum, cancel_tx(datum, 6_000))
}

test success_cancel_before_cliff_refunds_everything() {
  let datum = base_datum()
  let tx = cancel_tx(datum, cliff - 1)
  expect [_payout, _fee, refund] = tx.outputs
  run_cancel(datum, tx |> with_outputs([refund, refund, refund]))
}

test success_cancel_after_partial_claim() {
  let datum = GrantDatum { ..base_datum(), claimed: half_vested }
  run_cancel(datum, cancel_tx(datum, 8_500))
}

test success_cancel_while_paused() {
  let datum = base_datum()
  run_cancel(datum, cancel_tx(datum, 6_000) |> helpers.with_settings(True))
}

test success_cancel_charges_no_fee_on_grantor_refund() {
  // 500_000 vested and 500_000 refunded at now = 6_000: the fee is 5_000, on
  // the beneficiary's part only.
  let datum = base_datum()
  let tx = cancel_tx(datum, 6_000)
  expect [payout, _fee, refund] = tx.outputs
  let exact_fee = payment(datum.fee_address, 5_000, datum.grant_id)
  run_cancel(datum, tx |> with_outputs([payout, exact_fee, refund]))
}

test fail_cancel_when_not_cancellable() fail {
  let datum = GrantDatum { ..base_datum(), cancellable: False }
  run_cancel(datum, cancel_tx(datum, 6_000))
}

test fail_cancel_without_grantor_signature() fail {
  let datum = base_datum()
  run_cancel(
    datum,
    Transaction {
      ..cancel_tx(datum, 6_000),
      extra_signatories: [beneficiary_key],
    },
  )
}

test fail_cancel_without_upper_bound() fail {
  let datum = base_datum()
  run_cancel(
    datum,
    Transaction { ..cancel_tx(datum, 6_000), validity_range: interval.after(0) },
  )
}

test fail_cancel_backdated_to_pay_beneficiary_less() fail {
  // Outputs sized for a cancel at the cliff, but the range ends at 6_000.
  let datum = base_datum()
  run_cancel(
    datum,
    Transaction {
      ..cancel_tx(datum, cliff),
      validity_range: interval.between(cliff, 6_000),
    },
  )
}

test fail_cancel_underpays_beneficiary() fail {
  let datum = base_datum()
  let tx = cancel_tx(datum, 6_000)
  expect [_payout, fee, refund] = tx.outputs
  let short = payment(beneficiary(), half_vested - 5_001, datum.grant_id)
  run_cancel(datum, tx |> with_outputs([short, fee, refund]))
}

test fail_cancel_without_fee() fail {
  let datum = base_datum()
  let tx = cancel_tx(datum, 6_000)
  expect [payout, _fee, refund] = tx.outputs
  let short = payment(datum.fee_address, 4_999, datum.grant_id)
  run_cancel(datum, tx |> with_outputs([payout, short, refund]))
}

test fail_cancel_refund_to_wrong_address() fail {
  let datum = base_datum()
  let tx = cancel_tx(datum, 6_000)
  expect [payout, fee, _refund] = tx.outputs
  let stolen = payment(beneficiary(), half_vested, datum.grant_id)
  run_cancel(datum, tx |> with_outputs([payout, fee, stolen]))
}

test fail_cancel_payout_tagged_for_another_grant() fail {
  let datum = base_datum()
  let tx = cancel_tx(datum, 6_000)
  expect [_payout, fee, refund] = tx.outputs
  let other = payment(beneficiary(), half_vested - 5_000, "another grant")
  run_cancel(datum, tx |> with_outputs([other, fee, refund]))
}

test fail_cancel_payout_and_refund_share_one_output() fail {
  // Grantor and beneficiary are the same address: one output must not count
  // for both payments, even though it covers each of them on its own.
  let datum = GrantDatum { ..base_datum(), grantor: beneficiary() }
  let tx = cancel_tx(datum, 6_000)
  expect [_payout, fee, _refund] = tx.outputs
  let payout = payment(beneficiary(), half_vested, datum.grant_id)
  vesting.spend(
    helpers.test_settings_policy,
    helpers.test_settings_token_name,
    helpers.test_registry_policy,
    Some(datum),
    CancelGrant { payout_ix: 0, fee_ix: 1, refund_ix: 0 },
    own_ref(),
    Transaction {
      ..tx,
      outputs: [payout, fee],
      extra_signatories: [beneficiary_key],
    },
  )
}

test fail_cancel_without_burning_state_token() fail {
  let datum = base_datum()
  run_cancel(
    datum,
    Transaction { ..cancel_tx(datum, 6_000), mint: assets.zero },
  )
}
