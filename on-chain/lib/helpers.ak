use cardano/address.{Address}
use cardano/assets.{add, from_lovelace, zero}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
}
use contracts_library/settings/types.{SettingsDatum}
use protocol_settings.{BackedParams, ProtocolSettings}

pub const test_token_name = "hello world"

pub const test_policy_id =
  #"00000000000000000000000000000000000000000000000000000000"

pub const test_settings_policy =
  #"11111111111111111111111111111111111111111111111111111111"

pub const test_settings_token_name = "settings"

pub const test_registry_policy =
  #"1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e"

/// The crowdfund script hash the mock registry records.
pub const test_crowdfund_hash =
  #"cfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcf"

/// The deployment registry UTxO as a reference input, recording
/// `crowdfund_hash`.
pub fn mock_registry_input(crowdfund_hash: ByteArray) -> Input {
  Input {
    output_reference: mock_output_reference(8),
    output: Output {
      address: address.from_script(test_registry_policy),
      value: from_lovelace(2_000_000) |> add(test_registry_policy, #"", 1),
      datum: InlineDatum(crowdfund_hash),
      reference_script: None,
    },
  }
}

/// Fee rate the mock Settings publishes, in basis points.
pub const test_fee_bps = 100

pub fn test_fee_address() -> Address {
  address.from_verification_key(
    #"fefefefefefefefefefefefefefefefefefefefefefefefefefefefe",
  )
}

pub fn mock_output_reference(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

pub fn mock_input(output_reference: OutputReference) -> Input {
  Input {
    output_reference,
    output: Output {
      // A minimal payment address backed by a dummy verification-key hash.
      address: address.from_verification_key(
        #"00000000000000000000000000000000000000000000000000000000",
      ),
      value: zero,
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// The Settings UTxO as a reference input: the settings NFT plus ADA, with
/// `params` as the current value.
pub fn mock_settings_input_with(params: BackedParams) -> Input {
  let current: Data = ProtocolSettings { params }
  Input {
    output_reference: mock_output_reference(9),
    output: Output {
      address: address.from_script(test_settings_policy),
      value: from_lovelace(2_000_000)
        |> add(test_settings_policy, test_settings_token_name, 1),
      datum: InlineDatum(SettingsDatum { current, next: None, next_apply: None }),
      reference_script: None,
    },
  }
}

/// The default test parameters, with the given pause flag.
pub fn test_params(pause_protocol: Bool) -> BackedParams {
  BackedParams {
    pause_protocol,
    fee_bps: test_fee_bps,
    fee_address: test_fee_address(),
  }
}

pub fn mock_settings_input(pause_protocol: Bool) -> Input {
  mock_settings_input_with(test_params(pause_protocol))
}

/// A transaction carrying the Settings UTxO as a reference input.
pub fn with_settings(tx: Transaction, pause_protocol: Bool) -> Transaction {
  Transaction { ..tx, reference_inputs: [mock_settings_input(pause_protocol)] }
}
