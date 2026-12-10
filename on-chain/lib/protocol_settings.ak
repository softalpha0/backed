use cardano/address.{Address}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils.{get_settings_datum}

// This module only *reads* the Settings UTxO. The Settings validator itself is
// not compiled here and is not in blueprint/plutus.json: it ships precompiled in
// the `@contracts-library/meshjs` npm package, which the off-chain component
// uses to deploy and update it (from the project root):
//
//   just -f off-chain/Justfile settings-init   # launch it (pause_protocol = false)
//   just -f off-chain/Justfile pause           # set pause_protocol = true
//   just -f off-chain/Justfile unpause         # set pause_protocol = false
//
// Validators are bound to that deployment's settings NFT through their
// parameters.

/// The protocol-wide settings stored in the contracts-library Settings UTxO
/// (its datum's `current` field). The `settings_typed` validator only accepts
/// a single-field record (`Constr(0, [_])`), so the parameters are wrapped.
pub type ProtocolSettings {
  params: BackedParams,
}

/// `fee_bps` and `fee_address` are copied into each grant when it is created,
/// so later changes never affect existing grants. The Settings validator only
/// checks the shape of this value: readers must bound-check `fee_bps`.
pub type BackedParams {
  pause_protocol: Bool,
  fee_bps: Int,
  fee_address: Address,
}

/// Read the settings from the transaction's reference input that holds the
/// settings NFT. Fails if that reference input is missing or malformed.
/// `settings_policy` and `settings_token_name` must come from validator
/// parameters, never from a datum or redeemer.
pub fn read(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> BackedParams {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect ProtocolSettings { params }: ProtocolSettings = datum.current
  params
}
