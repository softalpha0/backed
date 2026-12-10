use aiken/collection/list
use cardano/address.{Address}
use protocol_settings.{BackedParams}

/// Highest protocol fee an instance can be created with: 5%.
pub const max_fee_bps = 500

const bps_denominator = 10_000

/// Fee on `amount`, rounded up. Never more than `amount` while
/// `fee_bps <= 10_000`.
pub fn fee_for(amount: Int, fee_bps: Int) -> Int {
  ( amount * fee_bps + bps_denominator - 1 ) / bps_denominator
}

/// A new instance copies the current Settings fee rate and fee address, and
/// the rate is within bounds. The Settings validator only checks the shape of
/// its value, so the bound is checked here.
pub fn is_frozen_from(
  fee_bps: Int,
  fee_address: Address,
  params: BackedParams,
) -> Bool {
  and {
    fee_bps == params.fee_bps,
    fee_address == params.fee_address,
    fee_bps >= 0,
    fee_bps <= max_fee_bps,
  }
}

// --------------------------------- TESTS --------------------------------------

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
