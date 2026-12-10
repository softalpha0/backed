# AGENTS.md — briefing for coding agents (Claude Code, Codex, Gemini)

Read this whole file before writing code. Then read `docs/02-HACKATHON-RULES.md` and `docs/03-KANE-INTEGRATION.md`. When in doubt, those two files win over your memory of Kane CLI.

## 1. What we're building

**Saboteur**: plants real bugs in a web app one at a time, runs the app's Kane CLI test suite against each broken build, reports which bugs Kane caught and which got through, then has Claude write a new Kane `_test.md` for each miss and keeps it only if Kane proves it passes on the clean app and fails on the bugged app.

- PRD: `docs/01-PRD.md`
- Architecture + contracts: `docs/04-ARCHITECTURE.md`
- Mutations: `docs/05-MUTATIONS.md`
- Claude prompts + loop: `docs/06-AGENT-PROMPTS.md`
- Plan: `docs/07-BUILD-PLAN.md`

## 2. Done statement

On a fresh clone, `pnpm saboteur run` on the demo shop prints a before score and an after score, writes `reports/latest/report.md` + `report.json`, and every verdict links to a real Kane result.

## 3. Hard rules (hackathon)

1. Deadline Thu 19 Nov 2026, 11:59 PM IST (7:29 PM Lagos). Feature freeze Thu 10:00 AM Lagos.
2. Everything in this repo is new work from 18 Nov onward. Don't paste in code from other projects.
3. All browser work goes through **Kane CLI**. No Playwright/Puppeteer/Selenium of our own. No fake Kane results, ever.
4. Judges must be able to run it: keep `--replay` mode working (no Anthropic key needed).
5. Never commit secrets, `.env`, or `.testmuai/evidence/`. Do commit `output-*/` folders next to `_test.md` files.
6. Numbers in README/report come only from real runs.

## 4. Kane CLI rules (from the official docs — don't improvise)

1. Only `packages/kane` spawns `kane-cli`. Everyone else calls its functions.
2. Spawn with `stdio: ['ignore', 'pipe', 'pipe']` and pass `--agent` → NDJSON on stdout, progress on stderr.
3. Commands we use:
   - suite: `kane-cli testrun run <a_test.md> <b_test.md> … --agent --headless [--no-adaptive-heal] [--parallel N]` → ends with `testrun_done`. Paths must be explicit `_test.md` files (a folder is not a valid path); `packages/kane` globs `tests/kane/**/*_test.md` and passes them
   - one file: `kane-cli testmd run <file> --agent --headless [--no-adaptive-heal]` → ends with `test_md_done`
   - ad-hoc (fallback): `kane-cli run "<objective>" --agent --headless` → ends with `run_end`
4. Always read the exit code too. Exit codes and every event field: `docs/03-KANE-INTEGRATION.md` §2–3.
5. Mutant runs use `--no-adaptive-heal`. Clean runs don't.
6. If events stop for > 60 s and the process is alive, wait. Kane has its own timeout.
7. `run_end.run_dir` is legacy, don't read it. Evidence lives in the pack (`{session_dir}/evidence/*.evidence`, a zip).
8. Writing `_test.md`: name ends `_test.md`; frontmatter keys only from the documented list (unknown keys are rejected); every step is `## Heading` + plain-English objective; every step ends in a visible check of the result. Full rules: `docs/03` §5.
9. CI auth: `--username "$LT_USERNAME" --access-key "$LT_ACCESS_KEY"`. Never `kane-cli login` in CI. Never ask a human to paste an access key into chat.
10. Stop and report clearly if kane-cli is not installed, not signed in, or out of credits.

Kane's own agent instructions can be appended here with:
`curl -fsSL https://www.testmuai.com/kane-cli-agent/AGENTS.md >> AGENTS.md`
(PowerShell: `cmd /c "curl.exe -fsSL https://www.testmuai.com/kane-cli-agent/AGENTS.md >> AGENTS.md"`). Or install the skill: `npx @testmuai/kane-cli-skill`.

## 5. Stack and commands

- Node 20+, pnpm workspaces, TypeScript strict, Biome, Vitest.
- Demo app: Vite + React + TS in `apps/shop`, served by `vite preview --port 4173 --strictPort`.
- LLM: `@anthropic-ai/sdk`; model from `ANTHROPIC_MODEL` env; never hard-code a model id.
- Developer is on **Windows/PowerShell**: use `node:path`, no bash-only scripts in `package.json`, no `rm -rf` (use `fs.rm`).

```bash
pnpm i
pnpm --filter shop dev          # app dev server
pnpm --filter shop preview      # :4173
pnpm saboteur doctor
pnpm saboteur baseline
pnpm saboteur attack [--only M03]
pnpm saboteur fill [--only M03]
pnpm saboteur run [--replay]
pnpm test && pnpm biome check && pnpm -r typecheck
```

## 6. How to work

1. Make a plan first, then build one feature at a time. Commit after each working feature (`feat(kane): parse testrun events`).
2. Riskiest first: the hour-1 spike in `docs/07` §1 decides how attack runs work. Don't build `attack` until the spike result is in `BUILD_LOG.md`.
3. Keep `main` working. Pull before work.
4. After each block, add a dated line to `BUILD_LOG.md`: what works, credits used, what's next.
5. Stuck 30 min: write state to `BUILD_LOG.md`, then simplify or cut. Cut order: `docs/07` §5.
6. Don't edit `apps/shop/ROUTES.md` without changing the app in the same commit (Claude's prompts depend on it).
7. Don't change mutant patches after a report has been generated from them; add a new mutant id instead.

## 7. Style for anything public (README, report, posts)

Plain words, short sentences, no hype ("revolutionary", "seamless", "leverage", "unlock"), no em dashes in public copy. Write like a developer explaining it to a friend.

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
