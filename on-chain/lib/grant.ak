use aiken/collection/list
use cardano/address.{Address, from_verification_key}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}
use contracts_library/dao/utils.{token_name_from_ref}
use contracts_library/vesting/linear.{vested_quantity}

/// Highest protocol fee a grant can be created with: 5%.
pub const max_fee_bps = 500

const bps_denominator = 10_000

/// State of one vesting grant. Only `claimed` ever changes after creation.
/// Times are POSIX milliseconds.
pub type GrantDatum {
  /// Name of the grant's state token, derived from the seed UTxO spent at
  /// creation. Payout and fee outputs carry it as their inline datum.
  grant_id: AssetName,
  grantor: Address,
  beneficiary: Address,
  asset_policy: PolicyId,
  asset_name: AssetName,
  total: Int,
  claimed: Int,
  start: Int,
  cliff: Int,
  end: Int,
  cancellable: Bool,
  /// Copied from Settings at creation.
  fee_bps: Int,
  /// Copied from Settings at creation.
  fee_address: Address,
}

pub type GrantMintRedeemer {
  CreateGrant { seed: OutputReference, out_ix: Int }
  BurnGrant
}

/// Output indices point at the outputs that pay this grant's parties, so no
/// output can be counted for two grants (each must carry its own `grant_id`).
pub type GrantSpendRedeemer {
  Claim { amount: Int, payout_ix: Int, fee_ix: Int }
  CancelGrant { payout_ix: Int, refund_ix: Int, fee_ix: Int }
}

/// The state token name for a grant seeded by `seed`. The same derivation as
/// the contracts-library's `nftNameFromRef` off-chain.
pub fn grant_id_from_seed(seed: OutputReference) -> AssetName {
  token_name_from_ref(seed)
}

/// Amount vested at `now`: nothing before the cliff, then linear from `start`
/// to `end`, rounded down. Assumes `start <= cliff <= end` and `start < end`.
pub fn vested(datum: GrantDatum, now: Int) -> Int {
  if now < datum.cliff {
    0
  } else {
    vested_quantity(datum.total, datum.start, datum.end, now)
  }
}

/// Fee on `amount`, rounded up. Never more than `amount` while
/// `fee_bps <= 10_000`.
pub fn fee_for(amount: Int, fee_bps: Int) -> Int {
  ( amount * fee_bps + bps_denominator - 1 ) / bps_denominator
}

// --------------------------------- TESTS --------------------------------------

fn schedule(total: Int, start: Int, cliff: Int, end: Int) -> GrantDatum {
  let nobody = from_verification_key(#"00")
  GrantDatum {
    grant_id: #"",
    grantor: nobody,
    beneficiary: nobody,
    asset_policy: #"",
    asset_name: #"",
    total,
    claimed: 0,
    start,
    cliff,
    end,
    cancellable: False,
    fee_bps: 0,
    fee_address: nobody,
  }
}

test vested_is_zero_before_cliff() {
  vested(schedule(1000, 0, 500, 1000), 499) == 0
}

test vested_jumps_to_linear_amount_at_cliff() {
  vested(schedule(1000, 0, 500, 1000), 500) == 500
}

test vested_is_linear_without_cliff() {
  vested(schedule(1000, 0, 0, 1000), 250) == 250
}

test vested_rounds_down() {
  vested(schedule(10, 0, 0, 3), 1) == 3
}

test vested_is_total_at_and_after_end() {
  let d = schedule(1000, 0, 0, 1000)
  vested(d, 1000) == 1000 && vested(d, 5000) == 1000
}

test vested_stays_within_total() {
  let d = schedule(777, 100, 200, 1000)
  list.all(
    [-1_000_000, 0, 100, 199, 200, 201, 999, 1000, 1_000_000],
    fn(now) {
      let v = vested(d, now)
      v >= 0 && v <= 777
    },
  )
}

test fee_rounds_up() {
  fee_for(1, 1) == 1 && fee_for(10_000, 1) == 1 && fee_for(10_001, 1) == 2
}

test fee_is_zero_for_zero_bps() {
  fee_for(123_456, 0) == 0
}

test fee_never_exceeds_amount() {
  list.all(
    [0, 1, 2, 19, 20, 21, 9_999, 10_000, 1_000_000_007],
    fn(amount) {
      let fee = fee_for(amount, max_fee_bps)
      fee >= 0 && fee <= amount
    },
  )
}
