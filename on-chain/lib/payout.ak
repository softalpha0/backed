use aiken/collection/list
use cardano/address.{Address}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{InlineDatum, Output}

/// The output at `ix` pays at least `amount` of `policy`/`name` to an address
/// accepted by `to`, and carries `tag` (the paying instance's id) as its inline
/// datum, so it cannot be counted for another instance. Nothing is required
/// when `amount` is zero.
pub fn pays(
  outputs: List<Output>,
  ix: Int,
  to: fn(Address) -> Bool,
  tag: ByteArray,
  policy: PolicyId,
  name: AssetName,
  amount: Int,
) -> Bool {
  if amount == 0 {
    True
  } else {
    expect Some(Output { address, value, datum, .. }) = list.at(outputs, ix)
    and {
      to(address),
      datum == InlineDatum(tag),
      assets.quantity_of(value, policy, name) >= amount,
    }
  }
}

/// Accepts exactly `expected`.
pub fn address_is(expected: Address) -> fn(Address) -> Bool {
  fn(address) { address == expected }
}

/// Payments of a non-zero amount each use their own output, so one output
/// cannot be counted twice when two parties share an address.
pub fn distinct_outputs(payments: List<(Int, Int)>) -> Bool {
  let indices = list.filter_map(
    payments,
    fn(payment) {
      let (ix, amount) = payment
      if amount > 0 {
        Some(ix)
      } else {
        None
      }
    },
  )
  list.length(list.unique(indices)) == list.length(indices)
}
