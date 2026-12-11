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

- **Launch.** Sell a new token at a fixed price with a soft and hard cap, and an optional allowlist with per-wallet caps. Miss the soft cap and every buyer gets a refund. Hit it and buyers claim their tokens, straight away or through a vesting schedule, and the team gets the proceeds. Unsold tokens go back to the team.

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
| A sale creator can never take tokens owed to buyers, or block a refund | `sale` |
| Pausing can't block claims, refunds or cancels | all |

Full spec: [spec/backed.md](spec/backed.md)

## Deployed on preprod

| Script | Address | Policy ID |
|---|---|---|
| vesting | [addr_test1wz2zse…pvnjs](https://preprod.cardanoscan.io/address/addr_test1wz2zsem69lc007anf6sj8h0xh8exqhprlevrum2p5t2l55gcpvnjs) | `9428677a2ff0f7fbb34ea123dde6b9f2605c23fe583e6d41a2d5fa51` |
| campaign | [addr_test1wpu3ny…qdt6e](https://preprod.cardanoscan.io/address/addr_test1wpu3ny693hq8sx05uttt3n9mkswawzs0u365jcdg9a8l4dqcqdt6e) | `791993458dc07819f4e2d6b8ccbbb41dd70a0fe4754961a82f4ffab4` |
| crowdfund | [addr_test1wppufs…kve45](https://preprod.cardanoscan.io/address/addr_test1wppufsu3jfhnkfrg20c2pwwsj6ll98g4jrav0c2z64kxx5qekve45) | `43c4c391926f3b246853f0a0b9d096bff29d1590fac7e142d56c6350` |
| sale | [addr_test1wpsa5p…54ffp](https://preprod.cardanoscan.io/address/addr_test1wpsa5p08j0j77qnrjyd4ph8dd2t4xd6uc23ypz4mpvcazpgl54ffp) | `61da05e793e5ef0263911b50dced6a9753375cc2a2408abb0b31d105` |
| registry | [addr_test1wzpsuk…anqcf](https://preprod.cardanoscan.io/address/addr_test1wzpsuks93rj4se9h36eqvp6t6ul7vxecjwlf2k6l0zmv78c0anqcf) | `830e5a0588e55864b78eb206074bd73fe61b3893be955b5f78b6cf1f` |
| Settings | [addr_test1wrl3t9…qlya9](https://preprod.cardanoscan.io/address/addr_test1wrl3t9s2ax4nhj7uz9ceg98fh2ap4q8dye67r2mh8pk29kqsqlya9) | `ff15960ae9ab3bcbdc11719414e9baba1a80ed2675e1ab77386ca2d8` |

Settings launch: [efca9d49…](https://preprod.cardanoscan.io/transaction/efca9d49e99a68b054275edde29d9d3e28c13a6ddaf20a5de22804b12c9b9cce) · Registry: [62fc0025…](https://preprod.cardanoscan.io/transaction/62fc002522aff7e9eb283e89a2ce8028ef62e30220adad57a76a0df93e497727)

## Run it

You need Aiken v1.1.24, Node 22+, [just](https://just.systems) and, for the devnet, Yaci DevKit.

```bash
just build                                # compile scripts and the off-chain code
CARDANO_INIT_REQUIRE_DEVNET=1 just test   # all tests, including a local devnet
just frontend                             # website on http://localhost:3000
```

The website needs a Demeter preprod key. Copy `web/.env.example` to `web/.env.local` and fill it in. The key stays on the server.

## Tests

- 420 Aiken tests. Most of them try an attack and check that it fails.
- 90 off-chain unit tests.
- Mutation testing: each rule in the campaign, crowdfund and registry scripts was removed in turn. All 140 mutations were caught.
- A devnet run on a local Yaci chain covering Settings launch, pause and unpause. End-to-end devnet tests for each product aren't written yet.

## Known limitations

- Busy vaults and crowdfunds handle one claim, contribution or refund per block.
- Campaign rewards only count holdings at normal wallet addresses, not script addresses.
- Every vault, grant and crowdfund locks about 1.5 ada as a minimum deposit.
- A creator could back their own crowdfund to reach the goal and attract matching. Sponsors pick which ones they match.
- The site's chain proxy has no rate limit yet.
- Buyers who claim a sale into vesting can't claim while the protocol is paused, and pay the vesting fee current at claim time.
- Preprod only. Not audited.

## Credits

Built by Benjamin ([@softalpha0](https://github.com/softalpha0)) for the Cardano DevX Hackathon.

Built with [cardano-init](https://github.com/input-output-hk/cardano-init), IOG's [contracts-library](https://github.com/input-output-hk/contracts-library), [Aiken](https://aiken-lang.org), [MeshJS](https://meshjs.dev), [Yaci DevKit](https://devkit.yaci.xyz), [merkle-patricia-forestry](https://github.com/aiken-lang/merkle-patricia-forestry) and [Demeter](https://demeter.run).
