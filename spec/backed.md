# Backed protocol

Funds are released only when a checkable condition holds. Two validators are
specified here:

- `vesting`: lock a native token for one beneficiary and release it linearly
  between a start and an end time, with an optional cliff.
- `campaign`: a sponsor funds a vault; users claim cumulative entitlements
  proven against a merkle-patricia-forestry root posted by an operator and
  claimable only after a dispute delay.

Crowdfunding with matching builds on `vesting` and will be specified here when
it is implemented.

## Actors

| Actor       | Role                                                                    |
|-------------|-------------------------------------------------------------------------|
| Grantor     | Creates a grant and funds it. May cancel it if it is cancellable.       |
| Beneficiary | Claims vested tokens.                                                   |
| Admin       | Owns the Settings instance: pause flag, fee rate, fee address.          |
| Sponsor     | Creates and funds a campaign vault; reclaims what is left at the end.   |
| Operator    | Runs the attribution and posts entitlement roots.                       |
| Guardian    | May reject a pending root during its dispute delay, a limited number of times. |
| Claimer     | A payment key with an entitlement in the active root.                   |

## Assets

- **Grant state token**: one per grant, under the `vesting` policy (the
  validator's own hash). Its name, `grant_id`, is
  `blake2b_256(serialise(seed OutputReference))`, the contracts-library
  `token_name_from_ref` / `nftNameFromRef` derivation.
- **Vested asset**: any native token, except ada and the `vesting` policy's own
  tokens.
- **Vault state token**: one per vault, under the `campaign` policy, named
  `vault_id` with the same derivation from a seed UTxO.
- **Reward asset**: any native token, except ada and the `campaign` policy's
  own tokens.
- **Qualifying asset**: the token whose holdings earn rewards. Recorded in the
  datum for the attribution; never moved by the protocol.

## Settings

Read from the contracts-library Settings UTxO (`settings_typed`) as a reference
input. The settings NFT is fixed by validator parameters. Its value is
`ProtocolSettings { params: BackedParams { pause_protocol: Bool, fee_bps: Int,
fee_address: Address } }`.

Settings is read **only when an instance is created, and when a vault is
funded**. The fee rate and fee address are copied into the instance's datum.
Claim, cancel, root posting, activation, rejection and reclaim never read
Settings, so no admin action (pausing, changing the fee) can block or change
existing grants or vaults.

## Validator `vesting` (mint + spend)

Parameters: `settings_policy: PolicyId`, `settings_token_name: AssetName`.

Datum `GrantDatum` (times in POSIX ms):

| Field                       | Meaning                                    |
|-----------------------------|--------------------------------------------|
| `grant_id`                  | State token name                           |
| `grantor`, `beneficiary`    | Addresses                                  |
| `asset_policy`, `asset_name`| The vested token                           |
| `total`, `claimed`          | Scheduled amount, amount released so far   |
| `start`, `cliff`, `end`     | Schedule                                   |
| `cancellable`               | Whether the grantor may cancel             |
| `fee_bps`, `fee_address`    | Fee, copied from Settings at creation      |

`vested(t)` is 0 when `t < cliff`, otherwise
`floor(total · (t − start) / (end − start))` capped at `total`.
`fee(x) = ceil(x · fee_bps / 10 000)`.

### Mint: `CreateGrant { seed, out_ix }`

- `seed` is spent; exactly one token, named `grant_id(seed)`, is minted.
- Output `out_ix` is at the script's payment credential, has no reference
  script, and an inline datum with `grant_id = grant_id(seed)`, `claimed = 0`,
  `total > 0`, `start < end`, `start ≤ cliff ≤ end`, a native non-`vesting`
  asset, and `fee_bps`, `fee_address` equal to Settings with
  `0 ≤ fee_bps ≤ 500`.
- Its value holds exactly `total` of the asset and the state token, plus ada.
- Settings `pause_protocol` is `False`.

### Mint: `BurnGrant`

Every quantity under the policy is −1. When a token may be burned is decided by
the spend rules.

### Spend

The spent UTxO must hold its own state token (`grant_id` from its datum).

**`Claim { amount, payout_ix, fee_ix }`**

- The beneficiary's payment credential authorizes (signature, or withdraw-0
  for a script).
- `now` is the validity range's **lower** bound (never later than inclusion).
- `amount > 0` and `claimed + amount ≤ vested(now)`.
- Output `payout_ix` pays `amount − fee(amount)` to `beneficiary`; output
  `fee_ix` pays `fee(amount)` to `fee_address`. Each carries the inline datum
  `grant_id`, and the two indices differ when both amounts are non-zero.
- If `claimed + amount = total`, the state token is burned. Otherwise exactly
  one output holds it, at the same address, with the datum unchanged except
  `claimed += amount`, no reference script, and the input value minus `amount`
  of the asset (ada may only grow).

**`CancelGrant { payout_ix, refund_ix, fee_ix }`**

- `cancellable` is true and the grantor's payment credential authorizes.
- `now` is the validity range's **upper** bound (never earlier than
  inclusion), so the grantor cannot backdate a cancel.
- `owed = vested(now) − claimed` goes to the beneficiary minus `fee(owed)`;
  `fee(owed)` goes to `fee_address`; `total − vested(now)` goes to the grantor
  with no fee. Same tagging and distinct-index rules as `Claim`.
- The state token is burned.

## Validator `campaign` (mint + spend)

Parameters: `settings_policy: PolicyId`, `settings_token_name: AssetName`.

Datum `VaultDatum` (times in POSIX ms):

| Field                                | Meaning                                              |
|--------------------------------------|------------------------------------------------------|
| `vault_id`                           | State token name                                     |
| `sponsor`                            | Address that funded the vault and receives leftovers |
| `operator`, `guardian`               | Credentials; they must differ                        |
| `rejections_left`                    | Rejections the guardian has left (1 to 3 at creation)|
| `asset_policy`, `asset_name`         | The reward token                                     |
| `qualifying_policy`, `qualifying_name` | The token whose holdings are attributed           |
| `epoch_budget`, `start`, `end`, `epoch_length` | Attribution schedule: epoch `k` is `[start + k·epoch_length, …)`, each worth `epoch_budget` |
| `dispute_delay`, `grace`             | Delay before a posted root is claimable; time after `end` before the sponsor may reclaim |
| `active_root`                        | Root claims are proven against                       |
| `pending`                            | `Option<PendingRoot { root, claimable_at }>`         |
| `claimed_root`                       | Trie of `key → total claimed so far`                 |
| `fee_bps`, `fee_address`             | Fee, copied from Settings at creation                |

Both tries map a 28-byte payment key hash to an amount encoded as 8 bytes
big-endian. The empty root is 32 zero bytes.

### Mint: `CreateVault { seed, out_ix }`

- `seed` is spent; exactly one token, named `vault_id(seed)`, is minted.
- Output `out_ix` is at the script's payment credential, has no reference
  script, and an inline datum with `vault_id = vault_id(seed)`,
  `guardian ≠ operator`, `1 ≤ rejections_left ≤ 3`, a native non-`campaign`
  reward asset, `epoch_budget > 0`, `start < end`, `epoch_length > 0`,
  `dispute_delay > 0`, `grace > dispute_delay`, empty `active_root` and
  `claimed_root`, no `pending`, and `fee_bps`, `fee_address` equal to Settings
  with `0 ≤ fee_bps ≤ 500`.
- Its value holds a positive amount of the reward asset and the state token,
  plus ada, and nothing else.
- Settings `pause_protocol` is `False`.

### Mint: `BurnVault`

Every quantity under the policy is −1. Only `Reclaim` burns.

### Spend

The spent UTxO must hold its own state token. Every redeemer except `Reclaim`
requires exactly one continuing output holding the state token, at the same
address, with no reference script, the datum given below, and the input value
with the reward asset changed by the stated amount (ada may only grow, no
other token may be added).

**`Fund { amount }`**: anyone. Settings is not paused, `amount > 0`, the
validity range's upper bound is before `end`. Datum unchanged; reward
`+amount`.

**`PostRoot { root }`**

- The operator authorizes (signature, or withdraw-0 for a script).
- `claimable_at = upper + dispute_delay`, measured from the **upper** bound so
  the delay cannot be shortened, and `claimable_at < end + grace`.
- If a pending root has matured (`lower ≥ its claimable_at`) it becomes
  `active_root`; if it is still in its delay (`upper < its claimable_at`) it is
  replaced; a range that straddles its maturity is refused. A matured root is
  never dropped.
- Datum: `active_root` as above, `pending = Some(PendingRoot { root,
  claimable_at })`. Reward unchanged.

**`ActivateRoot`**: anyone, once the **lower** bound is `≥ claimable_at`.
Datum: `active_root = pending.root`, `pending = None`. Reward unchanged.

**`RejectRoot`**

- The guardian authorizes; `rejections_left > 0`; the **upper** bound is before
  `claimable_at`.
- Datum: `pending = None`, `rejections_left − 1`. Reward unchanged.
- The cap means a guardian who is also the sponsor cannot reject every root
  until the vault can be reclaimed.

**`Claim { key, entitlement, entitlement_proof, claimed_before, claimed_proof, payout_ix, fee_ix }`**

- `key` authorizes (signature).
- `entitlement_proof` proves `key → entitlement` in `active_root`.
- `claimed_before = None` with `claimed_proof` proving `key` is absent from
  `claimed_root`, or `Some(b)` with a proof of `key → b`. `amount = entitlement −
  claimed_before` and `amount > 0`.
- Output `payout_ix` pays `amount − fee(amount)` to an address whose payment
  credential is `key`; output `fee_ix` pays `fee(amount)` to `fee_address`.
  Each carries the inline datum `vault_id`, and the indices differ when both
  amounts are non-zero.
- Datum: `claimed_root` = the trie with `key → entitlement`. Reward
  `−amount`, so total claims can never exceed what was funded.

**`Reclaim { payout_ix }`**

- The sponsor's payment credential authorizes; the validity range is entirely
  after `end + grace` (lower bound).
- Output `payout_ix` pays the remaining reward to `sponsor`, tagged with
  `vault_id`. The state token is burned.

### Attribution (off-chain, `off-chain/src/attribution.ts`)

For each finished epoch, a key's weight is its balance of the qualifying
token integrated over the epoch (balance × ms). Its share is
`floor(epoch_budget · weight / total weight)`. The entitlement is the sum over
the epochs counted. Only payment-key addresses are attributed; balances held at
script addresses (pools, other contracts) earn nothing. The history is read
from the chain indexer, so anyone can re-run it and compare the root with the
one posted.

## Transactions

| Transaction | Inputs | Reference inputs | Mint | Outputs |
|---|---|---|---|---|
| Create | grantor's seed + funding | Settings | +1 state token (`CreateGrant`) | grant UTxO |
| Claim  | grant UTxO | — | −1 state token on the final claim (`BurnGrant`) | continuing grant (unless final), payout, fee |
| Cancel | grant UTxO | — | −1 state token (`BurnGrant`) | payout, fee, refund |
| Create vault | sponsor's seed + funding | Settings | +1 state token (`CreateVault`) | vault UTxO |
| Fund | vault UTxO + funding | Settings | — | continuing vault |
| Post / activate / reject root | vault UTxO | — | — | continuing vault |
| Claim from vault | vault UTxO | — | — | continuing vault, payout, fee |
| Reclaim | vault UTxO | — | −1 state token (`BurnVault`) | payout |

## Invariants

1. **Uniqueness.** One state token per grant; it never leaves the script
   address except by being burned.
2. **Schedule.** The total ever released to the beneficiary and fee address is
   at most `vested(t)` at the time `t` of the last release, and never more than
   `total`.
3. **Fee.** At most `fee_bps ≤ 500` of each release, rounded up. Never charged
   on the grantor's refund.
4. **No double satisfaction.** Continuing outputs are found by the unique state
   token; payments by index, tagged with `grant_id`, one output per payment.
5. **Immutability.** Only `claimed` changes; it only grows.
6. **Admin cannot freeze or tax existing grants or vaults.** Only creation
   and `Fund` read Settings.
7. **Roots.** Only the operator posts; a root is claimable only after its
   dispute delay; the guardian can reject at most `rejections_left` times.
8. **Claims.** A key receives at most its entitlement in the active root, in
   total, across all claims; the vault pays out at most what it holds.

## Out of scope / limitations

- Ada as the vested or reward asset.
- The ada deposit in a grant UTxO goes to whoever builds the final claim or the
  cancel transaction.
- UTxOs sent to the script address without a state token can never be spent.
- One claim per vault per block: claims spend the same vault UTxO.
- Attribution covers payment keys only.
- The operator's root is trusted within its bounds: the dispute delay, the
  guardian's rejections, the vault balance and the public re-run.
