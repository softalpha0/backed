# Backed

Money that unlocks only when the result is real.

**Live:** _link coming_ (runs against Cardano preprod)

## The problem

Grants, incentives and crowdfunding usually run on trust. A team gets paid up front and may not deliver. Liquidity rewards go to whoever shows up the day before a snapshot. Backers of a raise that falls short wait for someone to send their money back.

## What it does

Backed locks tokens in Cardano scripts and releases them only when a checkable condition holds: time has passed, a goal was met, or a result was posted and survived a challenge window.

- **Vest:** lock a token for one person and release it linearly from a start to an end date, with an optional cliff. A cancellable grant can be cancelled: the vested part goes to the beneficiary, the rest back to the grantor.
- **Campaigns:** a sponsor funds a vault. An operator posts a Merkle root of what each holder earned, based on time-weighted holdings of a qualifying token. The root becomes claimable only after a dispute delay, and anyone can re-run the attribution to check it. The sponsor takes back what is left after the campaign ends.
- **Raise:** a creator opens a crowdfund with a goal and a deadline. Backers get receipt tokens. If the goal is missed, every backer can refund. If it is met, everything becomes a vesting grant to the creator. A sponsor can add matching funds, which join the grant or go back to the sponsor.
- **Launch:** token sales with soft and hard caps. In design.

All assets are native tokens. The protocol fee (at most 5%) and the address it goes to are copied into each grant, vault or crowdfund when it is created and can't change afterwards.

## How it works

```mermaid
flowchart LR
    S[Sponsor, grantor or backers] -->|lock tokens| V[(Script vault<br/>unique state token)]
    V --> P{Condition holds?}
    P -->|time passed| C[Claim]
    P -->|root survived dispute delay| C
    P -->|goal met by deadline| G[Vesting grant] --> C
    P -->|goal missed| R[Refund to backers and sponsor]
    Settings[(Settings:<br/>pause, fee)] -.read only at creation.-> V
```

Each instance is a UTxO holding a unique state token, so one transaction can't be used to satisfy two of them. The Settings UTxO, from IOG's contracts-library, is only read when something new is created or a contribution comes in. Claims, refunds, cancels and finalize never read it, so no admin action can freeze or tax funds that are already locked.

## Guarantees

| What | Enforced by |
|---|---|
| A beneficiary never receives more than has vested, and never more than the total | `vesting` |
| The fee is at most `fee_bps` (≤ 500) of each release, rounded in the protocol's favour, and never charged on a refund to the grantor | `vesting` |
| A grant's terms never change; only the claimed amount grows | `vesting` |
| Only the campaign's operator can post a root, and it is claimable only after the dispute delay | `campaign` |
| A holder never claims more than their entitlement in total, and a vault never pays out more than it holds | `campaign` |
| Receipt tokens are minted only on contribute and burned only on refund, one per unit | `crowdfund` |
| After the deadline exactly one outcome is possible: full refunds if the goal was missed, one non-cancellable grant to the creator if it was met | `crowdfund`, `vesting` |
| The crowdfund script that vesting trusts is fixed at deployment | `registry` |
| Pausing blocks only new grants, vaults, crowdfunds and contributions | all validators |

The full specification is in [spec/backed.md](spec/backed.md).

## Preprod deployment

| Script | Address | Policy ID |
|---|---|---|
| vesting | [`addr_test1wzksv0tjfk…`](https://preprod.cardanoscan.io/address/addr_test1wzksv0tjfk4pa592n8qa8m0u0w9564ljj4jjrn4hmp8j88g7j5wle) | [`ad063d724daa1ed0…`](https://preprod.cardanoscan.io/tokenPolicy/ad063d724daa1ed0aa99c1d3edfc7b8b4d57f2956521ceb7d84f239d) |
| campaign | [`addr_test1wpu3ny693h…`](https://preprod.cardanoscan.io/address/addr_test1wpu3ny693hq8sx05uttt3n9mkswawzs0u365jcdg9a8l4dqcqdt6e) | [`791993458dc07819…`](https://preprod.cardanoscan.io/tokenPolicy/791993458dc07819f4e2d6b8ccbbb41dd70a0fe4754961a82f4ffab4) |
| crowdfund | [`addr_test1wrp92rwmlh…`](https://preprod.cardanoscan.io/address/addr_test1wrp92rwmlhhpmvpcr20qeznywsc88jn420y3md9nj249ekq0xkxhz) | [`c2550ddbfdee1db0…`](https://preprod.cardanoscan.io/tokenPolicy/c2550ddbfdee1db0381a9e0c8a64743073ca7553c91db4b392aa5cd8) |
| registry | [`addr_test1wzhseh4d7r…`](https://preprod.cardanoscan.io/address/addr_test1wzhseh4d7rp6yvt740uhahfgy4skm59w96cyv8atf3hcqvcctkvmx) | [`af0cdeadf0c3a231…`](https://preprod.cardanoscan.io/tokenPolicy/af0cdeadf0c3a2317eabf97edd2825616dd0ae2eb0461fab4c6f8033) |
| Settings | [`addr_test1wrl3t9s2ax…`](https://preprod.cardanoscan.io/address/addr_test1wrl3t9s2ax4nhj7uz9ceg98fh2ap4q8dye67r2mh8pk29kqsqlya9) | [`ff15960ae9ab3bcb…`](https://preprod.cardanoscan.io/tokenPolicy/ff15960ae9ab3bcbdc11719414e9baba1a80ed2675e1ab77386ca2d8) |

Protocol fee: 50 bps (0.5%), paid to the deployer's address. Settings changes wait at least one hour between proposal and apply. Deployment transactions: [Settings](https://preprod.cardanoscan.io/transaction/efca9d49e99a68b054275edde29d9d3e28c13a6ddaf20a5de22804b12c9b9cce), [registry](https://preprod.cardanoscan.io/transaction/bf384265ea0c548c88cacef1e941897de2e924475b596bf4bdcb2dfb41a4d6bf). Vesting, campaign and crowdfund need no deployment transaction: their addresses follow from the Settings and registry IDs (`off-chain/settings.json`, `off-chain/registry.json`).

## Run it

You need Aiken v1.1.24, Node 22 or later, and [just](https://just.systems).

```bash
just build                                       # compile validators, build the off-chain library
CARDANO_INIT_REQUIRE_DEVNET=1 just test          # Aiken tests, unit tests, and devnet tests on a throwaway Yaci chain
just -f devnet/Justfile dev                      # keep a local devnet running
just frontend                                    # website on http://localhost:3000
```

The website needs a Demeter API key for preprod. Copy `web/.env.example` to `web/.env.local` and fill it in. The key stays on the server: the browser talks to a small proxy that forwards only the requests the app needs.

## Testing

- 320 Aiken tests across the validators, most of them checking that an attack or a broken rule fails.
- 71 off-chain unit tests.
- A devnet end-to-end test on a local Yaci chain: launch Settings, lock, pause (spending fails), unpause, spend.
- Mutation testing: each on-chain rule of the campaign, crowdfund and registry validators, and of vesting's crowdfund path, was removed in turn to check that a test fails. All 140 mutations are caught.

## Known limitations

- One claim per vault per block, and one contribution or refund per crowdfund per block: they spend the same UTxO, so busy instances see contention.
- Campaign attribution counts holdings at payment-key addresses only, not script addresses.
- Every grant, vault and crowdfund UTxO needs about 1.5 ada as a minimum deposit, on top of the tokens it holds.
- The website's provider proxy has no rate limit, so heavy use could exhaust the Demeter quota.
- The operator's root is trusted within its bounds: the dispute delay, the guardian's limited vetoes, the vault balance and the public re-run.
- A creator can contribute to their own crowdfund to reach the goal and capture matching funds. Sponsors choose which crowdfunds to match.
- Preprod only. Nothing has been audited.

## Credits

Built for the Cardano DevX Hackathon by Benjamin ([@softalpha0](https://github.com/softalpha0)).

Built on [cardano-init](https://github.com/input-output-hk/cardano-init), IOG's [contracts-library](https://github.com/input-output-hk/contracts-library), [Aiken](https://aiken-lang.org), [MeshJS](https://meshjs.dev), [Yaci DevKit](https://devkit.yaci.xyz), [merkle-patricia-forestry](https://github.com/aiken-lang/merkle-patricia-forestry) and [Demeter](https://demeter.run).
