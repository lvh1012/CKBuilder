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
│   ├── vault-core/              # Pure #![no_std] validation logic (100% mutation kill target)
│   └── autopay-vault-lock/      # RISC-V CKB Lock Script binary (Week 9 stub -> Week 10 full)
├── tests/                       # ckb-testtool harness (Loader + failed_txs dumper)
├── packages/sdk/                # @autopay/sdk (88-byte VaultConfig codec; W11 builders + rescue CLI)
├── keeper/                      # @autopay/keeper (W11 permissionless collect/close loop)
├── demo-api/                    # @autopay/demo-api (W11 HTTP 402 payment-gated API)
├── app/                         # @autopay/app (W11 Next.js + CCC wallet UI)
├── scripts/find_clang           # Clang 14+ / 18+ discovery helper for RISC-V builds
└── docs/
    ├── design.md                # Decision 0 status, threat model, cell layouts, 5 Mermaid flows
    └── spikes/                  # Reproducible verification spikes + offckb 0.5.0 system-scripts.json
```

## Build, Schema, Test & Mutation Commands

Run inside `capstone/src/`:

```bash
# Regenerate Rust and JS/TS bindings from schema/vault.mol
make generate

# Verify committed generated files match schema/vault.mol
make check-schema

# Build & strip RISC-V release binary -> build/release/autopay-vault-lock
make build

# Run Rust workspace checks, lints, formatting, and tests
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
