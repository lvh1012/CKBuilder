# Week 9 — 2026-12-27

Capstone: **CKB Autopay Vault**. A subscriber funds a cell once. A Lock Script then lets anyone collect exactly `amount` for one fixed provider, at most once per `period`, and the owner can take the rest back at any time.

The Week 9 code was committed on 2026-12-09, ahead of schedule ([`d31971b`](https://github.com/lvh1012/CKBuilder/commit/d31971b)). The repository has moved on since, so the numbers below refer to that commit unless stated otherwise.

## Completed

- Docs:
  - [What is Fiber Network?](https://www.fiber.world/docs)
  - [SSRI: Script-Sourced Rich Information](https://talk.nervos.org/t/en-cn-script-sourced-rich-information-script/8256/2)
  - [xUDT Script](https://docs.nervos.org/docs/ecosystem-scripts/xudt)
  - [Ecosystem Scripts](https://docs.nervos.org/docs/ecosystem-scripts/introduction) and the [`time-lock` of ckb-proxy-locks](https://github.com/ckb-devrel/ckb-proxy-locks#time-lock)
  - [RFC 0017: `since`](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0017-tx-valid-since/0017-tx-valid-since.md), [RFC 0014: cycle costs](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0014-vm-cycle-limits/0014-vm-cycle-limits.md)
  - Prior art: [CadencePay](https://talk.nervos.org/t/11137)
- Design:
  - [System Design](../capstone/src/Capstone%20System%20Design.en.md): architecture (§3.1) and cell design (§4)
  - [design.md](../capstone/src/docs/design.md): the flows (create, collect, cancel, top-up, close), threat model, decision-to-test map
  - [vault.mol](../capstone/src/schema/vault.mol): the 88-byte config, one schema that generates both Rust and TypeScript
- Code, the skeleton in [capstone/src](../capstone/src/):
  - [vault-core](../capstone/src/contracts/vault-core/): the validation rules as pure `no_std` functions, 139 tests
  - [autopay-vault-lock](../capstone/src/contracts/autopay-vault-lock/): a stub Lock that only checks that `args` are a valid config; full enforcement is Week 10
  - [tests](../capstone/src/tests/): `ckb-testtool` harness, 4 tests
  - [sdk](../capstone/src/packages/sdk/): TypeScript codec for the config, 16 tests
  - `app/`, `keeper/`, `demo-api/`: empty TypeScript packages for Weeks 10–11
  - [CI](../.github/workflows/capstone-ci.yml) (schema drift, build, tests, clippy, format, mutation testing) and [Dependabot](../.github/dependabot.yml)
- Open:
  - TODO(me): Neon's answer on the Capstone scope (xUDT in the core, what to cut if Weeks 10–11 slip). I planned to have it by 2026-12-13 and it is not recorded yet.
  - The stub is not on testnet, on purpose: the lock is deployed as immutable `data2` code, so only the complete one goes there.

## Key learnings

1. **The chain only verifies; everything else only builds transactions.** The roles in the design:

   | Part | Does | Must be trusted to |
   |------|------|--------------------|
   | Lock Script | enforces amount, period, recipient, one vault per `collect` or `close`, owner exit | nothing, it is the rule |
   | Keeper | sends `collect` and `close` when due, no signature needed | stay online |
   | Demo API | answers HTTP 402, opens after checking the payment on L1 | grant the access paid for |
   | SDK and UI | build the transactions the owner signs | show the offer honestly |

   - I chose a Lock Script, not a Type Script: the input's `since` is the timer, and the `type` slot stays free, so the vault can hold xUDT.
   - The config is in `lock.args`: `provider_lock_hash` (32) ‖ `owner_lock_hash` (32) ‖ `amount` (`u128`) ‖ `period_since` (`u64`). A CKB vault occupies **129 CKB** (8 + 32 + 1 + 88); an xUDT vault 210 or 214 CKB (32- or 36-byte token `args`).

2. **A relative `since` is a minimum gap, not a calendar.**
   - Every collect creates a new vault cell, so the clock restarts when it is committed. A keeper that is three periods late gets one charge, not three.
   - On an isolated `ckb 0.208.0` node with a relative block `since` of 10, the pool answered `Immature` at tip − base = 0…6, accepted at 7, and the transaction was committed at base + 10. The pool checks against the block a transaction could be committed in, so a keeper may send 3 blocks early.

3. **Why not Fiber or an existing Script?**
   - **Fiber** moves repeated payments off-chain with signed updates exchanged between channel peers, so the payer's node takes part in each payment. That suits per-request micropayments. My case is a payer who is offline, so Fiber is not in the MVP.
   - **`time-lock`** (ckb-proxy-locks) takes a required lock hash and a `since`. It controls *when*, not *how much*, *to whom*, or what must stay in the vault.
   - **CadencePay** (same cohort) enforces a subscription with a Type Script. I differ with a Lock Script, xUDT in the core, and payouts that must not carry an unexpected type or data.

4. **xUDT and SSRI decide what the vault can hold and show.**
   - xUDT data is a `u128` amount plus optional extension data. The vault collects only from cells of exactly 16 bytes, so tokens whose extensions need per-cell data are out of scope.
   - xUDT allows burning. With the real binary ([spike](../capstone/src/docs/spikes/xudt-vault/)), 1000 → 900 + 50 passes and 1000 → 900 + 200 fails (−52), so the Lock has to check the remaining balance itself.
   - The xUDT layout has no symbol or decimals. SSRI adds them as methods a Script runs off-chain (`UDT.decimals`). My vault stores base units and does not depend on SSRI.

5. **A pure core makes testing cheap, but a 100% mutation score has holes.**
   - `vault-core` is the same crate on RISC-V and on the host: 86 mutants in 43 s in CI, 84 caught, 2 unviable, none missed.
   - `cargo-mutants` turns `>=` into `<`, never into `>`, and it left `saturating_sub` and the data-length `match` arms alone, so the score does not prove cases such as "balance equals amount". Those rest on hand-written boundary tests.
   - A negative `since` test must put the same bad flags on `period_since` and on the input, or the flag comparison rejects first and hides the check under test.

6. **The binary depends on the machine that builds it.**
   - Panic locations embed the `CARGO_HOME` path. Same source: 22,576 B with `/opt/cargo`, 22,664 B with the `.cargo` in my home directory. CKB-VM charges for every loaded byte (RFC 0014), so the cycles move too.
   - With `data2`, `code_hash` is the hash of the binary, so nobody can verify a deployed lock without knowing that path. The build should fix it (`--remap-path-prefix` or a Docker build).

7. **Boundary cases from the review before the commit:**
   - Node's `Buffer.slice()` returns a view, not a copy. `.slice().buffer` handed `moleculec-es` the whole shared pool, and a 40-byte view of an 88-byte buffer passed the length check. The codec now copies the bytes.
   - Reading a `Script` header without the heap must check that its declared size equals the real length (at least 53 bytes).
   - A vault with junk data but enough balance can be neither collected nor closed by a third party; only the owner recovers it. The two modes must never overlap.

## Evidence

| # | Step | Command / action | Result | Evidence |
|---|------|------------------|--------|----------|
| 1 | Architecture | [System Design §3.1](https://github.com/lvh1012/CKBuilder/blob/d31971b/capstone/src/Capstone%20System%20Design.en.md#31-system-architecture-diagram) on GitHub | Client, provider services and CKB L1, each with its trust boundary | TODO(screenshot: arch-diagram.png) |
| 2 | Transaction flows | [design.md §4](https://github.com/lvh1012/CKBuilder/blob/d31971b/capstone/src/docs/design.md#4-protocol-flows-mermaid-diagrams) | Create (§4.1), update (§4.2 collect), destroy (§4.5 close) | TODO(screenshot: flow-diagrams.png) |
| 3 | CI is green | [Actions run 48349134831](https://github.com/lvh1012/CKBuilder/actions/runs/48349134831) | 2026-12-09, commit `d31971b`: both jobs succeeded | TODO(screenshot: ci-green.png) |
| 4 | CI: tests and mutation testing | Log of the Rust job | Schema check passed; 4 + 139 tests passed; 86 mutants tested: 84 caught, 2 unviable | TODO(screenshot: ci-rust.png) |
| 5 | `since` on a real node | [s1.cjs](../capstone/src/docs/spikes/s1.cjs) on an isolated `ckb 0.208.0` chain | `Immature` at tip − base = 0…6, accepted at 7, committed at base + 10 | TODO(screenshot: since-spike.png) |
| 6 | The build path changes the binary | `make build` with `CARGO_HOME` remapped to `/opt/cargo`, then without | 22,576 B, then another size, with my `.cargo` path inside the binary | TODO(screenshot: build-paths.png) |
