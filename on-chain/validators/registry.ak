use aiken/collection/dict
use aiken/collection/list
use aiken/primitive/bytearray
use cardano/address.{Script}
use cardano/assets.{PolicyId}
use cardano/script_context.{ScriptContext, Spending}
use cardano/transaction.{
  InlineDatum, Output, OutputReference, Transaction, find_input, placeholder,
}
use crowdfunding.{registry_token}
use helpers

// Deployment registry: records the crowdfund script hash so the vesting
// validator can recognise genuine crowdfunds. The two scripts cannot name each
// other through parameters (each hash would depend on the other), so vesting
// takes this policy as a parameter and reads the hash from the registry UTxO.
//
// The token is minted once (the seed can only be spent once) into a UTxO at
// this script, whose spend handler always fails: nobody, the deployer
// included, can change or remove the record afterwards.

validator registry(seed: OutputReference) {
  mint(out_ix: Int, own_policy: PolicyId, tx: Transaction) {
    expect Some(_) = find_input(tx.inputs, seed)
    expect [Pair(name, quantity)] = assets.tokens(tx.mint, own_policy)
      |> dict.to_pairs
    expect  
        Some(Output {
          address,
          value,
          datum: InlineDatum(raw_hash),
          reference_script: None,
        })
      = list.at(tx.outputs, out_ix)
    expect hash: ByteArray = raw_hash
    and {
      name == registry_token,
      quantity == 1,
      address.payment_credential == Script(own_policy),
      assets.quantity_of(value, own_policy, registry_token) == 1,
      bytearray.length(hash) == 28,
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const registry_hash =
  #"1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e"

const crowdfund_hash =
  #"cfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcfcf"

fn seed() -> OutputReference {
  helpers.mock_output_reference(1)
}

fn record(hash: Data) -> Output {
  Output {
    address: address.from_script(registry_hash),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(registry_hash, registry_token, 1),
    datum: InlineDatum(hash),
    reference_script: None,
  }
}

fn mint_tx(output: Output) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [helpers.mock_input(seed())],
    mint: assets.from_asset(registry_hash, registry_token, 1),
    outputs: [output],
  }
}

fn run_mint(tx: Transaction) -> Bool {
  registry.mint(seed(), 0, registry_hash, tx)
}

test success_mint_registry() {
  run_mint(mint_tx(record(crowdfund_hash)))
}

test fail_mint_registry_without_spending_seed() fail {
  run_mint(
    Transaction {
      ..mint_tx(record(crowdfund_hash)),
      inputs: [helpers.mock_input(helpers.mock_output_reference(7))],
    },
  )
}

test fail_mint_two_registry_tokens() fail {
  run_mint(
    Transaction {
      ..mint_tx(record(crowdfund_hash)),
      mint: assets.from_asset(registry_hash, registry_token, 2),
    },
  )
}

test fail_mint_registry_token_with_other_name() fail {
  run_mint(
    Transaction {
      ..mint_tx(record(crowdfund_hash)),
      mint: assets.from_asset(registry_hash, "other", 1),
    },
  )
}

test fail_burn_registry_token() fail {
  run_mint(
    Transaction {
      ..mint_tx(record(crowdfund_hash)),
      mint: assets.from_asset(registry_hash, registry_token, -1),
    },
  )
}

test fail_mint_registry_to_other_address() fail {
  run_mint(
    mint_tx(
      Output {
        ..record(crowdfund_hash),
        address: address.from_verification_key(crowdfund_hash),
      },
    ),
  )
}

test fail_mint_registry_without_locking_token() fail {
  run_mint(
    mint_tx(
      Output {
        ..record(crowdfund_hash),
        value: assets.from_lovelace(2_000_000),
      },
    ),
  )
}

test fail_mint_registry_with_reference_script() fail {
  run_mint(
    mint_tx(Output { ..record(crowdfund_hash), reference_script: Some(#"00") }),
  )
}

test fail_mint_registry_with_short_hash() fail {
  run_mint(mint_tx(record(#"cfcfcf")))
}

test fail_mint_registry_without_hash() fail {
  run_mint(mint_tx(Output { ..record(crowdfund_hash), datum: InlineDatum(42) }))
}

test fail_spend_registry() fail {
  let redeemer: Data = 0
  let record_datum: Data = crowdfund_hash
  registry.else(
    seed(),
    ScriptContext {
      transaction: placeholder,
      redeemer,
      info: Spending {
        output: helpers.mock_output_reference(3),
        datum: Some(record_datum),
      },
    },
  )
}
