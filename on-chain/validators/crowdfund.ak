use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash, blake2b_256}
use aiken/interval.{Finite}
use aiken/primitive/bytearray
use cardano/address.{Address, Script}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use contracts_library/authorization.{is_authorized}
use contracts_library/dao/utils.{token_name_from_ref}
use crowdfunding.{
  BurnCrowdfund, Close, Contribute, CreateCrowdfund, CrowdfundDatum,
  CrowdfundMintRedeemer, CrowdfundSpendRedeemer, Finalize, Match, Matching,
  Receipts, Refund, ReturnMatching, matched, receipt_name,
  state_token_name_length,
}
use fee.{max_fee_bps}
use grant.{GrantDatum}
use helpers
use payout.{address_is, pays}
use protocol_settings.{BackedParams}

// Crowdfund with matching: backers contribute a native token before the
// deadline and receive receipt tokens one-for-one. If the goal is missed,
// receipt holders burn receipts to get their contribution back and the sponsor
// gets the matching back. If it is met, anyone may finalize: the contributions
// and the matching become one non-cancellable vesting grant to the creator.
//
// One script does both jobs: its mint handler creates the state token and
// mints or burns receipts, and its spend handler guards the crowdfund. Settings
// is read only to create a crowdfund, contribute and match; refunds, the
// return of matching, finalize and close never depend on it.

validator crowdfund(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  vesting_hash: ScriptHash,
) {
  mint(redeemer: CrowdfundMintRedeemer, own_policy: PolicyId, tx: Transaction) {
    when redeemer is {
      CreateCrowdfund { seed, out_ix } ->
        validate_create(
          settings_policy,
          settings_token_name,
          vesting_hash,
          seed,
          out_ix,
          own_policy,
          tx,
        )
      // The spend handler of the crowdfund decides how many receipts may be
      // minted or burned; here only the token name and that crowdfund's
      // presence are checked. State tokens only ever sit at this script, so
      // holding one identifies the crowdfund UTxO.
      Receipts { crowdfund_id } -> {
        expect [Pair(name, _)] = assets.tokens(tx.mint, own_policy)
          |> dict.to_pairs
        and {
          name == receipt_name(crowdfund_id),
          list.any(
            tx.inputs,
            fn(input) {
              assets.quantity_of(input.output.value, own_policy, crowdfund_id) == 1
            },
          ),
        }
      }
      // Only state tokens: receipts are burned only through `Receipts`, whose
      // amount the crowdfund's `Refund` checks.
      BurnCrowdfund ->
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
    datum: Option<CrowdfundDatum>,
    redeemer: CrowdfundSpendRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    expect Some(Input { output: own_output, .. }) = find_input(
      tx.inputs,
      own_ref,
    )
    expect Script(own_policy) = own_output.address.payment_credential
    // Only UTxOs created through `CreateCrowdfund` hold a state token.
    expect
      assets.quantity_of(own_output.value, own_policy, datum.crowdfund_id) == 1
    let fund = Fund { datum, output: own_output, policy: own_policy }
    let receipts_minted = assets.quantity_of(
      tx.mint,
      own_policy,
      receipt_name(datum.crowdfund_id),
    )
    when redeemer is {
      Contribute { amount } -> {
        let params = protocol_settings.read(
          tx,
          settings_policy,
          settings_token_name,
        )
        expect Finite(upper) = tx.validity_range.upper_bound.bound_type
        and {
          !params.pause_protocol,
          amount > 0,
          upper < datum.deadline,
          receipts_minted == amount,
          continues(
            fund,
            tx.outputs,
            CrowdfundDatum { ..datum, raised: datum.raised + amount },
            amount,
          ),
        }
      }
      Match { sponsor, amount } -> {
        let params = protocol_settings.read(
          tx,
          settings_policy,
          settings_token_name,
        )
        expect Finite(upper) = tx.validity_range.upper_bound.bound_type
        and {
          !params.pause_protocol,
          datum.matching == None,
          amount > 0,
          upper < datum.deadline,
          is_authorized(
            sponsor.payment_credential,
            tx.extra_signatories,
            tx.withdrawals,
          ),
          receipts_minted == 0,
          continues(
            fund,
            tx.outputs,
            CrowdfundDatum {
              ..datum,
              matching: Some(Matching { sponsor, amount }),
            },
            amount,
          ),
        }
      }
      Refund { amount } -> {
        expect Finite(lower) = tx.validity_range.lower_bound.bound_type
        and {
          lower >= datum.deadline,
          datum.raised < datum.goal,
          amount > 0,
          amount <= datum.raised,
          receipts_minted == -amount,
          continues(
            fund,
            tx.outputs,
            CrowdfundDatum { ..datum, raised: datum.raised - amount },
            -amount,
          ),
        }
      }
      ReturnMatching { payout_ix } -> {
        expect Some(Matching { sponsor, amount }) = datum.matching
        expect Finite(lower) = tx.validity_range.lower_bound.bound_type
        and {
          lower >= datum.deadline,
          datum.raised < datum.goal,
          receipts_minted == 0,
          pays(
            tx.outputs,
            payout_ix,
            address_is(sponsor),
            datum.crowdfund_id,
            datum.asset_policy,
            datum.asset_name,
            amount,
          ),
          continues(
            fund,
            tx.outputs,
            CrowdfundDatum { ..datum, matching: None },
            -amount,
          ),
        }
      }
      // Finalize and Close burn the state token, so the mint redeemer is
      // `BurnCrowdfund`, which cannot touch receipts.
      Finalize { grant_ix } ->
        validate_finalize(vesting_hash, fund, own_ref, grant_ix, tx)
      Close -> {
        expect Finite(lower) = tx.validity_range.lower_bound.bound_type
        and {
          lower >= datum.deadline,
          // Every backer has been refunded; the goal is positive, so it was
          // missed.
          datum.raised == 0,
          datum.matching == None,
          is_authorized(
            datum.creator.payment_credential,
            tx.extra_signatories,
            tx.withdrawals,
          ),
          burns_state_token(fund, tx),
        }
      }
    }
  }

  else(_) {
    fail
  }
}

/// The crowdfund UTxO being spent.
type Fund {
  datum: CrowdfundDatum,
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
  let crowdfund_id = token_name_from_ref(seed)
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
  expect datum: CrowdfundDatum = raw_datum
  // Everything the vesting validator will require of the grant is checked
  // now, so a crowdfund that meets its goal can always be finalized.
  and {
    !params.pause_protocol,
    minted_name == crowdfund_id,
    minted_quantity == 1,
    address.payment_credential == Script(own_policy),
    datum.crowdfund_id == crowdfund_id,
    datum.asset_policy != assets.ada_policy_id,
    datum.asset_policy != own_policy,
    datum.asset_policy != vesting_hash,
    datum.goal > 0,
    datum.deadline > upper,
    datum.raised == 0,
    datum.matching == None,
    datum.vest_duration > 0,
    datum.vest_cliff >= 0,
    datum.vest_cliff <= datum.vest_duration,
    fee.is_frozen_from(datum.fee_bps, datum.fee_address, params),
    // The state token, plus any ada.
    assets.match(value, assets.from_asset(own_policy, crowdfund_id, 1), >=),
  }
}

fn validate_finalize(
  vesting_hash: ScriptHash,
  fund: Fund,
  own_ref: OutputReference,
  grant_ix: Int,
  tx: Transaction,
) -> Bool {
  let datum = fund.datum
  expect Finite(lower) = tx.validity_range.lower_bound.bound_type
  // The vesting validator names the grant after the UTxO it is created from.
  let grant_id = token_name_from_ref(own_ref)
  let total = datum.raised + matched(datum)
  let grant = GrantDatum {
    grant_id,
    grantor: datum.creator,
    beneficiary: datum.creator,
    asset_policy: datum.asset_policy,
    asset_name: datum.asset_name,
    total,
    claimed: 0,
    start: datum.deadline,
    cliff: datum.deadline + datum.vest_cliff,
    end: datum.deadline + datum.vest_duration,
    cancellable: False,
    fee_bps: datum.fee_bps,
    fee_address: datum.fee_address,
  }
  expect Some(Output { address: grant_address, value, datum: grant_datum, .. })
    = list.at(tx.outputs, grant_ix)
  and {
    lower >= datum.deadline,
    datum.raised >= datum.goal,
    burns_state_token(fund, tx),
    grant_address == address.from_script(vesting_hash),
    grant_datum == InlineDatum(grant),
    assets.quantity_of(value, datum.asset_policy, datum.asset_name) >= total,
    // Without its state token the grant could never be spent.
    assets.quantity_of(value, vesting_hash, grant_id) == 1,
    assets.quantity_of(tx.mint, vesting_hash, grant_id) == 1,
  }
}

fn burns_state_token(fund: Fund, tx: Transaction) -> Bool {
  assets.quantity_of(tx.mint, fund.policy, fund.datum.crowdfund_id) == -1
}

/// Exactly one output carries the state token: it sits at the same address,
/// holds `new_datum`, has no reference script, and holds the input's value
/// with the asset changed by `delta` (ada may only grow).
fn continues(
  fund: Fund,
  outputs: List<Output>,
  new_datum: CrowdfundDatum,
  delta: Int,
) -> Bool {
  expect [continuing] = list.filter(
    outputs,
    fn(output) {
      assets.quantity_of(output.value, fund.policy, fund.datum.crowdfund_id) > 0
    },
  )
  let expected: Assets = assets.add(
    fund.output.value,
    fund.datum.asset_policy,
    fund.datum.asset_name,
    delta,
  )
  and {
    continuing.address == fund.output.address,
    continuing.datum == InlineDatum(new_datum),
    continuing.reference_script == None,
    assets.match(continuing.value, expected, >=),
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const crowdfund_hash = helpers.test_crowdfund_hash

const vesting_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const token_policy = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const token_name = "FND"

const creator_key = #"c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0"

const sponsor_key = #"5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b"

const goal = 1_000_000

const deadline = 100_000

fn seed() -> OutputReference {
  helpers.mock_output_reference(1)
}

fn own_ref() -> OutputReference {
  helpers.mock_output_reference(2)
}

fn cid() -> AssetName {
  token_name_from_ref(seed())
}

fn receipt() -> AssetName {
  receipt_name(cid())
}

fn key_address(key: ByteArray) -> Address {
  address.from_verification_key(key)
}

fn base_datum() -> CrowdfundDatum {
  CrowdfundDatum {
    crowdfund_id: cid(),
    creator: key_address(creator_key),
    asset_policy: token_policy,
    asset_name: token_name,
    goal,
    deadline,
    raised: 0,
    vest_cliff: 10_000,
    vest_duration: 50_000,
    matching: None,
    fee_bps: helpers.test_fee_bps,
    fee_address: helpers.test_fee_address(),
  }
}

fn with_raised(raised: Int) -> CrowdfundDatum {
  CrowdfundDatum { ..base_datum(), raised }
}

fn sponsored(datum: CrowdfundDatum, amount: Int) -> CrowdfundDatum {
  CrowdfundDatum {
    ..datum,
    matching: Some(Matching { sponsor: key_address(sponsor_key), amount }),
  }
}

/// A crowdfund holding exactly what its datum records.
fn fund_value(datum: CrowdfundDatum) -> Assets {
  assets.from_lovelace(2_000_000)
    |> assets.add(token_policy, token_name, datum.raised + matched(datum))
    |> assets.add(crowdfund_hash, datum.crowdfund_id, 1)
}

fn fund_output(datum: CrowdfundDatum) -> Output {
  Output {
    address: address.from_script(crowdfund_hash),
    value: fund_value(datum),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn with_value(output: Output, value: Assets) -> Output {
  Output { ..output, value }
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

fn created(datum: CrowdfundDatum) -> Output {
  fund_output(datum)
    |> with_value(
        assets.from_lovelace(2_000_000) |> assets.add(crowdfund_hash, cid(), 1),
      )
}

fn create_tx(datum: CrowdfundDatum) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [helpers.mock_input(seed())],
    mint: assets.from_asset(crowdfund_hash, cid(), 1),
    outputs: [created(datum)],
    validity_range: interval.between(0, deadline - 1),
  }
    |> helpers.with_settings(False)
}

fn run_create(tx: Transaction) -> Bool {
  crowdfund.mint(
    helpers.test_settings_policy,
    helpers.test_settings_token_name,
    vesting_hash,
    CreateCrowdfund { seed: seed(), out_ix: 0 },
    crowdfund_hash,
    tx,
  )
}

test success_create_crowdfund() {
  run_create(create_tx(base_datum()))
}

test success_create_without_cliff() {
  run_create(create_tx(CrowdfundDatum { ..base_datum(), vest_cliff: 0 }))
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
      mint: assets.from_asset(crowdfund_hash, "other", 1),
    },
  )
}

test fail_create_minting_two_state_tokens() fail {
  run_create(
    Transaction {
      ..create_tx(base_datum()),
      mint: assets.from_asset(crowdfund_hash, cid(), 2),
    },
  )
}

test fail_create_minting_receipts_too() fail {
  run_create(
    Transaction {
      ..create_tx(base_datum()),
      mint: assets.from_asset(crowdfund_hash, cid(), 1)
        |> assets.add(crowdfund_hash, receipt(), 5),
    },
  )
}

test fail_create_when_paused() fail {
  run_create(create_tx(base_datum()) |> helpers.with_settings(True))
}

test fail_create_without_settings_reference() fail {
  run_create(Transaction { ..create_tx(base_datum()), reference_inputs: [] })
}

test fail_create_with_past_deadline() fail {
  run_create(
    Transaction {
      ..create_tx(base_datum()),
      validity_range: interval.between(0, deadline),
    },
  )
}

test fail_create_without_upper_bound() fail {
  run_create(
    Transaction { ..create_tx(base_datum()), validity_range: interval.after(0) },
  )
}

test fail_create_output_not_at_script() fail {
  let output = Output {
    ..created(base_datum()),
    address: key_address(creator_key),
  }
  run_create(Transaction { ..create_tx(base_datum()), outputs: [output] })
}

test fail_create_with_reference_script() fail {
  let output = Output { ..created(base_datum()), reference_script: Some(#"00") }
  run_create(Transaction { ..create_tx(base_datum()), outputs: [output] })
}

test fail_create_with_crowdfund_id_not_from_seed() fail {
  run_create(
    create_tx(CrowdfundDatum { ..base_datum(), crowdfund_id: "other" }),
  )
}

test fail_create_with_ada_as_asset() fail {
  run_create(
    create_tx(
      CrowdfundDatum { ..base_datum(), asset_policy: #"", asset_name: #"" },
    ),
  )
}

test fail_create_raising_a_crowdfund_token() fail {
  run_create(
    create_tx(CrowdfundDatum { ..base_datum(), asset_policy: crowdfund_hash }),
  )
}

test fail_create_with_vesting_token_as_asset() fail {
  run_create(
    create_tx(CrowdfundDatum { ..base_datum(), asset_policy: vesting_hash }),
  )
}

test fail_create_with_zero_goal() fail {
  run_create(create_tx(CrowdfundDatum { ..base_datum(), goal: 0 }))
}

test fail_create_with_raised_set() fail {
  run_create(create_tx(with_raised(5)))
}

test fail_create_with_matching_set() fail {
  run_create(create_tx(sponsored(base_datum(), 5)))
}

test fail_create_with_zero_vest_duration() fail {
  run_create(
    create_tx(
      CrowdfundDatum { ..base_datum(), vest_duration: 0, vest_cliff: 0 },
    ),
  )
}

test fail_create_with_negative_cliff() fail {
  run_create(create_tx(CrowdfundDatum { ..base_datum(), vest_cliff: -1 }))
}

test fail_create_with_cliff_after_vesting_ends() fail {
  run_create(create_tx(CrowdfundDatum { ..base_datum(), vest_cliff: 50_001 }))
}

test fail_create_with_fee_below_settings() fail {
  run_create(create_tx(CrowdfundDatum { ..base_datum(), fee_bps: 0 }))
}

test fail_create_with_fee_address_not_from_settings() fail {
  run_create(
    create_tx(
      CrowdfundDatum { ..base_datum(), fee_address: key_address(creator_key) },
    ),
  )
}

test fail_create_with_fee_above_max() fail {
  let params = BackedParams {
    ..helpers.test_params(False),
    fee_bps: max_fee_bps + 1,
  }
  run_create(
    Transaction {
      ..create_tx(CrowdfundDatum { ..base_datum(), fee_bps: max_fee_bps + 1 }),
      reference_inputs: [helpers.mock_settings_input_with(params)],
    },
  )
}

test fail_create_with_unlisted_tokens() fail {
  let output = created(base_datum())
    |> with_value(
        assets.from_lovelace(2_000_000)
          |> assets.add(crowdfund_hash, cid(), 1)
          |> assets.add(token_policy, token_name, 1),
      )
  run_create(Transaction { ..create_tx(base_datum()), outputs: [output] })
}

// --- receipts and burning -----------------------------------------------------

fn run_mint(redeemer: CrowdfundMintRedeemer, tx: Transaction) -> Bool {
  crowdfund.mint(
    helpers.test_settings_policy,
    helpers.test_settings_token_name,
    vesting_hash,
    redeemer,
    crowdfund_hash,
    tx,
  )
}

fn receipts_tx(quantity: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: own_ref(),
        output: fund_output(with_raised(500)),
      },
    ],
    mint: assets.from_asset(crowdfund_hash, receipt(), quantity),
  }
}

test success_mint_receipts_with_crowdfund_spent() {
  run_mint(Receipts { crowdfund_id: cid() }, receipts_tx(100))
}

test success_burn_receipts_with_crowdfund_spent() {
  run_mint(Receipts { crowdfund_id: cid() }, receipts_tx(-100))
}

test fail_mint_receipt_without_contribution() fail {
  run_mint(
    Receipts { crowdfund_id: cid() },
    Transaction { ..receipts_tx(100), inputs: [] },
  )
}

test fail_mint_receipts_for_a_crowdfund_not_spent() fail {
  run_mint(Receipts { crowdfund_id: "other" }, receipts_tx(100))
}

test fail_mint_receipts_under_another_name() fail {
  run_mint(
    Receipts { crowdfund_id: cid() },
    Transaction {
      ..receipts_tx(100),
      mint: assets.from_asset(
        crowdfund_hash,
        "not this crowdfund's receipt",
        100,
      ),
    },
  )
}

test fail_receipts_redeemer_minting_a_state_token() fail {
  run_mint(
    Receipts { crowdfund_id: cid() },
    Transaction {
      ..receipts_tx(100),
      mint: assets.from_asset(crowdfund_hash, receipt(), 100)
        |> assets.add(crowdfund_hash, "another state token name of 32 b", 1),
    },
  )
}

test success_burn_state_token() {
  run_mint(
    BurnCrowdfund,
    Transaction {
      ..placeholder,
      mint: assets.from_asset(crowdfund_hash, cid(), -1),
    },
  )
}

test fail_burn_redeemer_burning_a_receipt() fail {
  run_mint(
    BurnCrowdfund,
    Transaction {
      ..placeholder,
      mint: assets.from_asset(crowdfund_hash, cid(), -1)
        |> assets.add(crowdfund_hash, receipt(), -1),
    },
  )
}

test fail_burn_redeemer_minting_a_token() fail {
  run_mint(
    BurnCrowdfund,
    Transaction {
      ..placeholder,
      mint: assets.from_asset(crowdfund_hash, cid(), 1),
    },
  )
}

// --- spend helpers ------------------------------------------------------------

/// Spends the crowdfund `datum` (holding what it records), producing `outputs`.
fn spend_tx(
  datum: CrowdfundDatum,
  outputs: List<Output>,
  mint: Assets,
  range: interval.Interval,
  signers: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [Input { output_reference: own_ref(), output: fund_output(datum) }],
    outputs,
    mint,
    validity_range: range,
    extra_signatories: signers,
  }
}

fn run(
  datum: CrowdfundDatum,
  redeemer: CrowdfundSpendRedeemer,
  tx: Transaction,
) -> Bool {
  crowdfund.spend(
    helpers.test_settings_policy,
    helpers.test_settings_token_name,
    vesting_hash,
    Some(datum),
    redeemer,
    own_ref(),
    tx,
  )
}

fn receipts(quantity: Int) -> Assets {
  assets.from_asset(crowdfund_hash, receipt(), quantity)
}

fn before_deadline() -> interval.Interval {
  interval.between(1_000, deadline - 1)
}

fn after_deadline() -> interval.Interval {
  interval.between(deadline, deadline + 1_000)
}

test fail_spend_input_without_state_token() fail {
  let datum = with_raised(500)
  let tx = contribute_tx(datum, 100)
  let bare = fund_output(datum)
    |> with_value(
        assets.from_lovelace(2_000_000)
          |> assets.add(token_policy, token_name, 500),
      )
  run(
    datum,
    Contribute { amount: 100 },
    Transaction {
      ..tx,
      inputs: [Input { output_reference: own_ref(), output: bare }],
    },
  )
}

// --- contribute ---------------------------------------------------------------

fn contribute_tx(datum: CrowdfundDatum, amount: Int) -> Transaction {
  spend_tx(
    datum,
    [fund_output(CrowdfundDatum { ..datum, raised: datum.raised + amount })],
    receipts(amount),
    before_deadline(),
    [],
  )
    |> helpers.with_settings(False)
}

test success_contribute() {
  run(
    base_datum(),
    Contribute { amount: 400 },
    contribute_tx(base_datum(), 400),
  )
}

test success_contribute_after_goal_met() {
  run(
    with_raised(goal),
    Contribute { amount: 400 },
    contribute_tx(with_raised(goal), 400),
  )
}

test fail_contribute_when_paused() fail {
  run(
    base_datum(),
    Contribute { amount: 400 },
    contribute_tx(base_datum(), 400) |> helpers.with_settings(True),
  )
}

test fail_contribute_without_settings_reference() fail {
  run(
    base_datum(),
    Contribute { amount: 400 },
    Transaction { ..contribute_tx(base_datum(), 400), reference_inputs: [] },
  )
}

test fail_contribute_at_deadline() fail {
  run(
    base_datum(),
    Contribute { amount: 400 },
    Transaction {
      ..contribute_tx(base_datum(), 400),
      validity_range: interval.between(1_000, deadline),
    },
  )
}

test fail_contribute_without_upper_bound() fail {
  run(
    base_datum(),
    Contribute { amount: 400 },
    Transaction {
      ..contribute_tx(base_datum(), 400),
      validity_range: interval.after(1_000),
    },
  )
}

test fail_contribute_zero_amount() fail {
  run(base_datum(), Contribute { amount: 0 }, contribute_tx(base_datum(), 0))
}

test fail_contribute_minting_extra_receipts() fail {
  run(
    base_datum(),
    Contribute { amount: 400 },
    Transaction { ..contribute_tx(base_datum(), 400), mint: receipts(401) },
  )
}

test fail_contribute_without_minting_receipts() fail {
  run(
    base_datum(),
    Contribute { amount: 400 },
    Transaction { ..contribute_tx(base_datum(), 400), mint: assets.zero },
  )
}

test fail_contribute_depositing_less() fail {
  let after = with_raised(400)
  run(
    base_datum(),
    Contribute { amount: 400 },
    Transaction {
      ..contribute_tx(base_datum(), 400),
      outputs: [fund_output(after) |> with_value(fund_value(with_raised(399)))],
    },
  )
}

test fail_contribute_not_recording_it() fail {
  run(
    base_datum(),
    Contribute { amount: 400 },
    Transaction {
      ..contribute_tx(base_datum(), 400),
      outputs: [
        fund_output(base_datum()) |> with_value(fund_value(with_raised(400))),
      ],
    },
  )
}

test fail_contribute_changing_other_fields() fail {
  let after = CrowdfundDatum { ..with_raised(400), goal: 1 }
  run(
    base_datum(),
    Contribute { amount: 400 },
    Transaction {
      ..contribute_tx(base_datum(), 400),
      outputs: [fund_output(after)],
    },
  )
}

test fail_contribute_continuing_to_other_address() fail {
  let output = Output {
    ..fund_output(with_raised(400)),
    address: key_address(creator_key),
  }
  run(
    base_datum(),
    Contribute { amount: 400 },
    Transaction { ..contribute_tx(base_datum(), 400), outputs: [output] },
  )
}

test fail_contribute_continuing_with_reference_script() fail {
  let output = Output {
    ..fund_output(with_raised(400)),
    reference_script: Some(#"00"),
  }
  run(
    base_datum(),
    Contribute { amount: 400 },
    Transaction { ..contribute_tx(base_datum(), 400), outputs: [output] },
  )
}

test fail_contribute_without_continuing_output() fail {
  run(
    base_datum(),
    Contribute { amount: 400 },
    Transaction { ..contribute_tx(base_datum(), 400), outputs: [] },
  )
}

// --- match --------------------------------------------------------------------

const match_amount = 300_000

fn match_tx(datum: CrowdfundDatum) -> Transaction {
  spend_tx(
    datum,
    [fund_output(sponsored(datum, match_amount))],
    assets.zero,
    before_deadline(),
    [sponsor_key],
  )
    |> helpers.with_settings(False)
}

fn match_redeemer() -> CrowdfundSpendRedeemer {
  Match { sponsor: key_address(sponsor_key), amount: match_amount }
}

test success_match() {
  run(with_raised(500), match_redeemer(), match_tx(with_raised(500)))
}

test fail_match_when_paused() fail {
  run(
    with_raised(500),
    match_redeemer(),
    match_tx(with_raised(500)) |> helpers.with_settings(True),
  )
}

test fail_match_at_deadline() fail {
  run(
    with_raised(500),
    match_redeemer(),
    Transaction {
      ..match_tx(with_raised(500)),
      validity_range: interval.between(1_000, deadline),
    },
  )
}

test fail_match_without_upper_bound() fail {
  run(
    with_raised(500),
    match_redeemer(),
    Transaction {
      ..match_tx(with_raised(500)),
      validity_range: interval.after(1_000),
    },
  )
}

test fail_match_without_sponsor_signature() fail {
  run(
    with_raised(500),
    match_redeemer(),
    Transaction { ..match_tx(with_raised(500)), extra_signatories: [] },
  )
}

test fail_match_twice() fail {
  let datum = sponsored(with_raised(500), 1)
  run(
    datum,
    match_redeemer(),
    Transaction {
      ..match_tx(datum),
      outputs: [
        fund_output(sponsored(datum, match_amount))
          |> with_value(fund_value(sponsored(datum, match_amount + 1))),
      ],
    },
  )
}

test fail_match_zero_amount() fail {
  let datum = with_raised(500)
  run(
    datum,
    Match { sponsor: key_address(sponsor_key), amount: 0 },
    Transaction {
      ..match_tx(datum),
      outputs: [fund_output(sponsored(datum, 0))],
    },
  )
}

test fail_match_without_depositing() fail {
  let datum = with_raised(500)
  run(
    datum,
    match_redeemer(),
    Transaction {
      ..match_tx(datum),
      outputs: [
        fund_output(sponsored(datum, match_amount))
          |> with_value(fund_value(datum)),
      ],
    },
  )
}

test fail_match_depositing_less() fail {
  let datum = with_raised(500)
  run(
    datum,
    match_redeemer(),
    Transaction {
      ..match_tx(datum),
      outputs: [
        fund_output(sponsored(datum, match_amount))
          |> with_value(fund_value(sponsored(datum, match_amount - 1))),
      ],
    },
  )
}

test fail_match_recording_another_amount() fail {
  let datum = with_raised(500)
  run(
    datum,
    match_redeemer(),
    Transaction {
      ..match_tx(datum),
      outputs: [
        fund_output(sponsored(datum, match_amount + 1))
          |> with_value(fund_value(sponsored(datum, match_amount))),
      ],
    },
  )
}

test fail_match_minting_receipts() fail {
  run(
    with_raised(500),
    match_redeemer(),
    Transaction { ..match_tx(with_raised(500)), mint: receipts(match_amount) },
  )
}

// --- refund -------------------------------------------------------------------

/// A missed goal: 400_000 raised, matched by 300_000.
fn missed() -> CrowdfundDatum {
  sponsored(with_raised(400_000), match_amount)
}

fn refund_tx(datum: CrowdfundDatum, amount: Int) -> Transaction {
  spend_tx(
    datum,
    [fund_output(CrowdfundDatum { ..datum, raised: datum.raised - amount })],
    receipts(-amount),
    after_deadline(),
    [],
  )
}

test success_refund() {
  run(missed(), Refund { amount: 150_000 }, refund_tx(missed(), 150_000))
}

test success_refund_everything() {
  run(missed(), Refund { amount: 400_000 }, refund_tx(missed(), 400_000))
}

test success_refund_while_paused() {
  run(
    missed(),
    Refund { amount: 150_000 },
    refund_tx(missed(), 150_000) |> helpers.with_settings(True),
  )
}

test fail_refund_before_deadline() fail {
  run(
    missed(),
    Refund { amount: 150_000 },
    Transaction {
      ..refund_tx(missed(), 150_000),
      validity_range: interval.between(deadline - 1, deadline + 1_000),
    },
  )
}

test fail_refund_without_lower_bound() fail {
  run(
    missed(),
    Refund { amount: 150_000 },
    Transaction {
      ..refund_tx(missed(), 150_000),
      validity_range: interval.before(deadline + 1_000),
    },
  )
}

test fail_refund_when_goal_met() fail {
  let datum = sponsored(with_raised(goal), match_amount)
  run(datum, Refund { amount: 150_000 }, refund_tx(datum, 150_000))
}

test fail_refund_zero_amount() fail {
  run(missed(), Refund { amount: 0 }, refund_tx(missed(), 0))
}

// The vault also holds the matching, so the value alone would allow it.
test fail_refund_more_than_raised() fail {
  run(missed(), Refund { amount: 400_001 }, refund_tx(missed(), 400_001))
}

test fail_refund_without_burning_receipts() fail {
  run(
    missed(),
    Refund { amount: 150_000 },
    Transaction { ..refund_tx(missed(), 150_000), mint: assets.zero },
  )
}

test fail_refund_more_than_burned() fail {
  run(
    missed(),
    Refund { amount: 150_000 },
    Transaction { ..refund_tx(missed(), 150_000), mint: receipts(-149_999) },
  )
}

test fail_refund_taking_more_than_refunded() fail {
  let after = CrowdfundDatum { ..missed(), raised: 250_000 }
  run(
    missed(),
    Refund { amount: 150_000 },
    Transaction {
      ..refund_tx(missed(), 150_000),
      outputs: [
        fund_output(after)
          |> with_value(fund_value(CrowdfundDatum { ..after, raised: 249_999 })),
      ],
    },
  )
}

test fail_refund_not_recording_it() fail {
  run(
    missed(),
    Refund { amount: 150_000 },
    Transaction {
      ..refund_tx(missed(), 150_000),
      outputs: [
        fund_output(missed())
          |> with_value(
              fund_value(CrowdfundDatum { ..missed(), raised: 250_000 }),
            ),
      ],
    },
  )
}

// --- return matching ----------------------------------------------------------

fn return_tx(datum: CrowdfundDatum) -> Transaction {
  spend_tx(
    datum,
    [
      fund_output(CrowdfundDatum { ..datum, matching: None }),
      payment(key_address(sponsor_key), match_amount, cid()),
    ],
    assets.zero,
    after_deadline(),
    [],
  )
}

test success_return_matching_by_anyone() {
  run(missed(), ReturnMatching { payout_ix: 1 }, return_tx(missed()))
}

test success_return_matching_while_paused() {
  run(
    missed(),
    ReturnMatching { payout_ix: 1 },
    return_tx(missed()) |> helpers.with_settings(True),
  )
}

test fail_return_matching_before_deadline() fail {
  run(
    missed(),
    ReturnMatching { payout_ix: 1 },
    Transaction {
      ..return_tx(missed()),
      validity_range: interval.between(deadline - 1, deadline + 1_000),
    },
  )
}

test fail_return_matching_when_goal_met() fail {
  let datum = sponsored(with_raised(goal), match_amount)
  run(datum, ReturnMatching { payout_ix: 1 }, return_tx(datum))
}

test fail_return_matching_without_matching() fail {
  let datum = with_raised(400_000)
  run(datum, ReturnMatching { payout_ix: 1 }, return_tx(datum))
}

test fail_return_matching_to_other_address() fail {
  let tx = return_tx(missed())
  expect [continuing, _] = tx.outputs
  run(
    missed(),
    ReturnMatching { payout_ix: 1 },
    Transaction {
      ..tx,
      outputs: [
        continuing,
        payment(key_address(creator_key), match_amount, cid()),
      ],
    },
  )
}

test fail_return_matching_paying_less() fail {
  let tx = return_tx(missed())
  expect [continuing, _] = tx.outputs
  run(
    missed(),
    ReturnMatching { payout_ix: 1 },
    Transaction {
      ..tx,
      outputs: [
        continuing,
        payment(key_address(sponsor_key), match_amount - 1, cid()),
      ],
    },
  )
}

test fail_return_matching_without_tag() fail {
  let tx = return_tx(missed())
  expect [continuing, _] = tx.outputs
  run(
    missed(),
    ReturnMatching { payout_ix: 1 },
    Transaction {
      ..tx,
      outputs: [
        continuing,
        payment(key_address(sponsor_key), match_amount, #""),
      ],
    },
  )
}

test fail_return_matching_keeping_it_recorded() fail {
  let tx = return_tx(missed())
  expect [_, payout] = tx.outputs
  run(
    missed(),
    ReturnMatching { payout_ix: 1 },
    Transaction {
      ..tx,
      outputs: [
        fund_output(missed())
          |> with_value(
              fund_value(CrowdfundDatum { ..missed(), matching: None }),
            ),
        payout,
      ],
    },
  )
}

test fail_return_matching_minting_receipts() fail {
  run(
    missed(),
    ReturnMatching { payout_ix: 1 },
    Transaction { ..return_tx(missed()), mint: receipts(1) },
  )
}

// --- finalize -----------------------------------------------------------------

/// A met goal: 1_200_000 raised, matched by 300_000.
fn met() -> CrowdfundDatum {
  sponsored(with_raised(1_200_000), match_amount)
}

fn gid() -> AssetName {
  token_name_from_ref(own_ref())
}

fn expected_grant(datum: CrowdfundDatum) -> GrantDatum {
  GrantDatum {
    grant_id: gid(),
    grantor: datum.creator,
    beneficiary: datum.creator,
    asset_policy: token_policy,
    asset_name: token_name,
    total: datum.raised + matched(datum),
    claimed: 0,
    start: deadline,
    cliff: deadline + 10_000,
    end: deadline + 50_000,
    cancellable: False,
    fee_bps: datum.fee_bps,
    fee_address: datum.fee_address,
  }
}

fn grant_output(grant: GrantDatum) -> Output {
  Output {
    address: address.from_script(vesting_hash),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(token_policy, token_name, grant.total)
      |> assets.add(vesting_hash, grant.grant_id, 1),
    datum: InlineDatum(grant),
    reference_script: None,
  }
}

fn finalize_mint() -> Assets {
  assets.from_asset(crowdfund_hash, cid(), -1)
    |> assets.add(vesting_hash, gid(), 1)
}

fn finalize_tx(datum: CrowdfundDatum, grant: GrantDatum) -> Transaction {
  spend_tx(datum, [grant_output(grant)], finalize_mint(), after_deadline(), [])
}

fn run_finalize(datum: CrowdfundDatum, tx: Transaction) -> Bool {
  run(datum, Finalize { grant_ix: 0 }, tx)
}

test success_finalize_by_anyone() {
  run_finalize(met(), finalize_tx(met(), expected_grant(met())))
}

/// The funds would be locked forever: vesting can only spend an output that
/// holds its grant's state token.
fn finalize_into_bare_output() -> Transaction {
  let grant = expected_grant(met())
  let bare = Output {
    ..grant_output(grant),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(token_policy, token_name, grant.total),
  }
  spend_tx(met(), [bare], finalize_mint(), after_deadline(), [])
}

test fail_finalize_into_output_without_state_token() fail {
  run_finalize(met(), finalize_into_bare_output())
}

test success_finalize_without_matching() {
  let datum = with_raised(goal)
  run_finalize(datum, finalize_tx(datum, expected_grant(datum)))
}

test success_finalize_while_paused() {
  run_finalize(
    met(),
    finalize_tx(met(), expected_grant(met())) |> helpers.with_settings(True),
  )
}

test fail_finalize_before_deadline() fail {
  run_finalize(
    met(),
    Transaction {
      ..finalize_tx(met(), expected_grant(met())),
      validity_range: interval.between(deadline - 1, deadline + 1_000),
    },
  )
}

test fail_finalize_when_goal_missed() fail {
  run_finalize(missed(), finalize_tx(missed(), expected_grant(missed())))
}

test fail_finalize_dropping_matching() fail {
  let grant = GrantDatum { ..expected_grant(met()), total: 1_200_000 }
  run_finalize(met(), finalize_tx(met(), grant))
}

test fail_finalize_grant_short_of_total() fail {
  let grant = expected_grant(met())
  let output = grant_output(grant)
    |> with_value(
        assets.from_lovelace(2_000_000)
          |> assets.add(token_policy, token_name, grant.total - 1)
          |> assets.add(vesting_hash, gid(), 1),
      )
  run_finalize(
    met(),
    Transaction { ..finalize_tx(met(), grant), outputs: [output] },
  )
}

test fail_finalize_grant_to_other_script() fail {
  let output = Output {
    ..grant_output(expected_grant(met())),
    address: address.from_script(crowdfund_hash),
  }
  run_finalize(
    met(),
    Transaction {
      ..finalize_tx(met(), expected_grant(met())),
      outputs: [output],
    },
  )
}

test fail_finalize_grant_with_a_stake_credential() fail {
  let output = Output {
    ..grant_output(expected_grant(met())),
    address: address.from_script(vesting_hash)
      |> address.with_delegation_key(creator_key),
  }
  run_finalize(
    met(),
    Transaction {
      ..finalize_tx(met(), expected_grant(met())),
      outputs: [output],
    },
  )
}

test fail_finalize_to_other_beneficiary() fail {
  let grant = GrantDatum {
    ..expected_grant(met()),
    beneficiary: key_address(sponsor_key),
  }
  run_finalize(met(), finalize_tx(met(), grant))
}

test fail_finalize_cancellable_grant() fail {
  let grant = GrantDatum { ..expected_grant(met()), cancellable: True }
  run_finalize(met(), finalize_tx(met(), grant))
}

test fail_finalize_changing_fee() fail {
  let grant = GrantDatum { ..expected_grant(met()), fee_bps: 0 }
  run_finalize(met(), finalize_tx(met(), grant))
}

test fail_finalize_with_other_schedule() fail {
  let grant = GrantDatum { ..expected_grant(met()), start: deadline + 1 }
  run_finalize(met(), finalize_tx(met(), grant))
}

test fail_finalize_with_grant_id_not_from_crowdfund() fail {
  let grant = GrantDatum { ..expected_grant(met()), grant_id: cid() }
  run_finalize(met(), finalize_tx(met(), grant))
}

test fail_finalize_without_burning_state_token() fail {
  run_finalize(
    met(),
    Transaction {
      ..finalize_tx(met(), expected_grant(met())),
      mint: assets.from_asset(vesting_hash, gid(), 1),
    },
  )
}

test fail_finalize_without_minting_grant_token() fail {
  run_finalize(
    met(),
    Transaction {
      ..finalize_tx(met(), expected_grant(met())),
      mint: assets.from_asset(crowdfund_hash, cid(), -1),
    },
  )
}

// --- close --------------------------------------------------------------------

fn emptied() -> CrowdfundDatum {
  base_datum()
}

fn close_tx(datum: CrowdfundDatum) -> Transaction {
  spend_tx(
    datum,
    [],
    assets.from_asset(crowdfund_hash, cid(), -1),
    after_deadline(),
    [creator_key],
  )
}

test success_close_after_everyone_is_refunded() {
  run(emptied(), Close, close_tx(emptied()))
}

test fail_close_before_deadline() fail {
  run(
    emptied(),
    Close,
    Transaction {
      ..close_tx(emptied()),
      validity_range: interval.between(deadline - 1, deadline + 1_000),
    },
  )
}

test fail_close_with_contributions_left() fail {
  run(with_raised(1), Close, close_tx(with_raised(1)))
}

test fail_close_with_matching_left() fail {
  let datum = sponsored(base_datum(), match_amount)
  run(datum, Close, close_tx(datum))
}

test fail_close_without_creator_signature() fail {
  run(
    emptied(),
    Close,
    Transaction { ..close_tx(emptied()), extra_signatories: [] },
  )
}

test fail_close_without_burning_state_token() fail {
  run(
    emptied(),
    Close,
    Transaction { ..close_tx(emptied()), mint: assets.zero },
  )
}

// --- encoding shared with the off-chain code ----------------------------------

// The same datums are built by off-chain/src/crowdfund.test.ts and
// vesting.test.ts, which pin the same hashes: both sides encode them alike, so
// the grant the off-chain finalize builds is the one this validator expects.
fn sample_crowdfund(matching: Option<Matching>) -> CrowdfundDatum {
  CrowdfundDatum {
    crowdfund_id: #"1111111111111111111111111111111111111111111111111111111111111111",
    creator: key_address(creator_key),
    asset_policy: token_policy,
    asset_name: token_name,
    goal: 1_000_000,
    deadline: 100_000,
    raised: 1_200_000,
    vest_cliff: 10_000,
    vest_duration: 50_000,
    matching,
    fee_bps: 100,
    fee_address: helpers.test_fee_address(),
  }
}

fn sample_grant(cancellable: Bool) -> GrantDatum {
  GrantDatum {
    grant_id: #"2222222222222222222222222222222222222222222222222222222222222222",
    grantor: key_address(creator_key),
    beneficiary: key_address(creator_key),
    asset_policy: token_policy,
    asset_name: token_name,
    total: 1_500_000,
    claimed: 0,
    start: 100_000,
    cliff: 110_000,
    end: 150_000,
    cancellable,
    fee_bps: 100,
    fee_address: helpers.test_fee_address(),
  }
}

fn data_hash(data: Data) -> ByteArray {
  blake2b_256(cbor.serialise(data))
}

test datums_match_the_off_chain_encoding() {
  let matching = Some(
    Matching { sponsor: key_address(sponsor_key), amount: 300_000 },
  )
  and {
    data_hash(sample_crowdfund(matching)) == #"8d728800363f9edf4d13fc88e353531e37ca363f7aaff9378f73575979761951",
    data_hash(sample_crowdfund(None)) == #"1c18c980f7c98d7165058d679d85799ab1b6c4fe57dc3ae98d82ef7afdab07bb",
    data_hash(sample_grant(False)) == #"1470c1ebf7f7a89a63b04e66722c6bab7149b1c01e713c23d84886973f5f2d6c",
    data_hash(sample_grant(True)) == #"5598de66ba05beb394976bba3168798dcb2eeea97777efdbe01ff94bde7673f2",
  }
}

test receipt_name_is_a_28_byte_prefix_of_the_id() {
  and {
    receipt_name(cid()) == bytearray.take(cid(), 28),
    bytearray.length(receipt()) == 28,
    bytearray.length(cid()) == state_token_name_length,
  }
}

// --- inputs without a state token ---------------------------------------------

/// The same UTxO without its state token: what anyone can send to the script
/// address with a forged datum.
fn without_state_token(datum: CrowdfundDatum) -> Input {
  Input {
    output_reference: own_ref(),
    output: fund_output(datum)
      |> with_value(
          assets.from_lovelace(2_000_000)
            |> assets.add(
                token_policy,
                token_name,
                datum.raised + matched(datum),
              ),
        ),
  }
}

test fail_finalize_input_without_state_token() fail {
  run_finalize(
    met(),
    Transaction {
      ..finalize_tx(met(), expected_grant(met())),
      inputs: [without_state_token(met())],
    },
  )
}

test fail_close_input_without_state_token() fail {
  run(
    emptied(),
    Close,
    Transaction {
      ..close_tx(emptied()),
      inputs: [without_state_token(emptied())],
    },
  )
}
