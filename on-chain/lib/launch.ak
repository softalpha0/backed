use aiken/crypto.{VerificationKeyHash}
use aiken/merkle_patricia_forestry as mpf
use aiken/primitive/bytearray
use cardano/address.{Address}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

/// When buyers' tokens unlock: linearly from the end of the sale to `end`,
/// with nothing before `cliff`. Times are POSIX milliseconds.
pub type BuyerVesting {
  cliff: Int,
  end: Int,
}

/// State of one token sale. Only `raised`, `outstanding`, `contributed_root`
/// and `withdrawn` change after creation. Times are POSIX milliseconds.
pub type SaleDatum {
  /// Name of the sale's state token, derived from the seed UTxO.
  sale_id: AssetName,
  creator: VerificationKeyHash,
  sale_policy: PolicyId,
  sale_name: AssetName,
  pay_policy: PolicyId,
  pay_name: AssetName,
  /// A pay unit buys `price_num / price_den` sale tokens.
  price_num: Int,
  price_den: Int,
  soft_cap: Int,
  hard_cap: Int,
  start: Int,
  end: Int,
  /// Trie of key hash -> most that key may pay. `None` means open to all.
  allowlist_root: Option<ByteArray>,
  vesting: Option<BuyerVesting>,
  /// Copied from Settings at creation.
  fee_bps: Int,
  /// Copied from Settings at creation.
  fee_address: Address,
  /// Total paid in. Never decreases, so the outcome cannot change after `end`.
  raised: Int,
  /// Receipts not yet burned by a claim or a refund.
  outstanding: Int,
  /// Trie of key hash -> total paid, kept only for allowlisted sales.
  contributed_root: ByteArray,
  /// The creator has taken the proceeds.
  withdrawn: Bool,
}

pub type SaleMintRedeemer {
  CreateSale { seed: OutputReference, out_ix: Int }
  /// Mint (contribute) or burn (claim, refund) the receipts of one sale. The
  /// amount is checked by the spend handler of that sale's UTxO.
  Receipts { sale_id: AssetName }
  BurnSale
}

/// An allowlisted buyer's proofs: their cap, and what they have paid so far
/// (`None` proves they have not paid yet).
pub type Allowance {
  key: VerificationKeyHash,
  cap: Int,
  cap_proof: mpf.Proof,
  paid_before: Option<Int>,
  paid_proof: mpf.Proof,
}

pub type SaleSpendRedeemer {
  Contribute { amount: Int, allowance: Option<Allowance> }
  /// `beneficiary` and `grant_ix` are used only when the sale vests.
  Claim { amount: Int, beneficiary: Address, grant_ix: Int }
  Refund { amount: Int }
  Withdraw { fee_ix: Int }
  Reclaim
  Close
}

pub const state_token_name_length = 32

/// Receipt token name: the first 28 bytes of the 32-byte sale id.
pub fn receipt_name(sale_id: AssetName) -> AssetName {
  bytearray.take(sale_id, 28)
}

/// Sale tokens bought by `pay` units, rounded down. Rounding each purchase
/// down means the claims never add up to more than `tokens_for(raised)`.
pub fn tokens_for(datum: SaleDatum, pay: Int) -> Int {
  pay * datum.price_num / datum.price_den
}

pub fn succeeded(datum: SaleDatum) -> Bool {
  datum.raised >= datum.soft_cap
}
