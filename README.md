# Backed

Money that unlocks only when the result is real.

**Live app:** https://web-hd4o.vercel.app (Cardano preprod)

## Why

On Cardano today, most rewards and raises run on trust. Teams get paid up front. Liquidity rewards go to whoever shows up before a snapshot and leaves after. If a raise falls short, backers wait for someone to send their money back.

Backed puts the money in a Cardano script and lets it out only when a rule is met.

## What it does

- **Campaigns.** A sponsor funds a vault to reward liquidity providers. Rewards are worked out from how long people held the qualifying token (an LP token, for example), posted as a Merkle root, and only become claimable after a dispute window. Anyone can re-run the numbers.
- **Raise.** A creator opens a crowdfund with a goal and a deadline. Miss the goal and every backer can take their money back. Hit it and the funds become a vesting grant to the creator, not a lump sum. Sponsors can add matching funds.
- **Vest.** Lock tokens for one person and release them over time, with an optional cliff.

Token sales (a launchpad) are next.

## How it works

```mermaid
flowchart LR
    S[Sponsor or backers] -->|lock tokens| V[(Script vault)]
    V --> P{Rule met?}
    P -->|time passed| C[Claim]
    P -->|root survived the dispute window| C
    P -->|goal met| G[Vesting grant] --> C
    P -->|goal missed| R[Refund]
```

Each vault, grant and crowdfund is one UTxO with its own state token. The protocol fee (capped at 5%) and where it goes are fixed when something is created and can't be changed later. A pause only stops new money coming in. Nobody, including us, can pause or redirect a claim or a refund.

## What the scripts guarantee

| Guarantee | Script |
|---|---|
| A beneficiary never gets more than has vested | `vesting` |
| A grant's terms never change after it's created | `vesting` |
| A reward root can't be claimed before its dispute window ends | `campaign` |
| A vault never pays out more than it holds | `campaign` |
| A missed goal always means full refunds; a met goal always means one grant to the creator | `crowdfund` |
| Pausing can't block claims, refunds or cancels | all |

Full spec: [spec/backed.md](spec/backed.md)

## Deployed on preprod

| Script | Address | Policy ID |
|---|---|---|
| vesting | [addr_test1wzksv0…j5wle](https://preprod.cardanoscan.io/address/addr_test1wzksv0tjfk4pa592n8qa8m0u0w9564ljj4jjrn4hmp8j88g7j5wle) | `ad063d724daa1ed0aa99c1d3edfc7b8b4d57f2956521ceb7d84f239d` |
| campaign | [addr_test1wpu3ny…qdt6e](https://preprod.cardanoscan.io/address/addr_test1wpu3ny693hq8sx05uttt3n9mkswawzs0u365jcdg9a8l4dqcqdt6e) | `791993458dc07819f4e2d6b8ccbbb41dd70a0fe4754961a82f4ffab4` |
| crowdfund | [addr_test1wrp92r…xkxhz](https://preprod.cardanoscan.io/address/addr_test1wrp92rwmlhhpmvpcr20qeznywsc88jn420y3md9nj249ekq0xkxhz) | `c2550ddbfdee1db0381a9e0c8a64743073ca7553c91db4b392aa5cd8` |
| registry | [addr_test1wzhseh…tkvmx](https://preprod.cardanoscan.io/address/addr_test1wzhseh4d7rp6yvt740uhahfgy4skm59w96cyv8atf3hcqvcctkvmx) | `af0cdeadf0c3a2317eabf97edd2825616dd0ae2eb0461fab4c6f8033` |
| Settings | [addr_test1wrl3t9…qlya9](https://preprod.cardanoscan.io/address/addr_test1wrl3t9s2ax4nhj7uz9ceg98fh2ap4q8dye67r2mh8pk29kqsqlya9) | `ff15960ae9ab3bcbdc11719414e9baba1a80ed2675e1ab77386ca2d8` |

Settings launch: [efca9d49…](https://preprod.cardanoscan.io/transaction/efca9d49e99a68b054275edde29d9d3e28c13a6ddaf20a5de22804b12c9b9cce) · Registry: [bf384265…](https://preprod.cardanoscan.io/transaction/bf384265ea0c548c88cacef1e941897de2e924475b596bf4bdcb2dfb41a4d6bf)

## Run it

You need Aiken v1.1.24, Node 22+, [just](https://just.systems) and, for the devnet, Yaci DevKit.

```bash
just build                                # compile scripts and the off-chain code
CARDANO_INIT_REQUIRE_DEVNET=1 just test   # all tests, including a local devnet
just frontend                             # website on http://localhost:3000
```

The website needs a Demeter preprod key. Copy `web/.env.example` to `web/.env.local` and fill it in. The key stays on the server.

## Tests

- 320 Aiken tests. Most of them try an attack and check that it fails.
- 71 off-chain unit tests.
- Mutation testing: each rule in the campaign, crowdfund and registry scripts was removed in turn. All 140 mutations were caught.
- A devnet run on a local Yaci chain covering Settings launch, pause and unpause. End-to-end devnet tests for each product aren't written yet.

## Known limitations

- Busy vaults and crowdfunds handle one claim, contribution or refund per block.
- Campaign rewards only count holdings at normal wallet addresses, not script addresses.
- Every vault, grant and crowdfund locks about 1.5 ada as a minimum deposit.
- A creator could back their own crowdfund to reach the goal and attract matching. Sponsors pick which ones they match.
- The site's chain proxy has no rate limit yet.
- Preprod only. Not audited.

## Credits

Built by Benjamin ([@softalpha0](https://github.com/softalpha0)) for the Cardano DevX Hackathon.

Built with [cardano-init](https://github.com/input-output-hk/cardano-init), IOG's [contracts-library](https://github.com/input-output-hk/contracts-library), [Aiken](https://aiken-lang.org), [MeshJS](https://meshjs.dev), [Yaci DevKit](https://devkit.yaci.xyz), [merkle-patricia-forestry](https://github.com/aiken-lang/merkle-patricia-forestry) and [Demeter](https://demeter.run).
