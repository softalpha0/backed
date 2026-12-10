use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/primitive/bytearray
use cardano/address.{Address}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{InlineDatum, Input, Output, OutputReference}

/// A sponsor's lump sum, locked in the crowdfund until the deadline. It joins
/// the grant on success and goes back to the sponsor on failure.
pub type Matching {
  sponsor: Address,
  amount: Int,
}

/// State of one crowdfund. Times are POSIX milliseconds.
pub type CrowdfundDatum {
  /// Name of the crowdfund's state token, derived from the seed UTxO.
  crowdfund_id: AssetName,
  /// Beneficiary (and grantor) of the grant created on success.
  creator: Address,
  asset_policy: PolicyId,
  asset_name: AssetName,
  /// Backer contributions needed; matching does not count towards it.
  goal: Int,
  /// Contributions close before it; refunds or finalize open at it.
  deadline: Int,
  /// Backer contributions currently held. Equal to the receipts outstanding.
  raised: Int,
  /// The grant vests from `deadline`, with its cliff at
  /// `deadline + vest_cliff` and its end at `deadline + vest_duration`.
  vest_cliff: Int,
  vest_duration: Int,
  matching: Option<Matching>,
  /// Copied from Settings at creation, and into the grant on finalize.
  fee_bps: Int,
  /// Copied from Settings at creation, and into the grant on finalize.
  fee_address: Address,
}

pub type CrowdfundMintRedeemer {
  CreateCrowdfund { seed: OutputReference, out_ix: Int }
  /// Mint (contribute) or burn (refund) the receipts of one crowdfund. The
  /// amount is checked by the spend handler of that crowdfund's UTxO.
  Receipts { crowdfund_id: AssetName }
  BurnCrowdfund
}

pub type CrowdfundSpendRedeemer {
  Contribute { amount: Int }
  Match { sponsor: Address, amount: Int }
  Refund { amount: Int }
  ReturnMatching { payout_ix: Int }
  Finalize { grant_ix: Int }
  Close
}

/// Receipt token name: the first 28 bytes of the 32-byte crowdfund id (itself
/// a blake2b-256 hash), so it is unique per crowdfund and can never equal a
/// state token name under the same policy.
pub fn receipt_name(crowdfund_id: AssetName) -> AssetName {
  bytearray.take(crowdfund_id, 28)
}

pub const state_token_name_length = 32

/// The matching amount locked in the crowdfund, if any.
pub fn matched(datum: CrowdfundDatum) -> Int {
  when datum.matching is {
    Some(Matching { amount, .. }) -> amount
    None -> 0
  }
}

/// The crowdfund script hash recorded in the deployment registry, read from
/// the reference input holding the registry token. The token is minted once
/// and locked at a script that can never be spent, so this value is fixed for
/// the deployment's lifetime.
pub fn registered_crowdfund(
  reference_inputs: List<Input>,
  registry_policy: PolicyId,
) -> ScriptHash {
  expect Some(Input { output: Output { datum: InlineDatum(raw), .. }, .. }) = list.find(
    reference_inputs,
    fn(input) {
      assets.quantity_of(input.output.value, registry_policy, registry_token) == 1
    },
  )
  expect hash: ScriptHash = raw
  hash
}

/// Name of the single token the registry policy mints.
pub const registry_token: AssetName = #""
