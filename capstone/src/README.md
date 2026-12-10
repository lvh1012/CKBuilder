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
├── package.json                 # Root TS scripts (build, typecheck, test)
├── tsconfig.base.json           # Shared strict TS compiler config
├── schema/
│   ├── vault.mol                # Single source of truth: 88-byte VaultConfig schema
│   └── vault.json               # Generated Molecule JSON IR
├── contracts/
│   ├── vault-core/              # Pure #![no_std] 0-heap validation logic (147 tests, 100% mutation kill)
│   └── autopay-vault-lock/      # Full 0-heap RISC-V CKB Lock Script (14,312B stripped, build.rs)
├── tests/                       # 136 ckb-testtool tests (happy/attacks/misconfigured/overflow/DoS) + fixtures/{xudt,output-only}
├── deployment/                  # Pudge Testnet immutable data2 deployment artifacts (scripts.json, deployment.toml, migrations/)
├── packages/sdk/                # @autopay/sdk (88-byte VaultConfig codec 16/16; W11 builders + rescue CLI)
├── keeper/                      # @autopay/keeper (W11 permissionless collect/close loop)
├── demo-api/                    # @autopay/demo-api (W11 HTTP 402 payment-gated API)
├── app/                         # @autopay/app (W11 Next.js + CCC wallet UI)
├── scripts/find_clang           # Clang 14+ / 18+ discovery helper for RISC-V builds
└── docs/
    ├── design.md                # Decision 0 status, threat model, cell layouts, 5 Mermaid flows
    └── spikes/                  # Reproducible verification spikes + offckb 0.5.0 system-scripts.json
```

## Pudge Testnet Deployment (Week 10 — Immutable `data2`)

The full **0-heap** `autopay-vault-lock` binary (`14,312` bytes stripped, SHA-256 `b632dbfa67cbac06e9ee089d4af32061cf534fd77b86a3fbba577c5299ec2d40`, 0 debug/`alloc`/`buddy_alloc` symbols) is deployed immutably on **CKB Pudge Testnet** without Type ID (`enable_type_id = false`, RPC verified `output[0].type === null` — required by Decision 8 and Decision 3 `[M-1]`):

| Parameter / Transaction | Value / Hash | Block / Notes |
|---|---|---|
| **`codeHash` (`data_hash`)** | `0xdb1bfe434659ef18b6d923d83b33e6fb59e29b7453403113664fe229b1c4511e` | `hashType: "data2"`, `depType: "code"`, `enable_type_id = false`, `output[0].type === null` ([scripts.json](deployment/scripts.json)) |
| **Deploy Tx (`outPoint.index: 0`)** | [`0xab0f1d378a29a2206c6ec4742f12a588f42d7998426b404c7a2204d5c240813b`](https://pudge.explorer.nervos.org/transaction/0xab0f1d378a29a2206c6ec4742f12a588f42d7998426b404c7a2204d5c240813b) | Block `23332813` (`14,312` B binary, `14,373` CKB cell capacity; [deployment.toml](deployment/testnet/autopay-vault-lock/deployment.toml)) |
| **Live Smoke Tx 1 — `create`** | [`0xbdf332cdd228ea8adf18ba699d66ac3780666c35856bafd745a3659818963211`](https://pudge.explorer.nervos.org/transaction/0xbdf332cdd228ea8adf18ba699d66ac3780666c35856bafd745a3659818963211) | Block `23332908` (3-lock isolation `owner != keeper != provider`; 190 CKB vault: 129 reserve + 61 amount, `period_since = 0x8000_0000_0000_0003`) |
| **Live Smoke Tx 2 — `collect`** | [`0x9a73a4570ac1b4b9cd2df02d2448d6bda66fec2ffdd8c825f03d5b397f63a9ec`](https://pudge.explorer.nervos.org/transaction/0x9a73a4570ac1b4b9cd2df02d2448d6bda66fec2ffdd8c825f03d5b397f63a9ec) | Block `23332914` (permissionless, `collect - base = 6 >= 3`; `offckb debug`: **`38,956`** lock cycles vs `1,652,718` keeper secp256k1 cycles) |
| **Live Smoke Tx 3 — `cancel`** | [`0x408f31fdc99bee1ebccf7510392c2e388328eaf1afa01ccaff1420b890bbf3b2`](https://pudge.explorer.nervos.org/transaction/0x408f31fdc99bee1ebccf7510392c2e388328eaf1afa01ccaff1420b890bbf3b2) | Block `23332918` (Owner Mode, reclaims 129 CKB successor; `offckb debug`: **`11,386`** lock cycles vs `1,613,130` owner secp256k1 cycles) |

## Build, Schema, Test & Mutation Commands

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

# TypeScript workspace
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

## Documentation

- [Architecture & Security Design](docs/design.md) — Decision 0 status, threat model, cell layouts, Mermaid flows, and invariant-to-test mapping.
- [System Analysis & Design Specification](Capstone%20System%20Design.en.md) — Full L1/off-chain protocol specification, error code registry, and evidence catalog.
- [Capstone Roadmap](Capstone%20Roadmap.en.md) — Research findings, Decisions 0–12, and Weeks 9–12 schedule.
- [Pinned Versions](VERSIONS.md) — Exact verified local and CI toolchain versions.
- [Verification Spikes](docs/spikes/README.md) — Runnable spike scripts and prototype benchmarks.
