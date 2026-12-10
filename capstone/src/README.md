# CKB Autopay Vault

Non-custodial recurring payment vaults on Nervos CKB L1 (supporting plain CKB and plain 16-byte xUDT tokens), paired with a permissionless Keeper, TypeScript SDK + standalone `rescue` CLI, HTTP 402 Demo API, and Web UI.

## Overview

- **On-chain enforcement:** A single `#![no_std]` RISC-V Lock Script (`autopay-vault-lock`, deployed immutably via `data2`) enforces exact per-period `amount`, relative block-metric `period_since`, fixed `provider_lock_hash`, instant owner-mode withdrawal (`cancel` / `topUp` / `partialWithdraw`), and permissionless depleted-vault `close` after a 1-period grace window.
- **Why a Lock Script?** Using input `since` leaves the cell's `type` slot free so a vault cell can hold xUDT directly, avoids header deps/proxy locks, and blocks type-script and non-empty-data payout griefing.
- **Why not a plain CKB transfer or session key?** Plain CKB transfers require manual re-signing every cycle; session keys require an online delegated signing key and enforce no per-period cadence. Autopay Vault requires zero online keys for recurring collection.

## Directory Layout

```text
capstone/src/
├── .cargo/mutants.toml          # Excludes generated.rs from cargo-mutants
├── Cargo.toml                   # Rust workspace (vault-core, autopay-vault-lock, tests)
├── Makefile                     # generate, check-schema, build, test, check, clippy, fmt, mutants
├── VERSIONS.md                  # Pinned local & CI toolchain versions
├── rust-toolchain.toml          # Rust 1.95.0 + rustfmt + clippy + riscv64imac-unknown-none-elf
├── pnpm-workspace.yaml          # TypeScript monorepo workspace
├── package.json                 # Root TS scripts (build, typecheck, test, test:devnet, demo)
├── jest.devnet.config.cjs       # Jest config for real CKB 0.208.0 devnet E2E suite
├── tsconfig.base.json           # Shared strict TS compiler config
├── schema/
│   ├── vault.mol                # Single source of truth: 88-byte VaultConfig schema
│   └── vault.json               # Generated Molecule JSON IR
├── contracts/
│   ├── vault-core/              # Pure #![no_std] 0-heap validation logic (147 tests, 100% mutation kill)
│   └── autopay-vault-lock/      # Full 0-heap RISC-V CKB Lock Script (14,312B stripped, build.rs)
├── tests/                       # 136 ckb-testtool tests (happy/attacks/misconfigured/overflow/DoS) + fixtures/{xudt,output-only}
├── deployment/                  # Pudge Testnet immutable data2 deployment artifacts (scripts.json, deployment.toml, migrations/)
├── packages/sdk/                # @autopay/sdk (58/58 tests: 88B codec, BP-1..BP-6, raw RPC, allowlists, autopay-rescue CLI)
├── keeper/                      # @autopay/keeper (9/9 tests: serialized collect/close loop, 2-signer xUDT merge, RBF recovery, caps)
├── demo-api/                    # @autopay/demo-api (11/11 tests: HTTP 402 gate, CkbSecp256k1 + EvmPersonal, HMAC, Decision 9 verifier)
├── app/                         # @autopay/app (Next.js 16.4.6 + React 19.3.0 + @ckb-ccc/connector-react 2.3.1 dashboard)
├── tests-devnet/                # 7/7 real CKB 0.208.0 devnet E2E tests (CKB, xUDT, RBF, rescue CLI, OmniLock 0x12 402)
├── scripts/
│   ├── demo.ts                  # End-to-end devnet demo script (CKB + xUDT + 402 + Keeper + close)
│   └── find_clang               # Clang 14+ / 18+ discovery helper for RISC-V builds
└── docs/
    ├── design.md                # Decision 0 status, threat model, cell layouts, 5 Mermaid flows
    └── spikes/                  # Reproducible verification spikes + offckb 0.5.0 system-scripts.json
```

## Pudge Testnet Deployment & Live E2E Proofs (Weeks 10–11 — Immutable `data2`)

The full **0-heap** `autopay-vault-lock` binary (`14,312` bytes stripped, SHA-256 `b632dbfa67cbac06e9ee089d4af32061cf534fd77b86a3fbba577c5299ec2d40`, 0 debug/`alloc`/`buddy_alloc` symbols) is deployed immutably on **CKB Pudge Testnet** without Type ID (`enable_type_id = false`, RPC verified `output[0].type === null` — required by Decision 8 and Decision 3 `[M-1]`):

- **`codeHash` (`data_hash`)**: `0xdb1bfe434659ef18b6d923d83b33e6fb59e29b7453403113664fe229b1c4511e` (`hashType: "data2"`, `depType: "code"`, `outPoint.index: 0` — [scripts.json](deployment/scripts.json), [deployment.toml](deployment/testnet/autopay-vault-lock/deployment.toml))
- **Deploy Tx**: [`0xab0f1d378a29a2206c6ec4742f12a588f42d7998426b404c7a2204d5c240813b`](https://pudge.explorer.nervos.org/transaction/0xab0f1d378a29a2206c6ec4742f12a588f42d7998426b404c7a2204d5c240813b) (Block `23332813`, `14,312` B binary, `14,373` CKB cell capacity, `output[0].type === null`)

### Week 11 Live 3-Lock E2E Proofs — CKB Mode (`61 CKB` / 3 blocks, grace 15)

Strict 3-lock isolation (`owner != fee != provider`; `feeLock` funded 500 CKB at [`0x63132bb4220f457b067ae361963ef345b4867fd5b33ef469ba22bf1a9c43c896`](https://pudge.explorer.nervos.org/transaction/0x63132bb4220f457b067ae361963ef345b4867fd5b33ef469ba22bf1a9c43c896), block `23337556`):

| Step | Transaction Hash (Pudge Explorer) | Block | Verified Details & `offckb debug` Cycles |
|---|---|---:|---|
| **Vault A `createVault`** | [`0xf0976ef81c4518474b260be821b8d918f5984c5264d8c6daebebd54b216c6ebc`](https://pudge.explorer.nervos.org/transaction/0xf0976ef81c4518474b260be821b8d918f5984c5264d8c6daebebd54b216c6ebc) | `23337559` | 251 CKB vault + 61 CKB Period 1; live `demo-api` verified `402 → 200 OK` (`expiresAtBlock = 23337577`) → Bearer `200 OK` |
| **Vault A `collect`** | [`0x9a786217d7e70b5c9c8a0aa310e9fddc8c12c10f92df25923227b53fa560fef5`](https://pudge.explorer.nervos.org/transaction/0x9a786217d7e70b5c9c8a0aa310e9fddc8c12c10f92df25923227b53fa560fef5) | `23337565` | Permissionless (`feeSigner != provider`), 61 CKB → provider, 190 CKB successor; **`38,956`** lock cycles (`1,639,950` secp256k1) |
| **Vault A `cancel`** | [`0xca2b81669bad36bfd055e30d9793ef98aba0659fe596f1667e31c16b3a9bf7e1`](https://pudge.explorer.nervos.org/transaction/0xca2b81669bad36bfd055e30d9793ef98aba0659fe596f1667e31c16b3a9bf7e1) | `23337568` | Owner Mode reclaimed 190 CKB; **`11,386`** lock cycles (`1,656,153` secp256k1) |
| **Vault B `createVault`** | [`0xc5f5a296fee21bac5a2e574dcbc8cadba9ea2c5654e8d5f26791f1b9c76e9a2e`](https://pudge.explorer.nervos.org/transaction/0xc5f5a296fee21bac5a2e574dcbc8cadba9ea2c5654e8d5f26791f1b9c76e9a2e) | `23337572` | 190 CKB vault + 61 CKB Period 1 |
| **Vault B `collect`** | [`0xf9878d8b9c64a47282fd73928126d41f9f23254138f3f684643c082edf06a373`](https://pudge.explorer.nervos.org/transaction/0xf9878d8b9c64a47282fd73928126d41f9f23254138f3f684643c082edf06a373) | `23337578` | Vault depleted to 129 CKB reserve |
| **Vault B `close`** | [`0xebc820aa002f6daaf886226181074b33d18a4fe572d5bec7179ef5d46d160dcc`](https://pudge.explorer.nervos.org/transaction/0xebc820aa002f6daaf886226181074b33d18a4fe572d5bec7179ef5d46d160dcc) | `23337585` | Permissionless `close` resolved `owner_lock` preimage on-chain, refunded 129 CKB plain empty-data; **`27,821`** lock cycles (`1,653,044` secp256k1) |

### Week 11 Live E2E Proofs — 18-Decimal xUDT Mode (`20 × 10^18 > u64::MAX`, 36B Args)

Token `typeHash`: `0x0e29324b68719c14f9eacca47a1266075381601192f2518fcd2e24a93736c145` (`codeHash = 0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb`, `hashType = "type"`, 36B `args`):

| Step | Transaction Hash (Pudge Explorer) | Block | Verified Details & `offckb debug` Cycles |
|---|---|---:|---|
| **`issueXudtToken`** | [`0x81760d5c87d34f7d02c5dc05824425d8a566fe08ed1c5e8f18acc447d47e299a`](https://pudge.explorer.nervos.org/transaction/0x81760d5c87d34f7d02c5dc05824425d8a566fe08ed1c5e8f18acc447d47e299a) | `23337589` | Issued `200 × 10^18` xUDT units |
| **Vault C `createVault`** | [`0xa5410200bfc27bbee8f9d2a1431957809e1a111e71f7ad0ecc46c95084ab7db3`](https://pudge.explorer.nervos.org/transaction/0xa5410200bfc27bbee8f9d2a1431957809e1a111e71f7ad0ecc46c95084ab7db3) | `23337592` | `60e18` vault (214 CKB) + `20e18` P1; live `demo-api` verified `402 → 200 OK` (`expiresAtBlock = 23337610`) → Bearer `200 OK` |
| **Vault C `collect` (2-signer merge)** | [`0x294eeff7290149df909bdd71533bba04700307a64281900b72b8da9b3185f4d8`](https://pudge.explorer.nervos.org/transaction/0x294eeff7290149df909bdd71533bba04700307a64281900b72b8da9b3185f4d8) | `23337598` | `KeeperEngine` Variant A merged `20e18 → 40e18` at **0 new CKB** (`146 → 146 CKB`); **`48,450`** lock + **`18,800`** xUDT cycles |
| **Vault C `cancel`** | [`0x879cefb0be8af2af4f88e6e0a4372071bb30dba102452f4c297b9eceb33231e6`](https://pudge.explorer.nervos.org/transaction/0x879cefb0be8af2af4f88e6e0a4372071bb30dba102452f4c297b9eceb33231e6) | `23337601` | Owner Mode returned exact `40e18` (`120e18 → 160e18`, **0 burn**); **`11,386`** lock + **`13,529`** xUDT cycles |
| **Vault D `createVault`** | [`0x2b104fe42f63a5cddb43008bb43dfbaf872fb6ad509f82284b35ca161912ade2`](https://pudge.explorer.nervos.org/transaction/0x2b104fe42f63a5cddb43008bb43dfbaf872fb6ad509f82284b35ca161912ade2) | `23337605` | `20e18` vault (214 CKB) + `20e18` P1 |
| **Vault D `collect` (2-signer merge)** | [`0xd2642ba922cad6d6aabfe59541a82b7c4a7a37155b99ca5f549d71552f6ed02a`](https://pudge.explorer.nervos.org/transaction/0xd2642ba922cad6d6aabfe59541a82b7c4a7a37155b99ca5f549d71552f6ed02a) | `23337612` | Vault depleted to `0` tokens + `214 CKB` |
| **Vault D `close`** | [`0x5cd04439da2999d5aad812d782af6b886fb70d201f84c8bca1489193a398bcad`](https://pudge.explorer.nervos.org/transaction/0x5cd04439da2999d5aad812d782af6b886fb70d201f84c8bca1489193a398bcad) | `23337619` | Permissionless `close` resolved `owner_lock` preimage & refunded 214 CKB plain empty-data (`type = null`, `data = 0x`); **`28,893`** lock + **`15,926`** `input[0].type` cycles |

## Build, Schema, Test, Demo & Rescue Commands

Run inside `capstone/src/`:

```bash
# Regenerate Rust and JS/TS bindings from schema/vault.mol
make generate

# Verify committed generated files match schema/vault.mol
make check-schema

# Build & strip RISC-V release binary -> build/release/autopay-vault-lock
make build

# Run Rust workspace checks, lints, formatting, and tests (283/283 passing)
make check
make clippy
make fmt-check
make test

# Run mutation testing on pure vault-core logic (fails on any missed mutant)
make mutants

# TypeScript monorepo install, build, typecheck & offline tests (78/78 passing)
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test

# Real ephemeral CKB 0.208.0 devnet E2E suite (7/7 passing)
pnpm test:devnet

# Full CKB + xUDT + HTTP 402 + Keeper end-to-end devnet demo
pnpm demo

# Standalone Owner-Mode emergency rescue CLI (requires >=1 plain-CKB cell at owner_lock)
# Private key is loaded only via OWNER_PRIVKEY env or --privkey-file (never --privkey argv)
pnpm --filter @autopay/sdk exec autopay-rescue --help
OWNER_PRIVKEY=0x... pnpm --filter @autopay/sdk exec autopay-rescue \
  --network testnet --rpc https://testnet.ckbapp.dev/ --dry-run

# Generate isolated Pudge Testnet keys (FEE_PRIVKEY != PROVIDER_ADDRESS) for Free SaaS deploy
pnpm deploy:gen-keys
```

## Documentation

- [Free SaaS Deployment & CI-Gated CD Guide](DEPLOYMENT.md) — Zero-credit-card 1-click deployment on Vercel Free (`app/`) + Render Free (`demo-api/` Docker) + GitHub Actions Cron (`keeper --once`) & CI-gated CD.
- [Architecture & Security Design](docs/design.md) — Decision 0 status, threat model, cell layouts, Mermaid flows, and invariant-to-test mapping.
- [System Analysis & Design Specification](Capstone%20System%20Design.en.md) — Full L1/off-chain protocol specification, error code registry, and evidence catalog.
- [Capstone Roadmap](Capstone%20Roadmap.en.md) — Research findings, Decisions 0–12, and Weeks 9–12 schedule.
- [Pinned Versions](VERSIONS.md) — Exact verified local and CI toolchain versions.
- [Verification Spikes](docs/spikes/README.md) — Runnable spike scripts and prototype benchmarks.
