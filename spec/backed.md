# Backed protocol

Lock a native token for one beneficiary and release it linearly between a
start and an end time, with an optional cliff. Crowdfunding (layer 2) builds on
top of this and will be specified here when it is implemented.

## Actors

| Actor       | Role                                                                    |
|-------------|-------------------------------------------------------------------------|
| Grantor     | Creates a grant and funds it. May cancel it if it is cancellable.       |
| Beneficiary | Claims vested tokens.                                                   |
| Admin       | Owns the Settings instance: pause flag, fee rate, fee address.          |

## Assets

- **Grant state token**: one per grant, under the `vesting` policy (the
  validator's own hash). Its name, `grant_id`, is
  `blake2b_256(serialise(seed OutputReference))`, the contracts-library
  `token_name_from_ref` / `nftNameFromRef` derivation.
- **Vested asset**: any native token, except ada and the `vesting` policy's own
  tokens.

## Settings

Read from the contracts-library Settings UTxO (`settings_typed`) as a reference
input. The settings NFT is fixed by validator parameters. Its value is
`ProtocolSettings { params: BackedParams { pause_protocol: Bool, fee_bps: Int,
fee_address: Address } }`.

Settings is read **only when a grant is created**. The fee rate and fee
address are copied into the grant. Claim and cancel never read Settings, so no
admin action (pausing, changing the fee) can block or change existing grants.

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

## Transactions

| Transaction | Inputs | Reference inputs | Mint | Outputs |
|---|---|---|---|---|
| Create | grantor's seed + funding | Settings | +1 state token (`CreateGrant`) | grant UTxO |
| Claim  | grant UTxO | — | −1 state token on the final claim (`BurnGrant`) | continuing grant (unless final), payout, fee |
| Cancel | grant UTxO | — | −1 state token (`BurnGrant`) | payout, fee, refund |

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
6. **Admin cannot freeze or tax existing grants.** Claim and cancel do not
   read Settings.

## Out of scope / limitations

- Ada as the vested asset.
- The ada deposit in a grant UTxO goes to whoever builds the final claim or the
  cancel transaction.
- UTxOs sent to the script address without a state token can never be spent.
