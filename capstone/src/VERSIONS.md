# Verified Tool & Dependency Versions

Every version below was verified directly on the Capstone development VM (2026-12-09) and pinned for reproducible local and CI builds (System Design NFR-07).

| Tool / Crate / Package | Pinned / Verified Version | Notes |
|---|---|---|
| **Rust (`rustc` / `cargo`)** | `1.95.0` (`59807616e 2026-04-14`) | Pinned in `rust-toolchain.toml` (components: `rustfmt`, `clippy`; target: `riscv64imac-unknown-none-elf`), matching `ckb-script-templates` CI |
| **CKB node (`ckb`)** | `0.208.0` (`585395c 2026-07-14`) | Bundled by `offckb 0.5.0` (`defaultCKBVersion`) |
| **OffCKB (`offckb`)** | `0.5.0` | Devnet genesis includes Fiber contracts; `docs/spikes/system-scripts.json` regenerated with `offckb system-scripts` |
| **Clang / LLVM (`clang`, `llvm-ar`, `llvm-objcopy`)** | `18.1.3` (`Ubuntu clang version 18.1.3`) | Discovered by `scripts/find_clang` |
| **Molecule compiler (`moleculec`)** | `0.9.2` | Generates `contracts/vault-core/src/generated.rs` and `schema/vault.json` |
| **Molecule JS/TS generator (`moleculec-es`)** | `0.4.6` | Generates `packages/sdk/src/generated/vault.{js,d.ts}` with `-generateTypeScriptDefinition true -hasBigInt true` |
| **CKB Debugger (`ckb-debugger`)** | `1.1.2` | Replays `failed_txs/*.json` dumped by `ckb-testtool` |
| **Mutation testing (`cargo-mutants`)** | `27.1.0` | Enforces 0 missed mutants on `vault-core` (`make mutants`) |
| **Node.js (`node`)** | `v22.23.5` | Runtime for SDK, Keeper, Demo API, and spike scripts |
| **pnpm (`pnpm`)** | `12.21.0` | Monorepo workspace manager (`pnpm-workspace.yaml`) |
| **`ckb-std`** | `1.1.0` (`"1.1"`) | `default-features = false` in `vault-core`; full RISC-V runtime in `autopay-vault-lock` |
| **`ckb-testtool`** | `1.1.1` (`"1.1"`) | On-chain contract test harness (`tests/`) |
| **`molecule`** | `0.9.2` (`"0.9"`) | `default-features = false` in `vault-core` (`#![no_std]`) |
| **`@ckb-ccc/core`** | `1.24.0` | Target CCC SDK version for SDK, Keeper, Demo API, and spikes |

## Upgrade Policy

Do not bump pinned toolchain versions without re-running:
1. `make check-schema && make build && make test && make clippy && make fmt-check && make mutants`
2. The spike suite in `docs/spikes/` (notably `s1.cjs` against freshly generated `system-scripts.json` if `offckb` changes genesis scripts, and `xudt-vault` cycle measurements).
