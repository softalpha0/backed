use aiken/crypto.{VerificationKeyHash}
use aiken/merkle_patricia_forestry.{Proof} as mpf
use aiken/primitive/bytearray
use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

/// The fewest and most root rejections a guardian can be given.
pub const min_rejections = 1

pub const max_rejections = 3

/// State of one incentives vault. Times are POSIX milliseconds.
pub type VaultDatum {
  /// Name of the vault's state token, derived from the seed UTxO spent at
  /// creation. Payout outputs carry it as their inline datum.
  vault_id: AssetName,
  sponsor: Address,
  /// May post entitlement roots.
  operator: Credential,
  /// May reject a pending root, at most `rejections_left` more times. Never
  /// the operator.
  guardian: Credential,
  rejections_left: Int,
  /// The reward token held by the vault.
  asset_policy: PolicyId,
  asset_name: AssetName,
  /// Attribution inputs. Not used on-chain; fixed here so anyone can re-run
  /// the attribution and check the posted roots.
  qualifying_policy: PolicyId,
  qualifying_name: AssetName,
  epoch_budget: Int,
  start: Int,
  end: Int,
  epoch_length: Int,
  dispute_delay: Int,
  grace: Int,
  /// Root of the entitlements trie users can claim against now.
  active_root: ByteArray,
  /// A posted root waiting out its dispute delay.
  pending: Option<PendingRoot>,
  /// Root of the trie of amounts each key has claimed so far.
  claimed_root: ByteArray,
  /// Copied from Settings at creation.
  fee_bps: Int,
  /// Copied from Settings at creation.
  fee_address: Address,
}

pub type PendingRoot {
  root: ByteArray,
  claimable_at: Int,
}

pub type VaultMintRedeemer {
  CreateVault { seed: OutputReference, out_ix: Int }
  BurnVault
}

pub type VaultSpendRedeemer {
  /// Adds `amount` of the reward token. Anyone may top up a vault.
  Fund { amount: Int }
  PostRoot { root: ByteArray }
  ActivateRoot
  RejectRoot
  /// `key` claims up to its cumulative `entitlement` in `active_root`.
  /// `claimed_before` is `None` for a key's first claim.
  Claim {
    key: VerificationKeyHash,
    entitlement: Int,
    entitlement_proof: Proof,
    claimed_before: Option<Int>,
    claimed_proof: Proof,
    payout_ix: Int,
    fee_ix: Int,
  }
  Reclaim { payout_ix: Int }
}

/// Root of an empty trie: both tries start here.
pub fn empty_root() -> ByteArray {
  mpf.root(mpf.empty)
}

/// Trie value encoding of an amount: 8 bytes, big-endian. Fails for amounts
/// that are negative or do not fit.
pub fn encode_amount(amount: Int) -> ByteArray {
  bytearray.from_int_big_endian(amount, 8)
}
