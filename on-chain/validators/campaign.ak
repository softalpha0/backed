use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/interval.{Finite, is_entirely_after}
use aiken/merkle_patricia_forestry.{Leaf} as mpf
use aiken/merkle_patricia_forestry/helpers.{nibble} as mpf_helpers
use aiken/option
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use contracts_library/authorization.{is_authorized}
use contracts_library/dao/utils.{token_name_from_ref}
use fee.{fee_for}
use helpers
use payout.{address_is, distinct_outputs, pays}
use protocol_settings.{BackedParams}
use vault.{
  ActivateRoot, BurnVault, Claim, CreateVault, Fund, PendingRoot, PostRoot,
  Reclaim, RejectRoot, VaultDatum, VaultMintRedeemer, VaultSpendRedeemer,
  empty_root, encode_amount, max_rejections, min_rejections,
}

// Incentives vault: a sponsor locks a reward token, an operator posts merkle
// roots of cumulative entitlements, and users claim against a root once its
// dispute delay has passed. A guardian may reject a pending root a limited
// number of times. The sponsor reclaims what is left after `end + grace`.
//
// One script does both jobs: its mint handler creates and burns the vault's
// state token (policy id = this script's hash), and its spend handler guards
// the vault. Settings is read only to create and fund a vault; nothing that
// pays out depends on it.

validator campaign(settings_policy: PolicyId, settings_token_name: AssetName) {
  mint(redeemer: VaultMintRedeemer, own_policy: PolicyId, tx: Transaction) {
    when redeemer is {
      CreateVault { seed, out_ix } ->
        validate_create(
          settings_policy,
          settings_token_name,
          seed,
          out_ix,
          own_policy,
          tx,
        )
      // When a vault may be closed is decided by the spend handler.
      BurnVault ->
        assets.tokens(tx.mint, own_policy)
          |> dict.values
          |> list.all(fn(quantity) { quantity == -1 })
    }
  }

  spend(
    datum: Option<VaultDatum>,
    redeemer: VaultSpendRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    expect Some(Input { output: own_output, .. }) = find_input(
      tx.inputs,
      own_ref,
    )
    expect Script(own_policy) = own_output.address.payment_credential
    // Only UTxOs created through `CreateVault` hold a state token.
    expect assets.quantity_of(own_output.value, own_policy, datum.vault_id) == 1
    let vault = Vault { datum, output: own_output, policy: own_policy }
    when redeemer is {
      Fund { amount } ->
        validate_fund(settings_policy, settings_token_name, vault, amount, tx)
      PostRoot { root } -> validate_post_root(vault, root, tx)
      ActivateRoot -> validate_activate(vault, tx)
      RejectRoot -> validate_reject(vault, tx)
      Claim {
        key,
        entitlement,
        entitlement_proof,
        claimed_before,
        claimed_proof,
        payout_ix,
        fee_ix,
      } ->
        validate_claim(
          vault,
          key,
          entitlement,
          entitlement_proof,
          claimed_before,
          claimed_proof,
          payout_ix,
          fee_ix,
          tx,
        )
      Reclaim { payout_ix } -> validate_reclaim(vault, payout_ix, tx)
    }
  }

  else(_) {
    fail
  }
}

/// The vault UTxO being spent.
type Vault {
  datum: VaultDatum,
  output: Output,
  policy: PolicyId,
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
  let vault_id = token_name_from_ref(seed)
  expect Some(_) = find_input(tx.inputs, seed)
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
  expect datum: VaultDatum = raw_datum
  let funded = assets.quantity_of(value, datum.asset_policy, datum.asset_name)
  let locked = assets.from_asset(datum.asset_policy, datum.asset_name, funded)
    |> assets.add(own_policy, vault_id, 1)
  and {
    !params.pause_protocol,
    minted_name == vault_id,
    minted_quantity == 1,
    address.payment_credential == Script(own_policy),
    datum.vault_id == vault_id,
    datum.guardian != datum.operator,
    datum.rejections_left >= min_rejections,
    datum.rejections_left <= max_rejections,
    datum.asset_policy != assets.ada_policy_id,
    datum.asset_policy != own_policy,
    datum.epoch_budget > 0,
    datum.start < datum.end,
    datum.epoch_length > 0,
    datum.dispute_delay > 0,
    datum.grace > datum.dispute_delay,
    datum.active_root == empty_root(),
    datum.pending == None,
    datum.claimed_root == empty_root(),
    fee.is_frozen_from(datum.fee_bps, datum.fee_address, params),
    funded > 0,
    // The reward token and the state token, plus any ada.
    assets.match(value, locked, >=),
  }
}

fn validate_fund(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  vault: Vault,
  amount: Int,
  tx: Transaction,
) -> Bool {
  let params = protocol_settings.read(tx, settings_policy, settings_token_name)
  expect Finite(upper) = tx.validity_range.upper_bound.bound_type
  let datum = vault.datum
  and {
    !params.pause_protocol,
    amount > 0,
    upper < datum.end,
    continues(vault, tx.outputs, datum, amount),
  }
}

fn validate_post_root(vault: Vault, root: ByteArray, tx: Transaction) -> Bool {
  let datum = vault.datum
  expect Finite(lower) = tx.validity_range.lower_bound.bound_type
  expect Finite(upper) = tx.validity_range.upper_bound.bound_type
  // Measured from the upper bound, the latest moment the transaction can be
  // included, so the operator cannot shorten the delay.
  let claimable_at = upper + datum.dispute_delay
  // A matured pending root is promoted, never dropped. One still in its delay
  // is replaced. A range that does not settle which is the case is refused.
  expect Some(active_root) = when datum.pending is {
    None -> Some(datum.active_root)
    Some(pending) ->
      if lower >= pending.claimable_at {
        Some(pending.root)
      } else if upper < pending.claimable_at {
        Some(datum.active_root)
      } else {
        None
      }
  }
  let posted = VaultDatum {
    ..datum,
    active_root,
    pending: Some(PendingRoot { root, claimable_at }),
  }
  and {
    is_authorized(datum.operator, tx.extra_signatories, tx.withdrawals),
    claimable_at < datum.end + datum.grace,
    continues(vault, tx.outputs, posted, 0),
  }
}

fn validate_activate(vault: Vault, tx: Transaction) -> Bool {
  let datum = vault.datum
  expect Some(PendingRoot { root, claimable_at }) = datum.pending
  expect Finite(lower) = tx.validity_range.lower_bound.bound_type
  and {
    lower >= claimable_at,
    continues(
      vault,
      tx.outputs,
      VaultDatum { ..datum, active_root: root, pending: None },
      0,
    ),
  }
}

fn validate_reject(vault: Vault, tx: Transaction) -> Bool {
  let datum = vault.datum
  expect Some(PendingRoot { claimable_at, .. }) = datum.pending
  expect Finite(upper) = tx.validity_range.upper_bound.bound_type
  let rejected = VaultDatum {
    ..datum,
    pending: None,
    rejections_left: datum.rejections_left - 1,
  }
  and {
    is_authorized(datum.guardian, tx.extra_signatories, tx.withdrawals),
    datum.rejections_left > 0,
    upper < claimable_at,
    continues(vault, tx.outputs, rejected, 0),
  }
}

fn validate_claim(
  vault: Vault,
  key: ByteArray,
  entitlement: Int,
  entitlement_proof: mpf.Proof,
  claimed_before: Option<Int>,
  claimed_proof: mpf.Proof,
  payout_ix: Int,
  fee_ix: Int,
  tx: Transaction,
) -> Bool {
  let datum = vault.datum
  let amount = entitlement - option.or_else(claimed_before, 0)
  let fee = fee_for(amount, datum.fee_bps)
  let payout = amount - fee
  let claimed = mpf.from_root(datum.claimed_root)
  // A first claim must prove the key is absent; later ones its current total.
  let claimed_after = when claimed_before is {
    None -> mpf.insert(claimed, key, encode_amount(entitlement), claimed_proof)
    Some(before) ->
      mpf.update(
        claimed,
        key,
        claimed_proof,
        encode_amount(before),
        encode_amount(entitlement),
      )
  }
  let to_key = fn(address: Address) {
    address.payment_credential == VerificationKey(key)
  }
  and {
    is_authorized(VerificationKey(key), tx.extra_signatories, tx.withdrawals),
    amount > 0,
    mpf.from_root(datum.active_root)
      |> mpf.has(key, encode_amount(entitlement), entitlement_proof),
    distinct_outputs([(payout_ix, payout), (fee_ix, fee)]),
    pays_asset(tx.outputs, payout_ix, to_key, datum, payout),
    pays_asset(tx.outputs, fee_ix, address_is(datum.fee_address), datum, fee),
    continues(
      vault,
      tx.outputs,
      VaultDatum { ..datum, claimed_root: mpf.root(claimed_after) },
      -amount,
    ),
  }
}

fn validate_reclaim(vault: Vault, payout_ix: Int, tx: Transaction) -> Bool {
  let datum = vault.datum
  let remaining = assets.quantity_of(
    vault.output.value,
    datum.asset_policy,
    datum.asset_name,
  )
  and {
    is_authorized(
      datum.sponsor.payment_credential,
      tx.extra_signatories,
      tx.withdrawals,
    ),
    // Strictly after `end + grace` for every slot the range allows.
    is_entirely_after(tx.validity_range, datum.end + datum.grace),
    pays_asset(
      tx.outputs,
      payout_ix,
      address_is(datum.sponsor),
      datum,
      remaining,
    ),
    assets.quantity_of(tx.mint, vault.policy, datum.vault_id) == -1,
  }
}

/// The output at `ix` pays at least `amount` of the reward token to an address
/// accepted by `to`, tagged with the vault's id.
fn pays_asset(
  outputs: List<Output>,
  ix: Int,
  to: fn(Address) -> Bool,
  datum: VaultDatum,
  amount: Int,
) -> Bool {
  pays(
    outputs,
    ix,
    to,
    datum.vault_id,
    datum.asset_policy,
    datum.asset_name,
    amount,
  )
}

/// Exactly one output carries the state token: it sits at the same address,
/// holds `new_datum`, has no reference script, and holds the input's value
/// with the reward token changed by `delta` (ada may only grow).
fn continues(
  vault: Vault,
  outputs: List<Output>,
  new_datum: VaultDatum,
  delta: Int,
) -> Bool {
  expect [continuing] = list.filter(
    outputs,
    fn(output) {
      assets.quantity_of(output.value, vault.policy, vault.datum.vault_id) > 0
    },
  )
  let expected: Assets = assets.add(
    vault.output.value,
    vault.datum.asset_policy,
    vault.datum.asset_name,
    delta,
  )
  and {
    continuing.address == vault.output.address,
    continuing.datum == InlineDatum(new_datum),
    continuing.reference_script == None,
    assets.match(continuing.value, expected, >=),
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const campaign_hash =
  #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const token_policy = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const token_name = "RWD"

const sponsor_key = #"5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b"

const operator_key = #"0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b"

const guardian_key = #"9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a"

const alice = #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

const bob = #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

const funded = 1_000_000

const end = 100_000

const dispute_delay = 5_000

const grace = 50_000

fn seed() -> OutputReference {
  helpers.mock_output_reference(1)
}

fn own_ref() -> OutputReference {
  helpers.mock_output_reference(2)
}

fn vid() -> AssetName {
  token_name_from_ref(seed())
}

fn key_address(key: ByteArray) -> Address {
  address.from_verification_key(key)
}

fn base_datum() -> VaultDatum {
  VaultDatum {
    vault_id: vid(),
    sponsor: key_address(sponsor_key),
    operator: VerificationKey(operator_key),
    guardian: VerificationKey(guardian_key),
    rejections_left: 2,
    asset_policy: token_policy,
    asset_name: token_name,
    qualifying_policy: #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    qualifying_name: "HOLD",
    epoch_budget: 100_000,
    start: 0,
    end,
    epoch_length: 10_000,
    dispute_delay,
    grace,
    active_root: empty_root(),
    pending: None,
    claimed_root: empty_root(),
    fee_bps: helpers.test_fee_bps,
    fee_address: helpers.test_fee_address(),
  }
}

fn vault_value(datum: VaultDatum, amount: Int) -> Assets {
  assets.from_lovelace(2_000_000)
    |> assets.add(datum.asset_policy, datum.asset_name, amount)
    |> assets.add(campaign_hash, datum.vault_id, 1)
}

fn vault_output(datum: VaultDatum, amount: Int) -> Output {
  Output {
    address: address.from_script(campaign_hash),
    value: vault_value(datum, amount),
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

fn with_outputs(tx: Transaction, outputs: List<Output>) -> Transaction {
  Transaction { ..tx, outputs }
}

// --- trie helpers -------------------------------------------------------------

/// A trie holding the single entry `key -> amount`; its proof is `[]`.
fn single(key: ByteArray, amount: Int) -> ByteArray {
  mpf.root(mpf.insert(mpf.empty, key, encode_amount(amount), []))
}

fn common_nibbles(a: ByteArray, b: ByteArray, i: Int) -> Int {
  if i < 64 && nibble(a, i) == nibble(b, i) {
    common_nibbles(a, b, i + 1)
  } else {
    i
  }
}

/// Proof for `key` in a trie whose only other entry is `other -> amount`.
fn beside(key: ByteArray, other: ByteArray, amount: Int) -> mpf.Proof {
  let path = blake2b_256(key)
  let other_path = blake2b_256(other)
  [
    Leaf {
      skip: common_nibbles(path, other_path, 0),
      key: other_path,
      value: blake2b_256(encode_amount(amount)),
    },
  ]
}

/// The trie `{a -> amount_a, b -> amount_b}`.
fn pair(a: ByteArray, amount_a: Int, b: ByteArray, amount_b: Int) -> ByteArray {
  mpf.from_root(single(a, amount_a))
    |> mpf.insert(b, encode_amount(amount_b), beside(b, a, amount_a))
    |> mpf.root
}

test two_entry_trie_helpers_agree_with_the_library() {
  let ab = pair(alice, 600_000, bob, 300_000)
  and {
    ab == pair(bob, 300_000, alice, 600_000),
    mpf.from_root(ab)
      |> mpf.has(alice, encode_amount(600_000), beside(alice, bob, 300_000)),
    mpf.from_root(ab)
      |> mpf.has(bob, encode_amount(300_000), beside(bob, alice, 600_000)),
    !(mpf.from_root(ab)
      |> mpf.has(bob, encode_amount(300_001), beside(bob, alice, 600_000))),
  }
}

// The same roots are pinned in off-chain/src/entitlements.test.ts, which builds
// them with the JS library: posted roots and proofs agree on both sides.
test trie_roots_match_the_off_chain_attribution() {
  and {
    single(alice, 600_000) == #"f3320535c4d087aa3ea1d3b445ce381ac92032ee191a9485b46520d43a4dc721",
    pair(alice, 800_000, bob, 300_000) == #"1f3f78e769062096a322e82d82822cf78afa79913d8f8a02eb756bcda2a48d6a",
    empty_root() == #"0000000000000000000000000000000000000000000000000000000000000000",
  }
}

// --- create -------------------------------------------------------------------

fn create_tx(datum: VaultDatum) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [helpers.mock_input(seed())],
    mint: assets.from_asset(campaign_hash, vid(), 1),
    outputs: [vault_output(datum, funded)],
  }
    |> helpers.with_settings(False)
}

fn run_create(tx: Transaction) -> Bool {
  campaign.mint(
    helpers.test_settings_policy,
    helpers.test_settings_token_name,
    CreateVault { seed: seed(), out_ix: 0 },
    campaign_hash,
    tx,
  )
}

test success_create_vault() {
  run_create(create_tx(base_datum()))
}

test success_create_with_sponsor_as_guardian() {
  run_create(
    create_tx(
      VaultDatum { ..base_datum(), guardian: VerificationKey(sponsor_key) },
    ),
  )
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
      mint: assets.from_asset(campaign_hash, "other", 1),
    },
  )
}

test fail_create_minting_two_state_tokens() fail {
  run_create(
    Transaction {
      ..create_tx(base_datum()),
      mint: assets.from_asset(campaign_hash, vid(), 2),
    },
  )
}

test fail_create_when_paused() fail {
  run_create(create_tx(base_datum()) |> helpers.with_settings(True))
}

test fail_create_without_settings_reference() fail {
  run_create(Transaction { ..create_tx(base_datum()), reference_inputs: [] })
}

test fail_create_with_guardian_equal_to_operator() fail {
  run_create(
    create_tx(
      VaultDatum { ..base_datum(), guardian: VerificationKey(operator_key) },
    ),
  )
}

test fail_create_with_zero_rejections() fail {
  run_create(create_tx(VaultDatum { ..base_datum(), rejections_left: 0 }))
}

test fail_create_with_four_rejections() fail {
  run_create(create_tx(VaultDatum { ..base_datum(), rejections_left: 4 }))
}

test fail_create_with_ada_as_asset() fail {
  let datum = VaultDatum { ..base_datum(), asset_policy: #"", asset_name: #"" }
  run_create(
    Transaction {
      ..create_tx(datum),
      outputs: [
        Output {
          ..vault_output(datum, 0),
          value: assets.from_lovelace(funded)
            |> assets.add(campaign_hash, vid(), 1),
        },
      ],
    },
  )
}

test fail_create_rewarding_a_state_token() fail {
  let datum = VaultDatum {
    ..base_datum(),
    asset_policy: campaign_hash,
    asset_name: "x",
  }
  run_create(create_tx(datum))
}

test fail_create_with_zero_epoch_budget() fail {
  run_create(create_tx(VaultDatum { ..base_datum(), epoch_budget: 0 }))
}

test fail_create_with_end_not_after_start() fail {
  run_create(create_tx(VaultDatum { ..base_datum(), start: end }))
}

test fail_create_with_zero_epoch_length() fail {
  run_create(create_tx(VaultDatum { ..base_datum(), epoch_length: 0 }))
}

test fail_create_with_zero_dispute_delay() fail {
  run_create(create_tx(VaultDatum { ..base_datum(), dispute_delay: 0 }))
}

test fail_create_with_grace_not_above_dispute_delay() fail {
  run_create(create_tx(VaultDatum { ..base_datum(), grace: dispute_delay }))
}

test fail_create_with_active_root_set() fail {
  run_create(
    create_tx(VaultDatum { ..base_datum(), active_root: single(alice, funded) }),
  )
}

test fail_create_with_pending_root() fail {
  let pending = Some(
    PendingRoot { root: single(alice, funded), claimable_at: 0 },
  )
  run_create(create_tx(VaultDatum { ..base_datum(), pending }))
}

test fail_create_with_claimed_root_set() fail {
  run_create(
    create_tx(VaultDatum { ..base_datum(), claimed_root: single(alice, 1) }),
  )
}

test fail_create_with_fee_below_settings() fail {
  run_create(create_tx(VaultDatum { ..base_datum(), fee_bps: 0 }))
}

test fail_create_with_fee_address_not_from_settings() fail {
  run_create(
    create_tx(
      VaultDatum { ..base_datum(), fee_address: key_address(sponsor_key) },
    ),
  )
}

test fail_create_with_fee_above_max() fail {
  let params = BackedParams { ..helpers.test_params(False), fee_bps: 501 }
  run_create(
    Transaction {
      ..create_tx(VaultDatum { ..base_datum(), fee_bps: 501 }),
      reference_inputs: [helpers.mock_settings_input_with(params)],
    },
  )
}

test fail_create_without_funds() fail {
  let datum = base_datum()
  run_create(
    Transaction { ..create_tx(datum), outputs: [vault_output(datum, 0)] },
  )
}

test fail_create_with_unlisted_tokens() fail {
  let datum = base_datum()
  run_create(
    Transaction {
      ..create_tx(datum),
      outputs: [
        Output {
          ..vault_output(datum, funded),
          value: vault_value(datum, funded)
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
      outputs: [
        Output {
          ..vault_output(datum, funded),
          address: key_address(sponsor_key),
        },
      ],
    },
  )
}

test fail_create_with_reference_script() fail {
  let datum = base_datum()
  run_create(
    Transaction {
      ..create_tx(datum),
      outputs: [
        Output { ..vault_output(datum, funded), reference_script: Some(#"00") },
      ],
    },
  )
}

test fail_create_with_vault_id_not_from_seed() fail {
  let datum = base_datum()
  run_create(
    Transaction {
      ..create_tx(datum),
      outputs: [
        Output {
          ..vault_output(datum, funded),
          datum: InlineDatum(VaultDatum { ..datum, vault_id: "forged" }),
        },
      ],
    },
  )
}

test fail_burn_redeemer_minting_a_token() fail {
  campaign.mint(
    helpers.test_settings_policy,
    helpers.test_settings_token_name,
    BurnVault,
    campaign_hash,
    Transaction {
      ..placeholder,
      mint: assets.from_asset(campaign_hash, vid(), 1),
    },
  )
}

// --- spend helpers ------------------------------------------------------------

/// Spends a vault holding `amount` with `datum`, producing `outputs`.
fn spend_tx(
  datum: VaultDatum,
  amount: Int,
  outputs: List<Output>,
  range: interval.Interval,
  signers: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input { output_reference: own_ref(), output: vault_output(datum, amount) },
    ],
    outputs,
    validity_range: range,
    extra_signatories: signers,
  }
}

fn run(datum: VaultDatum, redeemer: VaultSpendRedeemer, tx: Transaction) -> Bool {
  campaign.spend(
    helpers.test_settings_policy,
    helpers.test_settings_token_name,
    Some(datum),
    redeemer,
    own_ref(),
    tx,
  )
}

// --- fund ---------------------------------------------------------------------

fn fund_tx(datum: VaultDatum, amount: Int) -> Transaction {
  spend_tx(
    datum,
    funded,
    [vault_output(datum, funded + amount)],
    interval.between(1_000, end - 1),
    [],
  )
    |> helpers.with_settings(False)
}

test success_fund_vault_by_anyone() {
  run(base_datum(), Fund { amount: 5_000 }, fund_tx(base_datum(), 5_000))
}

test fail_fund_when_paused() fail {
  run(
    base_datum(),
    Fund { amount: 5_000 },
    fund_tx(base_datum(), 5_000) |> helpers.with_settings(True),
  )
}

test fail_fund_without_settings_reference() fail {
  run(
    base_datum(),
    Fund { amount: 5_000 },
    Transaction { ..fund_tx(base_datum(), 5_000), reference_inputs: [] },
  )
}

test fail_fund_zero_amount() fail {
  run(base_datum(), Fund { amount: 0 }, fund_tx(base_datum(), 0))
}

test fail_fund_at_or_after_end() fail {
  run(
    base_datum(),
    Fund { amount: 5_000 },
    Transaction {
      ..fund_tx(base_datum(), 5_000),
      validity_range: interval.between(1_000, end),
    },
  )
}

test fail_fund_without_upper_bound() fail {
  run(
    base_datum(),
    Fund { amount: 5_000 },
    Transaction {
      ..fund_tx(base_datum(), 5_000),
      validity_range: interval.after(1_000),
    },
  )
}

test fail_fund_adding_less_than_amount() fail {
  run(base_datum(), Fund { amount: 5_000 }, fund_tx(base_datum(), 4_999))
}

test fail_fund_changing_datum() fail {
  let datum = base_datum()
  let tx = fund_tx(datum, 5_000)
  let changed = vault_output(
    VaultDatum { ..datum, sponsor: key_address(bob) },
    funded + 5_000,
  )
  run(datum, Fund { amount: 5_000 }, tx |> with_outputs([changed]))
}

// --- post root ----------------------------------------------------------------

const post_upper = 20_000

fn root_a() -> ByteArray {
  single(alice, 600_000)
}

fn root_b() -> ByteArray {
  pair(alice, 800_000, bob, 300_000)
}

fn post_tx(datum: VaultDatum, after: VaultDatum, lower: Int) -> Transaction {
  spend_tx(
    datum,
    funded,
    [vault_output(after, funded)],
    interval.between(lower, post_upper),
    [operator_key],
  )
}

fn pending(root: ByteArray, claimable_at: Int) -> Option<PendingRoot> {
  Some(PendingRoot { root, claimable_at })
}

test success_post_first_root() {
  let datum = base_datum()
  let after = VaultDatum {
    ..datum,
    pending: pending(root_a(), post_upper + dispute_delay),
  }
  run(datum, PostRoot { root: root_a() }, post_tx(datum, after, 10_000))
}

test success_post_root_replacing_pending_in_delay() {
  let datum = VaultDatum { ..base_datum(), pending: pending(root_a(), 30_000) }
  let after = VaultDatum {
    ..datum,
    pending: pending(root_b(), post_upper + dispute_delay),
  }
  run(datum, PostRoot { root: root_b() }, post_tx(datum, after, 10_000))
}

test success_post_root_promoting_matured_pending() {
  let datum = VaultDatum { ..base_datum(), pending: pending(root_a(), 10_000) }
  let after = VaultDatum {
    ..datum,
    active_root: root_a(),
    pending: pending(root_b(), post_upper + dispute_delay),
  }
  run(datum, PostRoot { root: root_b() }, post_tx(datum, after, 10_000))
}

test fail_post_root_dropping_matured_pending() fail {
  // The pending root has matured; the operator tries to replace it.
  let datum = VaultDatum { ..base_datum(), pending: pending(root_a(), 10_000) }
  let after = VaultDatum {
    ..datum,
    pending: pending(root_b(), post_upper + dispute_delay),
  }
  run(datum, PostRoot { root: root_b() }, post_tx(datum, after, 10_000))
}

test fail_post_root_with_range_straddling_maturity() fail {
  let datum = VaultDatum { ..base_datum(), pending: pending(root_a(), 15_000) }
  let after = VaultDatum {
    ..datum,
    pending: pending(root_b(), post_upper + dispute_delay),
  }
  run(datum, PostRoot { root: root_b() }, post_tx(datum, after, 10_000))
}

test fail_post_root_without_operator_signature() fail {
  let datum = base_datum()
  let after = VaultDatum {
    ..datum,
    pending: pending(root_a(), post_upper + dispute_delay),
  }
  run(
    datum,
    PostRoot { root: root_a() },
    Transaction {
      ..post_tx(datum, after, 10_000),
      extra_signatories: [guardian_key],
    },
  )
}

test fail_post_root_with_shortened_dispute_delay() fail {
  let datum = base_datum()
  let after = VaultDatum {
    ..datum,
    pending: pending(root_a(), post_upper + dispute_delay - 1),
  }
  run(datum, PostRoot { root: root_a() }, post_tx(datum, after, 10_000))
}

test fail_post_root_claimable_after_end_plus_grace() fail {
  let datum = base_datum()
  let upper = end + grace - dispute_delay
  let after = VaultDatum { ..datum, pending: pending(root_a(), end + grace) }
  run(
    datum,
    PostRoot { root: root_a() },
    Transaction {
      ..post_tx(datum, after, 10_000),
      validity_range: interval.between(10_000, upper),
    },
  )
}

test fail_post_root_without_upper_bound() fail {
  let datum = base_datum()
  let after = VaultDatum {
    ..datum,
    pending: pending(root_a(), post_upper + dispute_delay),
  }
  run(
    datum,
    PostRoot { root: root_a() },
    Transaction {
      ..post_tx(datum, after, 10_000),
      validity_range: interval.after(10_000),
    },
  )
}

test fail_post_root_changing_claimed_root() fail {
  let datum = base_datum()
  let after = VaultDatum {
    ..datum,
    pending: pending(root_a(), post_upper + dispute_delay),
    claimed_root: single(alice, 1),
  }
  run(datum, PostRoot { root: root_a() }, post_tx(datum, after, 10_000))
}

test fail_post_root_taking_funds() fail {
  let datum = base_datum()
  let after = VaultDatum {
    ..datum,
    pending: pending(root_a(), post_upper + dispute_delay),
  }
  run(
    datum,
    PostRoot { root: root_a() },
    post_tx(datum, after, 10_000)
      |> with_outputs([vault_output(after, funded - 1)]),
  )
}

// --- activate root ------------------------------------------------------------

fn activate_tx(datum: VaultDatum, after: VaultDatum, lower: Int) -> Transaction {
  spend_tx(
    datum,
    funded,
    [vault_output(after, funded)],
    interval.after(lower),
    [],
  )
}

test success_activate_matured_root_by_anyone() {
  let datum = VaultDatum { ..base_datum(), pending: pending(root_a(), 30_000) }
  let after = VaultDatum { ..datum, active_root: root_a(), pending: None }
  run(datum, ActivateRoot, activate_tx(datum, after, 30_000))
}

test success_activate_while_paused() {
  let datum = VaultDatum { ..base_datum(), pending: pending(root_a(), 30_000) }
  let after = VaultDatum { ..datum, active_root: root_a(), pending: None }
  run(
    datum,
    ActivateRoot,
    activate_tx(datum, after, 30_000) |> helpers.with_settings(True),
  )
}

test fail_activate_before_dispute_delay() fail {
  let datum = VaultDatum { ..base_datum(), pending: pending(root_a(), 30_000) }
  let after = VaultDatum { ..datum, active_root: root_a(), pending: None }
  run(datum, ActivateRoot, activate_tx(datum, after, 29_999))
}

test fail_activate_without_pending_root() fail {
  let datum = base_datum()
  run(datum, ActivateRoot, activate_tx(datum, datum, 30_000))
}

test fail_activate_changing_other_fields() fail {
  let datum = VaultDatum { ..base_datum(), pending: pending(root_a(), 30_000) }
  let after = VaultDatum {
    ..datum,
    active_root: root_a(),
    pending: None,
    rejections_left: 3,
  }
  run(datum, ActivateRoot, activate_tx(datum, after, 30_000))
}

test fail_activate_taking_funds() fail {
  let datum = VaultDatum { ..base_datum(), pending: pending(root_a(), 30_000) }
  let after = VaultDatum { ..datum, active_root: root_a(), pending: None }
  run(
    datum,
    ActivateRoot,
    activate_tx(datum, after, 30_000)
      |> with_outputs([vault_output(after, funded - 1)]),
  )
}

// --- reject root --------------------------------------------------------------

fn reject_tx(
  datum: VaultDatum,
  after: VaultDatum,
  upper: Int,
  signer: ByteArray,
) -> Transaction {
  spend_tx(
    datum,
    funded,
    [vault_output(after, funded)],
    interval.between(0, upper),
    [signer],
  )
}

fn rejected(datum: VaultDatum) -> VaultDatum {
  VaultDatum {
    ..datum,
    pending: None,
    rejections_left: datum.rejections_left - 1,
  }
}

test success_reject_pending_root() {
  let datum = VaultDatum { ..base_datum(), pending: pending(root_a(), 30_000) }
  run(
    datum,
    RejectRoot,
    reject_tx(datum, rejected(datum), 29_999, guardian_key),
  )
}

test success_reject_while_paused() {
  let datum = VaultDatum { ..base_datum(), pending: pending(root_a(), 30_000) }
  run(
    datum,
    RejectRoot,
    reject_tx(datum, rejected(datum), 29_999, guardian_key)
      |> helpers.with_settings(True),
  )
}

test fail_reject_without_guardian_signature() fail {
  let datum = VaultDatum { ..base_datum(), pending: pending(root_a(), 30_000) }
  run(
    datum,
    RejectRoot,
    reject_tx(datum, rejected(datum), 29_999, operator_key),
  )
}

test fail_reject_after_root_matured() fail {
  let datum = VaultDatum { ..base_datum(), pending: pending(root_a(), 30_000) }
  run(
    datum,
    RejectRoot,
    reject_tx(datum, rejected(datum), 30_000, guardian_key),
  )
}

test fail_reject_without_upper_bound() fail {
  let datum = VaultDatum { ..base_datum(), pending: pending(root_a(), 30_000) }
  run(
    datum,
    RejectRoot,
    Transaction {
      ..reject_tx(datum, rejected(datum), 29_999, guardian_key),
      validity_range: interval.after(0),
    },
  )
}

test fail_reject_at_zero_rejections_left() fail {
  let datum = VaultDatum {
    ..base_datum(),
    rejections_left: 0,
    pending: pending(root_a(), 30_000),
  }
  run(
    datum,
    RejectRoot,
    reject_tx(
      datum,
      VaultDatum { ..datum, pending: None },
      29_999,
      guardian_key,
    ),
  )
}

test fail_reject_without_decrementing() fail {
  let datum = VaultDatum { ..base_datum(), pending: pending(root_a(), 30_000) }
  run(
    datum,
    RejectRoot,
    reject_tx(
      datum,
      VaultDatum { ..datum, pending: None },
      29_999,
      guardian_key,
    ),
  )
}

test fail_reject_without_pending_root() fail {
  let datum = base_datum()
  run(
    datum,
    RejectRoot,
    reject_tx(datum, rejected(datum), 29_999, guardian_key),
  )
}

test fail_reject_changing_other_fields() fail {
  let datum = VaultDatum { ..base_datum(), pending: pending(root_a(), 30_000) }
  run(
    datum,
    RejectRoot,
    reject_tx(
      datum,
      VaultDatum { ..rejected(datum), active_root: root_a() },
      29_999,
      guardian_key,
    ),
  )
}

/// A sponsor acting as guardian with two rejections: rejects two roots, then
/// the operator posts a third.
fn sponsor_guarded() -> VaultDatum {
  VaultDatum {
    ..base_datum(),
    guardian: VerificationKey(sponsor_key),
    rejections_left: 2,
    pending: pending(root_a(), 30_000),
  }
}

fn sponsor_rejects(datum: VaultDatum) -> Bool {
  run(datum, RejectRoot, reject_tx(datum, rejected(datum), 29_999, sponsor_key))
}

test success_sponsor_guardian_rejects_up_to_the_cap() {
  let first = sponsor_guarded()
  let second = VaultDatum {
    ..rejected(first),
    pending: pending(root_b(), 30_000),
  }
  sponsor_rejects(first) && sponsor_rejects(second)
}

test fail_sponsor_guardian_rejecting_past_the_cap() fail {
  let first = sponsor_guarded()
  let second = VaultDatum {
    ..rejected(first),
    pending: pending(root_b(), 30_000),
  }
  let third = VaultDatum {
    ..rejected(second),
    pending: pending(root_a(), 30_000),
  }
  expect sponsor_rejects(first)
  expect sponsor_rejects(second)
  sponsor_rejects(third)
}

// --- claim --------------------------------------------------------------------

// Alice is entitled to 600_000 in `root_a`; 1% fee = 6_000.
fn claim_tx(
  datum: VaultDatum,
  after: VaultDatum,
  key: ByteArray,
  amount: Int,
) -> Transaction {
  let fee = fee_for(amount, datum.fee_bps)
  spend_tx(
    datum,
    funded,
    [
      vault_output(after, funded - amount),
      payment(key_address(key), amount - fee, datum.vault_id),
      payment(datum.fee_address, fee, datum.vault_id),
    ],
    interval.after(40_000),
    [key],
  )
}

fn first_claim() -> (VaultDatum, VaultDatum, VaultSpendRedeemer) {
  let datum = VaultDatum { ..base_datum(), active_root: root_a() }
  let after = VaultDatum { ..datum, claimed_root: single(alice, 600_000) }
  let redeemer = Claim {
    key: alice,
    entitlement: 600_000,
    entitlement_proof: [],
    claimed_before: None,
    claimed_proof: [],
    payout_ix: 1,
    fee_ix: 2,
  }
  (datum, after, redeemer)
}

test success_first_claim() {
  let (datum, after, redeemer) = first_claim()
  run(datum, redeemer, claim_tx(datum, after, alice, 600_000))
}

test success_claim_while_paused() {
  let (datum, after, redeemer) = first_claim()
  run(
    datum,
    redeemer,
    claim_tx(datum, after, alice, 600_000) |> helpers.with_settings(True),
  )
}

test success_claim_with_zero_fee_needs_no_fee_output() {
  let (datum, after, redeemer) = first_claim()
  let datum = VaultDatum { ..datum, fee_bps: 0 }
  let after = VaultDatum { ..after, fee_bps: 0 }
  let tx = claim_tx(datum, after, alice, 600_000)
  expect [continuing, payout, _fee] = tx.outputs
  run(datum, redeemer, tx |> with_outputs([continuing, payout]))
}

test success_second_claim_pays_only_the_increase() {
  // root_b raised Alice to 800_000; she already claimed 600_000.
  let datum = VaultDatum {
    ..base_datum(),
    active_root: root_b(),
    claimed_root: single(alice, 600_000),
  }
  let after = VaultDatum { ..datum, claimed_root: single(alice, 800_000) }
  run(
    datum,
    Claim {
      key: alice,
      entitlement: 800_000,
      entitlement_proof: beside(alice, bob, 300_000),
      claimed_before: Some(600_000),
      claimed_proof: [],
      payout_ix: 1,
      fee_ix: 2,
    },
    claim_tx(datum, after, alice, 200_000),
  )
}

test success_first_claim_beside_another_claimer() {
  // Bob claims for the first time after Alice already has.
  let datum = VaultDatum {
    ..base_datum(),
    active_root: root_b(),
    claimed_root: single(alice, 600_000),
  }
  let after = VaultDatum {
    ..datum,
    claimed_root: pair(alice, 600_000, bob, 300_000),
  }
  run(
    datum,
    Claim {
      key: bob,
      entitlement: 300_000,
      entitlement_proof: beside(bob, alice, 800_000),
      claimed_before: None,
      claimed_proof: beside(bob, alice, 600_000),
      payout_ix: 1,
      fee_ix: 2,
    },
    claim_tx(datum, after, bob, 300_000),
  )
}

test fail_claim_without_key_signature() fail {
  let (datum, after, redeemer) = first_claim()
  run(
    datum,
    redeemer,
    Transaction {
      ..claim_tx(datum, after, alice, 600_000),
      extra_signatories: [bob],
    },
  )
}

test fail_claim_more_than_entitlement() fail {
  let (datum, _, _) = first_claim()
  let after = VaultDatum { ..datum, claimed_root: single(alice, 600_001) }
  run(
    datum,
    Claim {
      key: alice,
      entitlement: 600_001,
      entitlement_proof: [],
      claimed_before: None,
      claimed_proof: [],
      payout_ix: 1,
      fee_ix: 2,
    },
    claim_tx(datum, after, alice, 600_001),
  )
}

test fail_claim_against_pending_root() fail {
  let (_, after, redeemer) = first_claim()
  let datum = VaultDatum { ..base_datum(), pending: pending(root_a(), 0) }
  let after = VaultDatum {
    ..after,
    active_root: empty_root(),
    pending: datum.pending,
  }
  run(datum, redeemer, claim_tx(datum, after, alice, 600_000))
}

test fail_claim_with_another_keys_entitlement() fail {
  // Bob signs and presents Alice's leaf as his own.
  let (datum, _, _) = first_claim()
  let after = VaultDatum { ..datum, claimed_root: single(bob, 600_000) }
  run(
    datum,
    Claim {
      key: bob,
      entitlement: 600_000,
      entitlement_proof: [],
      claimed_before: None,
      claimed_proof: [],
      payout_ix: 1,
      fee_ix: 2,
    },
    claim_tx(datum, after, bob, 600_000),
  )
}

test fail_claim_twice_as_a_first_claim() fail {
  // Alice already claimed 600_000 and pretends she never did.
  let datum = VaultDatum {
    ..base_datum(),
    active_root: root_a(),
    claimed_root: single(alice, 600_000),
  }
  let (_, _, redeemer) = first_claim()
  run(datum, redeemer, claim_tx(datum, datum, alice, 600_000))
}

test fail_claim_understating_claimed_before() fail {
  let datum = VaultDatum {
    ..base_datum(),
    active_root: root_b(),
    claimed_root: single(alice, 600_000),
  }
  let after = VaultDatum { ..datum, claimed_root: single(alice, 800_000) }
  run(
    datum,
    Claim {
      key: alice,
      entitlement: 800_000,
      entitlement_proof: beside(alice, bob, 300_000),
      claimed_before: Some(0),
      claimed_proof: [],
      payout_ix: 1,
      fee_ix: 2,
    },
    claim_tx(datum, after, alice, 800_000),
  )
}

test fail_claim_with_nothing_new() fail {
  let datum = VaultDatum {
    ..base_datum(),
    active_root: root_a(),
    claimed_root: single(alice, 600_000),
  }
  run(
    datum,
    Claim {
      key: alice,
      entitlement: 600_000,
      entitlement_proof: [],
      claimed_before: Some(600_000),
      claimed_proof: [],
      payout_ix: 1,
      fee_ix: 2,
    },
    claim_tx(datum, datum, alice, 0),
  )
}

test fail_claim_not_recording_the_claim() fail {
  let (datum, _, redeemer) = first_claim()
  run(datum, redeemer, claim_tx(datum, datum, alice, 600_000))
}

test fail_claim_payout_to_another_key() fail {
  let (datum, after, redeemer) = first_claim()
  let tx = claim_tx(datum, after, alice, 600_000)
  expect [continuing, _payout, fee] = tx.outputs
  let stolen = payment(key_address(bob), 594_000, datum.vault_id)
  run(datum, redeemer, tx |> with_outputs([continuing, stolen, fee]))
}

test fail_claim_payout_too_small() fail {
  let (datum, after, redeemer) = first_claim()
  let tx = claim_tx(datum, after, alice, 600_000)
  expect [continuing, _payout, fee] = tx.outputs
  let short = payment(key_address(alice), 593_999, datum.vault_id)
  run(datum, redeemer, tx |> with_outputs([continuing, short, fee]))
}

test fail_claim_payout_without_vault_tag() fail {
  let (datum, after, redeemer) = first_claim()
  let tx = claim_tx(datum, after, alice, 600_000)
  expect [continuing, _payout, fee] = tx.outputs
  let other = payment(key_address(alice), 594_000, "another vault")
  run(datum, redeemer, tx |> with_outputs([continuing, other, fee]))
}

test fail_claim_fee_too_small() fail {
  let (datum, after, redeemer) = first_claim()
  let tx = claim_tx(datum, after, alice, 600_000)
  expect [continuing, payout, _fee] = tx.outputs
  let short = payment(datum.fee_address, 5_999, datum.vault_id)
  run(datum, redeemer, tx |> with_outputs([continuing, payout, short]))
}

test fail_claim_fee_to_wrong_address() fail {
  let (datum, after, redeemer) = first_claim()
  let tx = claim_tx(datum, after, alice, 600_000)
  expect [continuing, payout, _fee] = tx.outputs
  let wrong = payment(key_address(sponsor_key), 6_000, datum.vault_id)
  run(datum, redeemer, tx |> with_outputs([continuing, payout, wrong]))
}

test fail_claim_payout_and_fee_share_one_output() fail {
  // Alice's address is also the fee address: one output must not count twice.
  let (datum, after, _) = first_claim()
  let datum = VaultDatum { ..datum, fee_address: key_address(alice) }
  let after = VaultDatum { ..after, fee_address: key_address(alice) }
  let tx = claim_tx(datum, after, alice, 600_000)
  expect [continuing, payout, _fee] = tx.outputs
  run(
    datum,
    Claim {
      key: alice,
      entitlement: 600_000,
      entitlement_proof: [],
      claimed_before: None,
      claimed_proof: [],
      payout_ix: 1,
      fee_ix: 1,
    },
    tx |> with_outputs([continuing, payout]),
  )
}

test fail_claim_continuing_value_short() fail {
  let (datum, after, redeemer) = first_claim()
  let tx = claim_tx(datum, after, alice, 600_000)
  expect [_continuing, payout, fee] = tx.outputs
  let drained = vault_output(after, funded - 600_001)
  run(datum, redeemer, tx |> with_outputs([drained, payout, fee]))
}

test fail_claim_changing_other_fields() fail {
  let (datum, after, redeemer) = first_claim()
  let tx = claim_tx(datum, after, alice, 600_000)
  expect [_continuing, payout, fee] = tx.outputs
  let changed = vault_output(
    VaultDatum { ..after, sponsor: key_address(alice) },
    funded - 600_000,
  )
  run(datum, redeemer, tx |> with_outputs([changed, payout, fee]))
}

test fail_claim_continuing_to_other_address() fail {
  let (datum, after, redeemer) = first_claim()
  let tx = claim_tx(datum, after, alice, 600_000)
  expect [continuing, payout, fee] = tx.outputs
  let moved = Output {
    ..continuing,
    address: address.from_script(campaign_hash)
      |> address.with_delegation_key(alice),
  }
  run(datum, redeemer, tx |> with_outputs([moved, payout, fee]))
}

test fail_claim_continuing_with_reference_script() fail {
  let (datum, after, redeemer) = first_claim()
  let tx = claim_tx(datum, after, alice, 600_000)
  expect [continuing, payout, fee] = tx.outputs
  let with_script = Output { ..continuing, reference_script: Some(#"00") }
  run(datum, redeemer, tx |> with_outputs([with_script, payout, fee]))
}

test fail_claim_without_continuing_output() fail {
  let (datum, after, _) = first_claim()
  let tx = claim_tx(datum, after, alice, 600_000)
  expect [_continuing, payout, fee] = tx.outputs
  run(
    datum,
    Claim {
      key: alice,
      entitlement: 600_000,
      entitlement_proof: [],
      claimed_before: None,
      claimed_proof: [],
      payout_ix: 0,
      fee_ix: 1,
    },
    tx |> with_outputs([payout, fee]),
  )
}

// --- reclaim ------------------------------------------------------------------

fn reclaim_tx(datum: VaultDatum, lower: Int) -> Transaction {
  Transaction {
    ..spend_tx(
      datum,
      funded,
      [payment(datum.sponsor, funded, datum.vault_id)],
      interval.after(lower),
      [sponsor_key],
    ),
    mint: assets.from_asset(campaign_hash, datum.vault_id, -1),
  }
}

test success_reclaim_after_end_plus_grace() {
  run(
    base_datum(),
    Reclaim { payout_ix: 0 },
    reclaim_tx(base_datum(), end + grace + 1),
  )
}

test success_reclaim_while_paused() {
  run(
    base_datum(),
    Reclaim { payout_ix: 0 },
    reclaim_tx(base_datum(), end + grace + 1) |> helpers.with_settings(True),
  )
}

test fail_reclaim_at_end_plus_grace() fail {
  run(
    base_datum(),
    Reclaim { payout_ix: 0 },
    reclaim_tx(base_datum(), end + grace),
  )
}

test fail_reclaim_without_sponsor_signature() fail {
  run(
    base_datum(),
    Reclaim { payout_ix: 0 },
    Transaction {
      ..reclaim_tx(base_datum(), end + grace + 1),
      extra_signatories: [operator_key],
    },
  )
}

test fail_reclaim_paying_less_than_remaining() fail {
  let datum = base_datum()
  run(
    datum,
    Reclaim { payout_ix: 0 },
    reclaim_tx(datum, end + grace + 1)
      |> with_outputs([payment(datum.sponsor, funded - 1, datum.vault_id)]),
  )
}

test fail_reclaim_to_wrong_address() fail {
  let datum = base_datum()
  run(
    datum,
    Reclaim { payout_ix: 0 },
    reclaim_tx(datum, end + grace + 1)
      |> with_outputs(
          [payment(key_address(operator_key), funded, datum.vault_id)],
        ),
  )
}

test fail_reclaim_without_vault_tag() fail {
  let datum = base_datum()
  run(
    datum,
    Reclaim { payout_ix: 0 },
    reclaim_tx(datum, end + grace + 1)
      |> with_outputs([payment(datum.sponsor, funded, "another vault")]),
  )
}

test fail_reclaim_without_burning_state_token() fail {
  run(
    base_datum(),
    Reclaim { payout_ix: 0 },
    Transaction {
      ..reclaim_tx(base_datum(), end + grace + 1),
      mint: assets.zero,
    },
  )
}

test fail_spend_input_without_state_token() fail {
  // A look-alike UTxO with a copied datum but no state token, reclaimed in a
  // transaction that burns the real vault's token.
  let datum = base_datum()
  let tx = reclaim_tx(datum, end + grace + 1)
  let fake = Input {
    output_reference: own_ref(),
    output: Output {
      ..vault_output(datum, funded),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(token_policy, token_name, funded),
    },
  }
  run(datum, Reclaim { payout_ix: 0 }, Transaction { ..tx, inputs: [fake] })
}
