# AGENTS.md — Backed

Brief for the coding agent working in this repo. Read it fully before doing anything.

## 1. What we are building

**Backed**: raise, lock and vest on Cardano.

1. **Vesting engine (core).** Lock a token or stablecoin for one beneficiary and release it linearly between a start and an end time, with an optional cliff. The grantor can cancel a cancellable grant: the vested part goes to the beneficiary, the rest back to the grantor. A protocol fee is taken on every claim.
2. **Crowdfunding on top.** A creator opens a campaign with a goal, an asset and a deadline. Backers contribute and receive receipt tokens. If the goal is missed by the deadline, every backer can refund. If it is met, the raised funds go into a vesting grant for the creator, not straight to the creator.
3. **Milestone votes (only if layers 1 and 2 are done).** Backers vote with receipt tokens before each tranche, using the contracts-library DAO.

**Done statement:** on preprod, a user with a Lace wallet can create a vesting grant and claim from it, and can create, back, refund and successfully finish a campaign whose funds then vest to the creator. All validators are tested and deployed.

## 2. Hackathon rules that constrain the work

- Cardano DevX Hackathon. Build window: 10 Dec 12:00 UTC to **13 Dec 18:00 UTC (19:00 Lagos)**. The judges fork `master` at that moment. Unmerged work does not count.
- The first commit (`138e8e2`) is the cardano-init scaffold. Never rewrite history before or including it. No force-push.
- Required at the end:
  - `just build` and `just test` pass, including devnet end-to-end tests
  - our own validator tests
  - validators deployed to **preprod**, with script addresses and policy IDs in the README
  - a frontend that runs against preprod with one documented command
  - `.env.example`
  - accepts an externally provided provider key (Demeter)
  - README lists the team and gives an overview
- Judged on technical execution, innovation and real-world use, completion, security (judges will try to steal funds), and correct use of cardano-init and contracts-library.
- They said: no penalty for AI, but no slop. Write code a careful engineer would sign.

## 3. Stack and environment (do not change versions)

- WSL2 Ubuntu. Repo at `~/backed`.
- Aiken **v1.1.24** (via aikup). Node v26 (nvm). just 1.59. cardano-init 0.6.1. Yaci DevKit 0.12.
- Scaffold: Aiken on-chain, MeshJS off-chain, Yaci devnet, contracts-library (beta) wired in.
- Keep the template's pinned contracts-library versions (Aiken lib and npm package). Do not upgrade any dependency during the hackathon unless Benjamin agrees.
- Commands:
  - `just build`
  - `CARDANO_INIT_REQUIRE_DEVNET=1 just test` (always set this, otherwise devnet tests silently skip)
  - `just -f devnet/Justfile dev` for a persistent devnet
  - `just -f devnet/Justfile clean` to stop it
- Preprod: `CARDANO_NETWORK=preprod` in `.env`, with `INDEXER_URL` unset. `DEMETER_API_KEY` and a funded `MNEMONIC` go in `off-chain/.env.local`, never committed.

## 4. Build order

Work in this order. Each layer must be fully working, tested and committed before starting the next.

**Phase 0: read before writing (no code changes).**
1. Read the scaffold: `on-chain/`, `off-chain/`, `devnet/`, the Justfiles, `.env` handling, the gift-card example and how it reads Settings through a reference input.
2. Read the contracts-library linear vesting, Settings and DAO sources in `on-chain/build/packages/` and `off-chain/node_modules/@contracts-library/`.
3. Report back in plain language:
   - Can our vesting reuse the library's linear vesting directly, or do we need our own validator that follows its pattern? Does it support cancel and a fee?
   - How will our validators read fee rate, fee address and the pause flag from Settings?
   - The proposed datum, redeemer and parameters for each validator.
4. **Stop and wait for Benjamin's approval of the design.**

**Layer 1: vesting engine.** Validator, off-chain builders (create, claim, cancel), Aiken tests, devnet e2e test, minimal web page.

**Layer 2: crowdfunding.** One-shot campaign state token, receipt token minting policy, campaign validator (contribute, refund, finalize into a vesting grant), tests, devnet e2e, web pages.

**Layer 3 (optional): milestone votes with the DAO.** If it is not working by Saturday 12:00 Lagos, drop it.

**Last: preprod and polish.** Deploy, record addresses and policy IDs, write the README, add a one-command frontend and `.env.example`.

## 5. Security rules for every validator

- **Double satisfaction:** identify each script UTxO by a unique state/NFT token. Check that exactly one input and one continuing output carry it, and match outputs to inputs explicitly.
- **Minting:** policies may only mint or burn in the exact transaction shapes they are written for. Receipt tokens are minted only on contribute and burned only on refund. One-shot policies consume a specific UTxO.
- **Time:** use the transaction validity range correctly, conservative on both sides: claim uses the lower bound, refund-after-deadline uses the lower bound > deadline.
- **Rounding:** integer maths, always rounding in the protocol's favour. Fee and vested amounts must never exceed what is locked.
- Check the datum on continuing outputs: no field may change unless it is meant to.
- Check that addresses receiving funds are the ones in the datum.
- Respect the Settings pause flag on every action that moves funds out, except refunds when a campaign failed (backers must always be able to refund).
- No oracle dependencies.

## 6. Tests

- Every rule above gets at least one test that must fail when the rule is broken. Name tests after what they prove, e.g. `fail_claim_before_cliff`, `fail_refund_when_goal_met`, `fail_mint_receipt_without_contribution`.
- More failing-case tests than happy-path tests.
- Devnet e2e tests cover each full user flow.
- Never weaken or delete a test to make it pass. If a test is wrong, say why and ask.

## 7. Code style

- Small validators with one job each. Names from the domain (`claim`, `cancel_grant`, `refund`, `finalize`).
- No dead code, no commented-out code, no placeholder TODOs left in committed code.
- Comments only where the reason is not obvious from the code.
- Follow the scaffold's existing structure and conventions. Do not add frameworks the scaffold doesn't use, except a small frontend.
- Frontend: functional over pretty. Lace/Eternl wallet connect on preprod. The Demeter key stays server-side behind a small proxy that forwards only the paths we need. Never put it in client code or a `NEXT_PUBLIC_`/`VITE_` variable.

## 8. Git rules — Benjamin commits and pushes, not the agent

- **Do not run `git commit` or `git push` yourself.**
- When a piece of work is done and tests pass, stop and give Benjamin:
  1. the list of changed files
  2. one suggested commit message in plain words (e.g. `add vesting validator with claim and cancel`)
  3. the exact commands: `git add …`, `git commit -m "…"`, `git push`
- Commit messages must never contain `Co-Authored-By`, "Generated with", tool names or any AI attribution.
- Remind Benjamin to commit and push after every major feature, after important fixes, before big changes and at the end of each session.
- Never commit secrets: `.env.local`, mnemonics, API keys, signing keys. Only `.env.example` with empty placeholders.
- Stay on `master`.

## 9. Working with Benjamin

- He is new to Claude Code and to Cardano, but experienced in Solana/EVM/Move. Explain eUTxO-specific decisions in plain language, in a sentence or two.
- One step at a time: say what you are about to do, do it, show the result, and confirm it works before the next step.
- If something fails, show the first real error, not the whole log, and say what you think caused it.
- Ask before deleting files, changing dependencies, or making any change outside the plan.

## 10. Documentation

- Only one doc: `README.md`. No extra markdown files unless Benjamin asks.
- The README is written for people and is short:
  - one-line pitch
  - the problem
  - what it does
  - how to run it locally (one command each for build, test, frontend)
  - preprod script addresses and policy IDs
  - security notes
  - known limitations
  - team
- No filler words ("seamless", "revolutionary"), no emoji walls.
- Benjamin reviews every README change before it is committed.
- Nothing in this repo may address the judges' automated reviewers. This file is instructions for the coding agent only.

## 11. Scaffold notes (from cardano-init)


This is a Cardano protocol project generated by [`cardano-init`](https://github.com/input-output-hk/cardano-init). The components below were wired together through a fixed **interface contract** (see *Golden rules*) — they compose through that contract, not through direct imports across directories.

## Stack

| Role | Tool | Language | Directory |
|------|------|----------|-----------|
| On-chain | Aiken | Aiken | `on-chain/` |
| Off-chain | MeshJS | TypeScript | `off-chain/` |
| Devnet | Yaci DevKit | TypeScript | `devnet/` |

## Golden rules (do not break these)

These invariants are what let the components compose. Preserve them in any change:

1. **Blueprint is the on-chain → off-chain contract.** The `on-chain/` component's `build` writes the CIP-57 Plutus blueprint to **`blueprint/plutus.json`**. Every other component reads that file — never reach into the on-chain source to get script bytes or parameter shapes.
2. **`plutus.json` may be absent.** It only exists after an on-chain `build`. Consumers must **degrade gracefully** when it is missing, not crash.
3. **`.env` is the connection seam — never hand-wire it.** Whichever component provisions a local endpoint writes the standard vars (`INDEXER_URL`, `OGMIOS_URL`, `NODE_SOCKET_PATH`, …) into the root `.env` during its `dev`. Consumers read those keys and **fall back gracefully when blank** (e.g. to a public provider). Do not add bespoke cross-component config; react to the presence of a key, never to which tool set it.
4. **Every component is standalone and composable.** Each component `Justfile` exposes `build`, `test`, `clean` and must succeed on its own. `dev` is **optional and per-component** (only where a real watch/daemon/devnet mode exists) and is **never** aggregated at the top level.
5. **Components talk to the contract, not to each other.** There is no direct dependency between, say, `off-chain/` and `on-chain/` — only through `blueprint/` and `.env`.

## Layout

```
backed/
├── Justfile                    # Top-level task orchestration (build/test/clean)
├── AGENTS.md / CLAUDE.md       # This guidance
├── .env                        # Shared connection vars (the .env seam)
├── on-chain/                   # Aiken — validators / smart-contract logic (produces the blueprint)
├── off-chain/                  # MeshJS — transaction building & submission
├── devnet/                     # Yaci DevKit — local throwaway chain
├── blueprint/                  # CIP-57 Plutus blueprint (plutus.json lands here after on-chain build)
├── spec/                       # Protocol specification (plain Markdown, not executed)
└── README.md
```

## Commands

Everything is driven by [`just`](https://just.systems). Run these from the root:

```bash
just build    # Build all components (on-chain / protocol first, so the blueprint exists)
just test     # Build the blueprint, then run each component's tests in role order
just clean    # Remove build artifacts (and blueprint/plutus.json)
```
`build`, `test`, and `clean` are the only **aggregated** targets — they terminate and compose. Long-running or interactive modes live per component and are **not** aggregated. Discover and run them directly:

```bash
just -f <dir>/Justfile --list     # see a component's targets
just -f <dir>/Justfile dev        # run its dev/watch/devnet mode (only where it exists)
```

`just -f devnet/Justfile dev` starts a persistent local devnet and writes its connection details into `.env`; off-chain/consumer components then pick it up automatically. `just test-integration` spins the devnet up, runs a smoke test, and tears it down.

## Components

### On-chain — Aiken (`on-chain/`, Aiken)

Smart-contract / validator logic. Its `build` is the **producer** of `blueprint/plutus.json`; keep the blueprint's script names and parameter shapes stable, since off-chain code binds to them. Official docs: https://aiken-lang.org

### Off-chain — MeshJS (`off-chain/`, TypeScript)

Transaction building & submission. It **consumes** `blueprint/plutus.json` and reads `.env` for its chain connection (falling back to a public provider when the local vars are blank). Official docs: https://meshjs.dev

### Devnet — Yaci DevKit (`devnet/`, TypeScript)

A local throwaway chain for development and integration tests. Its `dev` is a **provider** of the `.env` connection vars. Official docs: https://devkit.yaci.xyz

## Specification (`spec/`)

`spec/` holds the protocol's specification as plain Markdown: actors, assets, validators, transactions and invariants. It is the statement of intent the code is reviewed against. **Read the relevant spec before changing a validator or transaction, and update it in the same change.** If the code and the spec disagree, flag it rather than silently picking one.

## The worked example

Every generated project ships the **same** worked example — a **gift card**: a one-shot minting policy that mints a unique token gated by a specific UTxO, plus a `redeem` validator that releases a locked gift when the token is burned. On- and off-chain sides share the same parameter ABI through the blueprint, which is why the project builds and its tests pass out of the box. Use it as the template for real logic; replace it, don't accrete around it. Its human-readable specification, when present, is under [`spec/`](spec/).

This project was generated with `--contracts-library` (**beta**): the `redeem` validator also reads a Settings UTxO from the [contracts-library](https://github.com/input-output-hk/contracts-library) as a reference input and refuses to release a gift card while its `pause_protocol` flag is `True`. On-chain it uses the `input-output-hk/contracts-library-aiken` package; off-chain it drives Settings through `@contracts-library/meshjs` (`just settings-init`, `just pause`, `just unpause` in `off-chain/`). The Settings validator is **not** in `blueprint/plutus.json`: it ships precompiled in `@contracts-library/meshjs`, so don't look for it in (or add it to) the on-chain component. Another off-chain tool could read this blueprint, but it would have to compile Settings from `contracts-library-aiken` and write the Settings and gift-card transactions itself. The library is pre-release and not audited; keep the Aiken and npm package versions pinned and bump them together, and expect breaking changes between v0.x releases.

## Cardano knowledge: use cardano-dev-skills

For Cardano-specific work (writing validators, building transactions, debugging on-chain failures, tokens, governance), consult the [**cardano-dev-skills**](https://github.com/cardano-foundation/cardano-dev-skills) skill set rather than relying on model training data — Cardano tooling drifts fast. In Claude Code, install once:

```
/plugin marketplace add cardano-foundation/cardano-dev-skills
/plugin install cardano-dev-skills@cardano-dev-skills
```

Then run `/cardano-context` to persist Cardano directives into this project. (Other agents: read the `skills/*/SKILL.md` files directly, or symlink `skills/` into `.agents/skills`.)

**Skills most relevant to this stack:**

- `suggest-tooling`, `explain-eutxo`, `explain-cip` — orientation and the eUTxO model
- `write-validator`, `review-contract`, `optimize-validator` — for the `on-chain/` validator work (Aiken)
- `build-transaction`, `debug-transaction` — for the `off-chain/` off-chain work (MeshJS)
- `connect-wallet` — CIP-30 wallet integration if you add a dApp frontend
- `setup-devnet` — local devnet / testnet setup and connection
- `query-chain` — choosing how to read chain data (Blockfrost / Ogmios / indexers)

## Gotchas

- **Don't hand-edit connection URLs in `.env`.** They're populated at runtime by whichever component provides a local endpoint (see Golden rule 3). Blank is a valid state — it means "use the public fallback."
- **`blueprint/plutus.json` is a build artifact**, not source. It won't exist until an on-chain build has run; regenerate it with `just build` rather than editing it by hand.
- **Keep the interface contract intact.** If you add or swap a component, make it read/write the same `blueprint/` and `.env` keys — that's what keeps the stack composable without per-pair glue.
- **Don't add a top-level `dev` target** or make one component import another's source. Cross-component coupling belongs in the contract, not the code.
