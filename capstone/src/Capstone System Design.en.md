# System Analysis & Design Document — CKB Autopay Vault

> Vietnamese version: [Capstone System Design.vi.md](../../docs/Capstone%20System%20Design.vi.md) (same content, section for section).

> **Project:** CKB Autopay Vault (CKBuilder Capstone, Weeks 9–12)  
> **Document version:** 1.4 (Week 11 — Off-chain SDK/Keeper/Demo-API/Web-UI Complete, Red-Team Audited & Pudge Testnet CKB + xUDT E2E Verified)  
> **Date:** 2026-12-09  
> **Source & cross-reference documents:** [Capstone Roadmap.vi.md](../../docs/Capstone%20Roadmap.vi.md), [Capstone Roadmap.en.md](Capstone%20Roadmap.en.md), [docs/spikes/README.md](docs/spikes/README.md), [CKBuilder Syllabus.md](../../docs/CKBuilder%20Syllabus.md), [CKB Builder Handbook.md](../../docs/CKB%20Builder%20Handbook.md).

**Mandatory verification rule ("No unverified item"):**
- **`[source]`**: A fact verified directly against a primary source (RFC number & section, local file path/line in the repo or in an installed crate/package, the official `docs.nervos.org` documentation, or the source code of a reference project).
- **`[run]`**: A fact executed/reproduced directly on the verification VM (the command and observed result are recorded in section 8.2 and `docs/capstone-spikes/README.md`).
- **Decision**: An architecture/design choice; every decision explicitly references the `[source]`/`[run]` facts it rests on and the test assertions that force the code to comply.

---

## 1. System Overview & Scope

### 1.1 Problem & Motivation on the CKB Cell Model

In an account model (such as the EVM), recurring payments usually rely on an `approve/allowance` mechanism that lets an intermediary contract pull tokens from the user's wallet. On Nervos CKB, state is stored in immutable **Cells** (a generalized UTXO model: `capacity`, `lock`, `type`, `data`), and a transaction is valid only when every **Lock Script** of the inputs and every **Type Script** of the inputs + outputs returns exit code `0` `[source: RFC 0022]`. CKB has no global `approve/allowance` mechanism; as a result, collecting recurring payments the traditional way usually forces users to re-sign every cycle, or to hand their secret key / custody of funds to a centralized service.

**CKB Autopay Vault** solves this directly on L1 with a self-governing (non-custodial) **Lock Script**:
- The **Subscriber / Owner** pre-deposits **CKB** or an **xUDT** token into a vault cell whose immutable configuration lives in `lock.args` (`provider_lock_hash`, `owner_lock_hash`, `amount`, `period_since`).
- **Anyone (a permissionless Keeper)** can build and submit a transaction that collects exactly `amount` to the fixed **Provider** address after every `period_since` blocks, without the Owner's signature and without being able to change the collected amount, the period, or the recipient.
- The **Owner** has full authority to top up (`topUp`), withdraw part of the funds (`partialWithdraw`), or cancel and withdraw all assets (`cancel` / `rescue`) at any time, without the cooperation of the Provider or any Keeper.
- **Permissionless vault close (`close`)**: once a collection is due and the balance no longer covers one collection, anyone can close the vault to return 100% of the reserved capacity (and any leftover tokens) to the Owner.

**Why can't this be replaced by a plain CKB transfer or a Session Key?**
- *Compared with a direct CKB transfer* (the Spark panel's feedback on ServiceSeal: *"less practical than simply using CKB directly"* `[source: Nervos Talk #11215]`): a plain CKB transfer requires the user's wallet to be online and to sign manually every cycle; Autopay Vault allows automatic recurring collection without re-signing, binding the limit (`amount`), the frequency (`period_since`) and the recipient (`provider_lock_hash`) on L1, and it demonstrates real value through an HTTP 402 API gate.
- *Compared with a Session Key with an on-chain budget* (such as Owl Pilot's `wallet-session-lock` `[source: Birdmannn/owl contracts/wallet-session-lock/src/main.rs:25-26, PILOT_WALLET.md]`): a session key lets the session key sign any transaction that matches the policy until the total budget is exhausted or the key is revoked, has no `since` cycle cadence, and requires keeping the session key online in a browser/server; Autopay Vault needs no online delegated key at all to collect payments.

### 1.2 Goals, Out of Scope & Mapping to the Capstone Criteria

**Decision 0 (Core scope — fixed 2026-12-06):** Keep **xUDT in the core** (not a stretch goal), including the **permissionless `close`**, the **HTTP 402 gate (`demo-api`)**, the **Keeper**, the **SDK + `rescue` CLI**, and the **Next.js Web UI** (W10/W11 cut rule: if the schedule slips, cut the Next.js UI first and keep the CLI + `demo-api` + xUDT, because xUDT is the core technical differentiator from CadencePay). Confirm with Neon before the 2026-12-13 milestone (W7 report) `[source: docs/Capstone Roadmap.en.md §2.4, §4]`.

| Item | In scope | Out of scope / Non-Goals |
|---|---|---|
| Supported assets | Plain CKB and plain xUDT (RFC 0052, standard 16B data) under the vault's exact type script `T` | Spore DOB, xUDT extension scripts that need `XudtData` >16B, legacy sUDT, multiple tokens in the same vault cell |
| Time mechanism | Relative `since`, **block metric only**, `value > 0` (RFC 0017) | Absolute `since`, epoch metric (`EpochNumberWithFraction`), timestamp metric (RFC 0028), catch-up schedules that collect multiple overdue periods |
| Upgradability | Immutable deployment via `data2` + `depType: code` (no Type ID on testnet/mainnet) | In-place upgrade via Type ID multisig on testnet/mainnet |
| Wallets & authentication | `Secp256k1Blake160` (20B args) and MetaMask `OmniLock` auth `0x12` flag `0x00` (22B args) | JoyID/Passkey (needs an extra `signType` + a separate args audit), OmniLock ACP/Admin/TimeLock/Supply/`0xFC`, Fiber Network payment channels |
| Application layer | Rust `no_std` Lock Script, `vault-core`, TS SDK + `rescue` CLI, Keeper Node, Demo API 402, Next.js Web UI | Off-chain payment ledger, MEV auctions for third-party keepers, custodial key-management services |

**Mapping to the Capstone criteria (`CKBuilder Syllabus.md` §1, §3 Month 3 & `CKB Builder Handbook.md`):**
- The requirement is a small application running end-to-end on testnet with a README, an architecture diagram, a 3–5 minute demo video and weekly reports `[source: docs/CKBuilder Syllabus.md:219,245]` → The design fully satisfies it with a Rust `no_std` contract deployed via `data2` on the Pudge Testnet, an SDK + Keeper + Demo API 402 + Next.js UI (with a CLI + API fallback if the UI is cut), plus `VERIFY.md` and a mutation test suite + `ckb-debugger`.

### 1.3 Actors

| Actor | Role | Goal | Authority on L1 |
|---|---|---|---|
| **Subscriber (Owner)** | The user subscribing to the service | Pre-deposit assets, gain access to the 402 API, and top up / withdraw part / cancel at any time | Unlocks **Owner Mode** with any input carrying `owner_lock_hash` (requires the Owner wallet's signature) |
| **Provider (Merchant)** | Owner of the service / `demo-api` | Publish the offer (`amount`, `period_since`, token `T`), receive payments on time, and grant access only once the funds are committed | No special authority in the Lock Script; only receives payouts to `provider_lock_hash` and verifies committed transactions on chain |
| **Keeper (Relayer / Closer)** | An automated process (run by the Provider or a third party) | Scan for due vaults; call `collect` when the balance suffices or `close` when the balance runs out | Permissionless; must satisfy all constraints on `since`, the successor, payout/refund netting, and pays the transaction fee itself |
| **Attacker (Adversary)** | Any attacker (including a malicious Keeper, a cheating Subscriber or a bad Provider) | Steal vault funds, collect early/excessively, hide cells behind junk type/data, reuse one payout for multiple vaults, use the API for free (Sybil / replay / top-up resetting the clock), cause OOM/DoS | Can craft any arbitrary transaction sent to a node or any HTTP request sent to `demo-api` |

### 1.4 Prior Art Comparison & Differentiation

All related projects were checked against their source code and actual state on 2026-12-06 and re-checked on 2026-12-08 `[source: docs/Capstone Roadmap.en.md §2.4, §2.6]`:

| Project | Where enforcement lives | Period (`period`) | Fixed recipient on L1 | Permissionless keeper | Autopay Vault's core difference |
|---|---|---|---|---|---|
| **CapKey** `[source: TeeYml/capkey contracts/capkey-lock/src/main.rs]` | L1 Lock: cap/tx + lifetime budget (`spent = in - out[0]`, including fee) | No | No | No (needs a `delegate` input) | Autopay uses a per-period `since`, pins the `provider`, separates the fee from vault funds, and needs no delegate key |
| **FiberPass** `[source: buidlLabs3/fiberpassbackend lockscripts/fiberpass-vault-lock/src/main.rs]` | Off-chain backend; the Lock does not read capacity/lock of the outputs | Off-chain | Off-chain | Operator | Autopay enforces all money & period rules on L1, uses modern CCC (no Lumos), and has a standalone `rescue` CLI |
| **ServiceSeal** `[source: DegenerateAlchemist/service-seal src/session.ts]` | TypeScript only (no L1 contract) | No | No | No | Autopay has a real L1 Lock Script + a 402 demo proving its advantage over manual CKB transfers |
| **Clasp** `[source: Enoch208/Clasp packages/wallet-core/src/engine.ts]` | Off-chain SQLite policy engine + Fiber | Off-chain | Off-chain | n/a | Autopay enforces on L1 without a custodial server; borrows the `VERIFY.md` structure & `What's real vs simplified` |
| **Trickle** `[source: LusoCryptoLabs/trickle packages/stream/src/session.ts]` | Payer-side session (on-chain there is only M-of-N custody) | Off-chain | Off-chain | No | Autopay puts the period & recipient constraints in the L1 Lock Script |
| **Fiber Offers** `[source: nervosnetwork/fiber discussions/1833, spec-v1.md §11, §15]` | Off-chain signed offer; the payer pays each time manually | Off-chain | Merchant | No | Autopay lets a keeper pull automatically without the payer being online |
| **CadencePay** `[source + run: Linnnetteseven/ckbuilders cadencepay/src/main.rs commit 8cd6705]` | **L1 Type Script** + proxy lock (`HeaderDep` vs `next_claim_block`, absolute schedule, min 100 blocks) | Yes (absolute, with catch-up collection) | Yes (netting) | Yes (including `close` with no grace period) | Autopay uses a **Lock Script** (leaving the Type slot free to hold **xUDT** directly), **blocks type scripts & junk data on the payout** (a probe on CadencePay v3 shows a payout carrying an `output-only` type is accepted and cannot be spent `[run: cadencepay-probe/]`), has a **1-period grace for `close`**, and a **402 gate based on the periods actually paid** |
| **CKAutomata** `[source: Hallab7/ckb-automata recurring-policy-v2/src/main.rs, Talk #11420]` | `job-lock-v3` + `recurring-policy-v2` (now focused on DAO Harvest) | Yes (`since`) | Yes | After a takeover delay | Autopay is a lean single Lock Script with no separate job cell, and supports xUDT directly |
| **Owl Pilot** `[source: Birdmannn/owl wallet-session-lock/src/main.rs, PILOT_WALLET.md]` | L1 `wallet-session-lock` (session key, cumulative budget, ≤16 policies) | No | Per policy | No (needs a session key) | Autopay needs no online session key and enforces the period via `since`; borrows the origin binding + atomic nonce consume pattern for HTTP 402 |
| **Autopay Vault** | **L1 Lock Script** (`data2`, immutable) | Relative block `since` | `provider_lock_hash` | **Yes (collect & close)** | Lean, supports CKB + xUDT in one Lock Script, with defense in depth against token burning, type/data griefing, 402 Sybil attacks and RBF |

---

## 2. System Requirements

### 2.1 Functional Requirements

| ID | Requirement description | Responsible component |
|---|---|---|
| **FR-01** | Let the Owner create a Vault holding **plain CKB** or **xUDT token `T`** with the fixed `VaultConfig` (88 bytes), pay the first period to the Provider immediately in the same vault-creation transaction, and refund 100% of the leftover xUDT tokens to `owner_lock`. | SDK, Web UI |
| **FR-02** | Let any Keeper perform `collect` after at least `period_since` blocks since the commit block of the current vault cell, collecting exactly `amount` (`> 0`, netting) to `provider_lock_hash` and creating the successor at `Output[0]`. | Lock Script, `vault-core`, Keeper, SDK |
| **FR-03** | In xUDT mode, `collect` must preserve exactly `successor_tokens == input_tokens - amount`, keep the vault's CKB capacity unchanged, force the data to be exactly 16 bytes on the vault/successor/`T` payout, and guarantee the Provider receives a net `>= amount` of exactly token `T` (counting every `T` input `>= 16B`). | Lock Script, `vault-core`, Keeper |
| **FR-04** | Let the Owner unlock **Owner Mode** (via an input carrying `owner_lock_hash`) to `topUp`, `partialWithdraw`, or `cancel` one or more vaults in the same transaction. Every xUDT operation (`createVault`/`topUp`/`cancel`) must return 100% of leftover tokens to `owner_lock` (no burning). | Lock Script, SDK, Web UI |
| **FR-05** | Provide a standalone `rescue` CLI that needs only an RPC endpoint and the Owner's private key to withdraw all assets from the vault even when the Keeper, Demo API and Web UI are down. | SDK / `rescue` CLI |
| **FR-06** | Let anyone perform a permissionless `close` when (a) there is no Owner input, (b) at least `period_since` blocks have passed (1-period grace), and (c) the available balance is less than `amount`; refund `>= input_cap` (and `>= input_tokens` in xUDT mode on a 16B output) to `owner_lock_hash` without creating a vault output. For an xUDT vault with `0` tokens left, allow refunding plain CKB with empty data. | Lock Script, `vault-core`, Keeper, SDK |
| **FR-07** | The Keeper automatically scans on-chain vaults via raw JSON-RPC `get_cells` (reading `block_number` directly and bypassing `ClientCacheMemory`), filters exactly on token `T` and the offer parameters, runs `collect`/`close` sequentially, automatically merges xUDT payouts into the Provider's clean 16B `T` cell (or falls back to creating a new `T` cell with the fee key when the Provider has 0 `T` cells), and looks up the `owner_lock` preimage on chain for `close`. | Keeper |
| **FR-08** | The SDK accepts only an `owner_lock` in the safe allowlist (`Secp256k1Blake160` 20B and `OmniLock` `0x12` flag `0x00` 22B), forbids ACP for `provider_lock`, proactively selects plain-CKB inputs at `owner_lock` and returns change via `completeFeeChangeToLock`, checks the dynamic minimum `amount` (`providerLock.occupiedSize` for CKB; `> 0` for xUDT) and `period >= 100` blocks for the offer. | SDK |
| **FR-09** | `demo-api` serves `GET /premium` per the HTTP 402 protocol: returns `402` with the offer & nonce (`Cache-Control: no-store`); returns `200` + an HMAC session token only when the signature matches the canonical message bound to `DEMO_API_ORIGIN`, the nonce is unused, and there is a valid committed payment (checked with `getTransactionNoCache`) from the right caller within the window `(effectiveTip - (N + G), effectiveTip]`. | Demo API |
| **FR-10** | Support HTTP 402 authentication for two signature methods matching the allowlist: `CkbSecp256k1` (CLI/devnet) and `EvmPersonal` (MetaMask `OmniLock 0x12`). | Demo API, SDK, Web UI |
| **FR-11** | The Web UI connects to MetaMask via `@ckb-ccc/connector-react`, clearly shows the offer terms, the number of payable periods and the period countdown (from `get_cells.block_number`), warns about the 0-cell deadlock at `owner_lock`, warns about top-ups outside the `G` window, and provides a Provider view. | Web UI |
| **FR-12** | Support reliable synchronization after transactions (`createVault`, `collect`): wait for commit using `getTransactionNoCache` with early detection of the `rejected` status, and check `get_indexer_tip >= tx.blockNumber` before calling the API again. | SDK, Keeper, Web UI |

### 2.2 Non-Functional Requirements

| ID | Category | Quantitative target / Requirement | How to verify |
|---|---|---|---|
| **NFR-01** | On-chain security | **100% mutation kill** on `vault-core` (`cargo mutants`: 0 missed) and 100% of the manual mutation table M1–M8 at the syscall layer; every rejection path returns a distinct error code. | `cargo mutants` (`90` tested: `86` caught, `4` unviable, `0` missed `[run: E-W10]`), M1–M8 `8/8` killed, `136` `ckb-testtool` tests |
| **NFR-02** | Immutability & trustlessness | The binary deployed on testnet/mainnet is pinned by `data2` (data hash), without Type ID (`enable_type_id = false`, `output[0].type === null` — also a mandatory security invariant of Decision 3 per red-team finding `[M-1]`); the per-network xUDT `code_hash` is not hardcoded in the binary. | `offckb deploy` without `--type-id` + RPC check `output[0].type === null` `[run: E-W10]` |
| **NFR-03** | CKB-VM DoS resistance & performance | **True 0-byte heap allocation** across the entire Lock Script (`syscalls::load_script(&mut [0u8; 141], 0)` + `decode_vault_script_141`, `load_cell_type_hash`, `[u8; 48]` stack buffer for `code_hash`, 1B/16B stack data reads; `alloc`/`buddy_alloc` completely dead-stripped in release → **14,312 bytes** stripped ELF, O(1) cycles even with 500 KB `lock.args` + 256 KB `cell_data`). Cycles for an xUDT collect < 200,000 cycles (real release binary: **41,063** CKB collect / **61,508–71,961** xUDT collect in `ckb-testtool`; **38,956** lock cycles live on Pudge Testnet `[run: E-W10]`, >1,000× below `MAX_CYCLES = 70,000,000`). | `ckb-testtool` + `ckb-debugger -f` + `offckb debug` |
| **NFR-04** | Off-chain DoS resistance (402 API) | O(1) indexer query time against old-history spam (`order: "desc"` + early stop + `MAX_TXS_PER_CHECK`, no `blockRange` on RocksDB); filter `outputs` before resolving inputs; caps `MAX_INPUTS_PER_TX` & `MAX_RPC_RESOLVES_PER_CHECK`; request body limit `<= 4 KB`; the nonce store has a capacity limit and returns `429` when full (never evicting unexpired nonces). | `demo-api` unit & load tests |
| **NFR-05** | Reliability & recovery | The Keeper sends at most 1 in-flight tx per poll cycle, self-recovers after RBF / eviction with `client.cache.clear()`, and tolerates vaults created outside the SDK that lack an `owner_lock` preimage (log & skip, without crashing the loop). | Devnet integration tests + chaos RBF tests |
| **NFR-06** | Reorg safety & indexer lag | `demo-api` uses `getTransactionNoCache` to check the `committed` status on every request (the session token does not bypass the `N + G` window check), computes the window from `effectiveTip = min(nodeTip, indexerTip)`, and the LRU cache stores only the **immutable tx body** (`txHash → { outputs, outputsData }`). | `demo-api` code review & unit tests |
| **NFR-07** | Reproducibility | Pinned tool versions (`VERSIONS.md`, `rust-toolchain.toml` Rust 1.95.0 matching CI), and a `VERIFY.md` that lets a third party re-check every testnet tx hash & the test suite without reading the whole source code. | GitHub Actions CI + clean-checkout testing |
| **NFR-08** | Secret management | The Keeper's private keys (`FEE_PRIVKEY`, `PROVIDER_PRIVKEY`) and `DEMO_API_HMAC_SECRET` (`>= 32B`, fail-fast when missing) are loaded only from environment variables (`.env` is in `.gitignore`), and are never committed or exposed in logs. | CI secret check + `.gitignore` |

### 2.3 Platform Constraints & Verified Facts

Every design decision in this document rests on the following platform facts, verified from primary sources or by actual execution:

1. **`since` structure & validation `[source: RFC 0017, RFC 0028, ckb-verification 1.2.1 SinceVerifier::verify, ckb-std-1.1.0/src/since.rs:8-87,120-137]` `[run: s1.cjs, s1c.cjs]`**:
   - The high 8 bits are the flags (`0xff00_0000_0000_0000`), the low 56 bits are the value (`0x00ff_ffff_ffff_ffff`). Bit 63 = `1` (relative); bits 62–61 = metric (`00` block, `01` epoch, `10` timestamp, `11` invalid); bits 60–56 are 5 reserved bits (`0x1f00_0000_0000_0000`) that must be `0`.
   - `Since::partial_cmp` in `ckb-std` 1.1.0 (`since.rs:120-137`) **does not call `flags_is_valid()`** and masks the reserved bits with `VALUE_MASK`, so it returns `Some(Equal)` for a `since` with bit 56 set `[source + run]`. The Lock Script must call `flags_is_valid()` itself.
   - The timestamp value is multiplied by `1000` (seconds → ms) by the node (`ckb-verification`) and by `ckb-std` (`since.rs:84`) `[source]`.
   - **Mempool proposal window `[source: ckb-script 1.2.1 verify_env.rs, ckb-chain-spec TX_PROPOSAL_WINDOW = ProposalWindow(2, 10)]` `[run: s1.cjs]`**: The node checks a tx entering the mempool against the expected commit block `tip + 1 + proposal_window.closest() = tip + 3`. With a relative block `since = N`, the tx is rejected with `Immature(Inputs[0])` when `tip - base <= N - 4`, is accepted by the mempool from `tip = base + N - 3`, and commits at the earliest in block `base + N`.
   - **CCC rewrites `since` `[run: s1c.cjs]`**: CCC's `Since.from(x).toNum()` drops the reserved bits and throws on metric `11`, so attack tests with wrongly-flagged `since` must be built with a raw `u64` in `ckb-testtool` or via raw JSON-RPC.
   - **Limitations of `ckb-testtool` 1.1.1 `[source: ckb-testtool-1.1.1/src/context.rs:433-455]`**: `verify_tx` runs only `OutputsDataVerifier` and the scripts with a fixed tip `HeaderBuilder::default().number(0)`; it **does not run `SinceVerifier` and `CapacityVerifier`**. Therefore an integration test on a real devnet node (W11) is mandatory, and `checked_add`/`u128` must be used when summing capacity.

2. **Script execution model, Meepo `hash_type` & Capacity `[source: RFC 0022, RFC 0051, docs.nervos.org capacity]`**:
   - A Lock Script **runs only for inputs** (never when creating an output); a Type Script runs for both inputs and outputs; inputs with the same script are grouped into one **Script Group** that runs once and sees the whole transaction `[source: RFC 0022]`.
   - `hash_type` per RFC 0051 (CKB Edition Meepo 2024, activated on testnet at epoch 9,690 on 2024-10-25, on mainnet at epoch 12,293 on 2025-07-01): `data` (`0x00`) → VM 0, `type` (`0x01`) → VM 2, `data1` (`0x02`) → VM 1, `data2` (`0x04`) → VM 2 `[source: RFC 0051]` `[run: CCC Script.toBytes()]`.
   - Occupied capacity: `occupied_bytes = 8 (capacity) + (32 + 1 + lock.args.len()) + (type ? 32 + 1 + type.args.len() : 0) + data.len()`, at the ratio `1 CKB = 1 byte` (`1 CKB = 10^8 shannons`) `[source: RFC 0022]`.

3. **xUDT (RFC 0052) & sUDT (RFC 0025) `[source + run: xudt-vault/]`**:
   - The first 16 bytes of `cell_data` are the `amount` as a little-endian `u128`; the (optional) bytes after byte 16 are `XudtData` for extension scripts `[source: RFC 0052]`.
   - The sUDT/xUDT conservation rule allows **burning tokens** (`sum(inputs) >= sum(outputs)`) and rejects only inflation (error code `-52` in the devnet xUDT binary `[run: xudt-vault/]`).
   - The `code_hash` & `hash_type` of xUDT differ between networks `[source: @ckb-ccc/core 1.24.0 clientPublicMainnet.advanced.ts:140-156, clientPublicTestnet.advanced.ts:140-162; week-5/src/simple-lock/deployment/system-scripts.json:79-97]`:
     - **Devnet (offckb 0.4.13)**: `0x1a1e4fef34f5982906f745b048fe7b1089647e82346074e0f32c2ece26cf6b1e`, `hash_type: "type"`.
     - **Testnet (Pudge)**: `0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb`, `hash_type: "type"`.
     - **Mainnet (Mirana)**: `0x50bd8d6680b8b9cf98b73f3c08faf8b2a21914311954118ad6609be6e78a1b95`, `hash_type: "data1"` (an immutable zero-lock per RFC 0052).

4. **OmniLock (RFC 0042) & CCC 1.24.0 `[source: RFC 0042, @ckb-ccc/core 1.24.0]` `[run: r5-offchain-checks.cjs, week-4/report.md]`**:
   - OmniLock stores the authentication method and the extension modes inside `args` under the **same `code_hash`** (`0xf329effd...7752cb` on testnet, `0x9b819793...2b6f26` on mainnet): `<21B auth: 1B flag + 20B content> <1B omnilock_flags> [optional mode args]`.
   - The `omnilock_flags` bits: `0x01` = Administrator mode (an AdminList cell can unlock without the wallet owner, bypassing ACP/TimeLock/Supply), `0x02` = Anyone-Can-Pay (ACP, RFC 0026 — anyone can put the cell into an input if they return >= the old amount), `0x04` = Time-lock, `0x08` = Supply mode `[source: RFC 0042]`.
   - Auth flag `0x12` = Ethereum Personal Sign (`"CKB transaction: 0x" + hex(sighash_all)`); auth flag `0x01` = legacy Ethereum; auth flag `0xFC` = delegation through the `owner_lock` blake160 (unlocks without OmniLock's own direct signature) `[source: RFC 0042]`.
   - `SignerEvm.getAddressObjs()` (`signer/evm/signerEvm.ts:51-90`) returns 3 locks: OmniLock `0x12`, OmniLock `0x01`, and `PWLock`; `SignerCkbPublicKey.getAddressObjs()` (`signer/ckb/signerCkbPublicKey.ts:59-92`) returns `Secp256k1Blake160` and up to 10 `AnyoneCanPay` locks `[source]`.
   - The CCC 1.24.0 `Client` enables `ClientCacheMemory` by default (`client.ts:69`), `sendTransaction` marks inputs unusable & uncommitted outputs usable (`client.ts:1035`), `findCells` returns cells in the cache first (`client.ts:558-561`), `getTransaction` always calls the RPC first and then **falls back to `ClientCacheMemory` if the node returns `undefined`** (e.g. after a reorg/eviction, `client.ts:1060-1071`, so `demo-api` & `waitForCommitAndIndexer` must use `getTransactionNoCache`), `waitTransaction` defaults to a `60_000` ms timeout and does not stop early when `status === "rejected"` (`client.ts:1139-1181`), and there is no `getIndexerTip` function (`undefined`) `[source + run: r5-offchain-checks.cjs]`.
   - The RocksDB indexer built into CKB (`ckb/util/indexer/src/service.rs:473-545`) filters `filter.block_range` with a `continue` loop that walks the entire key history instead of seeking; `IndexerRange` is half-open `[start, end)` (`ckb-jsonrpc-types` 1.2.1 `indexer.rs:93-128`), and `filter.script` on a cell matches by **prefix** `[source + run: r1-token-filter.cjs]`.

5. **Target toolchain versions `[source + run]`**:
   - Pinned Week 9 workspace environment (`capstone/src/VERSIONS.md`, `capstone/src/rust-toolchain.toml`): `rustc 1.95.0` (`59807616e 2026-04-14`, with `rustfmt`, `clippy`, `riscv64imac-unknown-none-elf`), `ckb 0.208.0`, `offckb 0.5.0` (`defaultCKBVersion = '0.208.0'`; because `offckb 0.5.0` adds the Fiber contracts to devnet genesis, `capstone/src/docs/spikes/system-scripts.json` is freshly generated via `offckb system-scripts -o capstone/src/docs/spikes/system-scripts.json`, keeping `xudt` at `0x1a1e4fef34f5982906f745b048fe7b1089647e82346074e0f32c2ece26cf6b1e` while updating `secp256k1` depGroup/genesis tx hashes so `s1.cjs` passes `[run]`), `node v22.23.5`, `pnpm 12.21.0`, `@ckb-ccc/core 1.24.0`, `@ckb-ccc/shell 1.4.0`, `@ckb-ccc/connector-react 2.3.1`, `ckb-std 1.1.0`, `ckb-testtool 1.1.1`, `moleculec 0.9.2`, `moleculec-es 0.4.6`, `ckb-debugger 1.1.2`, `cargo-mutants 27.1.0`.
   - CI follows `ckb-script-templates`: Rust `1.95.0` on Ubuntu + `clang 18+` (the verification VM uses `Ubuntu clang 18.1.3` `[run]`; the dev machine that ran the original spikes used clang 14 with the workaround `CLANG=clang PATH=/usr/lib/llvm-14/bin:$PATH` `[run: capstone-spikes/README.md]`).

---

## 3. System Architecture

### 3.1 System Architecture Diagram

```mermaid
flowchart TB
    subgraph ClientZone["Trust Zone: Subscriber / Browser & CLI"]
        UI["Web UI (Next.js + CCC Connector)"]
        Wallet["Self-custodial wallet (MetaMask OmniLock 0x12 / Secp256k1)"]
        RescueCLI["CLI rescue (Standalone)"]
        SDK["TypeScript SDK (@autopay/sdk)"]
        UI --> SDK
        UI --> Wallet
        RescueCLI --> SDK
    end

    subgraph ProviderZone["Service Zone: Provider"]
        DemoAPI["Demo API HTTP 402 (Nonce + HMAC + Verifier)"]
        Keeper["Keeper Bot (Sequential Collect/Close)"]
        ProviderKeys["Keeper Env (FEE_PRIVKEY, PROVIDER_PRIVKEY)"]
        Keeper --> ProviderKeys
        Keeper --> SDK
    end

    subgraph ChainZone["Consensus Zone: Nervos CKB L1 (Trustless)"]
        RPC["CKB Node JSON-RPC & Built-in Indexer"]
        LockBin["Autopay Vault Lock Script (RISC-V VM2, data2)"]
        VaultCore["Pure Core (vault-core no_std)"]
        XudtBin["xUDT Type Script (RFC 0052)"]
        VaultCell["Vault Cell (CKB / xUDT)"]
        LockBin --> VaultCore
        VaultCell -. "lock" .-> LockBin
        VaultCell -. "type (xUDT mode)" .-> XudtBin
        RPC --> VaultCell
    end

    UI -- "1. GET /premium (402 / 200)" --> DemoAPI
    SDK -- "2. Send tx & read state" --> RPC
    Keeper -- "3. raw get_cells / sendTransaction" --> RPC
    DemoAPI -- "4. findTransactions (desc) / getTransactionNoCache / get_indexer_tip" --> RPC
```

### 3.2 Trust Boundaries

1. **L1 Consensus Boundary (Trustless — no one needs to be trusted)**:
   - All principal-protection rules (`amount`, `period_since`, `provider_lock_hash`, `owner_lock_hash`, xUDT conservation, anti type/data griefing, anti double-counting across groups/across deployments) are enforced by the **Autopay Vault Lock Script** (and the **xUDT Type Script** when a token is used) on CKB-VM v2.
   - *The limits of L1*: the Lock Script does not run when an output is created `[source: RFC 0022]`, cannot verify the nature of the `owner_lock` code (it sees only the 32B hash), and cannot verify whether the vault's `type` is really an xUDT without a malicious extension. These protections live at the SDK and Provider boundary.
2. **Subscriber Wallet Boundary (Self-Custodial)**:
   - The Subscriber's private key never leaves the wallet (MetaMask or a local CLI). Every operation — creating a vault, topping up, withdrawing, cancelling, rescuing and signing the 402 challenge — is signed directly by the Subscriber.
   - Users trust the UI/SDK only to display the offer terms correctly and to check the `owner_lock` allowlist; if they prefer not to trust the UI, they can always use the standalone `rescue` CLI directly against any CKB RPC node.
3. **Keeper Boundary (No trust needed for correctness; plays a Liveness role)**:
   - A Keeper cannot steal funds, collect early, collect too much, or send a payout carrying a junk type/data (L1 blocks these).
   - In the demo deployment, the Provider's Keeper holds `FEE_PRIVKEY` (containing only CKB to pay fees & create fallback cells) and `PROVIDER_PRIVKEY` (used only to sign the merge of xUDT `T` cells to save 142–148 CKB of capacity on each collection). These two keys are fully separate (`fee_lock != provider_lock`) so that netting does not fail in CKB mode (Decision 7).
4. **Demo API Boundary (the Provider's access-granting verifier)**:
   - Trusts no field the client sends (`message`, the `Origin`/`Host` header, an arbitrary `signType`, a self-declared `vault_outpoint`). It builds the canonical message itself from the static `DEMO_API_ORIGIN`, checks the signature, and queries L1 itself to verify that the payment transaction is `committed`.
5. **CKB Node / Indexer Boundary**:
   - The Provider (Demo API & Keeper) should point to its own CKB Full Node or a trusted RPC; mind the lag between the node tip (`get_tip_block_number`) and the indexer tip (`get_indexer_tip`), as well as the possibility of shallow reorgs on PoW.

### 3.3 Component Breakdown & Monorepo Structure

| Component | Path | Technology | Main responsibility |
|---|---|---|---|
| **Molecule Schema** | `capstone/src/schema/vault.mol` | Molecule 0.9.2 + `moleculec-es` 0.4.6 | The single source of truth for `VaultConfig` (88B), generating Rust `no_std` (`contracts/vault-core/src/generated.rs`) and JS/TS bindings (`packages/sdk/src/generated/vault.{js,d.ts}`) |
| **Pure Core** | `capstone/src/contracts/vault-core/` | Rust `#![no_std]` (`ckb-std` 1.1.0 `default-features = false`, `molecule` 0.9.2 `default-features = false`) | Pure 0-heap validation functions over data structs (`decode_vault_config`, `decode_vault_script_141`, `extract_script_code_hash`, `is_vault_code`, `resolve_mode`, `check_since_and_amount`, `check_collect_*`, `check_close_*`, cell-classification helpers); **147** host unit tests & `cargo-mutants` **100% kill** (`90` tested, `86` caught, `4` unviable, `0` missed) |
| **Lock Binary** | `capstone/src/contracts/autopay-vault-lock/` | Rust `#![no_std]` RISC-V (`riscv64imac-unknown-none-elf`) + `build.rs` | True **0-byte heap** syscall layer (`syscalls::load_script(&mut [0u8; 141], 0)`, explicit `for i in 0..` loops, `[u8; 48]` stack code-hash read, 1B/16B stack data reads, `build.rs` for `AUTOPAY_PREV_DEPLOY_HASHES`); stripped release ELF is **14,312 bytes** (0 debug/alloc symbols), deployed immutably via `data2` on Pudge Testnet |
| **Contract Tests** | `capstone/src/tests/` | Rust + `ckb-testtool` 1.1.1 + committed `tests/fixtures/{xudt,output-only}` | `Data2`/`Data1` harness (`harness.rs`, `OnceLock` v2 cross-deploy builder) + **136** `ckb-testtool` tests (happy paths, CKB/xUDT/close attacks, misconfigured args, `Error::Overflow`, 500 KB args + 256 KB data DoS, error precedence) + `dump_tx` for `ckb-debugger -f` |
| **Deployment Artifacts** | `capstone/src/deployment/` | `offckb 0.5.0` (`enable_type_id = false`) | Immutable Pudge Testnet `data2` deployment (`scripts.json`, `testnet/autopay-vault-lock/deployment.toml`, `migrations/2026-12-09-174142.json`; `codeHash = 0xdb1bfe43…1c4511e`, deploy tx `0xab0f1d37…c240813b`, `output[0].type === null`) |
| **TypeScript SDK & CLI** | `capstone/src/packages/sdk/` | TypeScript + `@ckb-ccc/core` 1.24.0 | Complete BP-1..BP-6 (`createVault`, `topUp`, `partialWithdraw`, `cancel`, `collect`, `close`), `issueXudtToken`, 88B codec, strict fail-closed `owner_lock` & `provider_lock` allowlists (`S2`), raw JSON-RPC `get_indexer_tip`/`get_cells`/`get_transaction` (`S1`), bounded `resolveOwnerLockPreimage` (`S3`), standalone `autopay-rescue` CLI (`S7`); **58/58** unit & regression tests passing |
| **Keeper Service** | `capstone/src/keeper/` | Node.js + `@ckb-ccc/core` 1.24.0 + `@autopay/sdk` | Serialized `KeeperEngine` with synchronous `cycleRunning` mutex (`K3`), raw `get_cells` exact offer/token filtering, `scriptLenRange` + paginated `findCleanProviderTokenCell` (`K1`), 2-signer xUDT merge + fallback, rolling 1-hour & per-cycle `FEE_PRIVKEY` caps + 10-min negative cache (`K2`), idle/RBF/timeout `cache.clear()` (`K4`); **9/9** unit & regression tests passing |
| **Demo API 402** | `capstone/src/demo-api/` | Node.js HTTP + `@ckb-ccc/core` 1.24.0 + Node `crypto` | Fail-fast `GET /premium` HTTP 402 gate (`Cache-Control: no-store`, strict CORS preflight, `400`/`405`/`413`/`408`/`431` guards `D1`–`D5`), bounded O(1)-sweep `NonceStore` (`429`), `CkbSecp256k1` & `EvmPersonal` auth, length-checked `timingSafeEqual` HMAC sessions, Decision 9 `PaymentVerifier` (`P1`); **11/11** unit & regression tests passing |
| **Web UI** | `capstone/src/app/` | Next.js 16.4.6 + React 19.3.0 + `@ckb-ccc/connector-react` 2.3.1 | Offline-safe Subscriber & Provider dashboard: MetaMask `OmniLock 0x12` / `Secp256k1` allowlist, validated offer confirmation (`U1`/`U4`), strict `reportedOrigin === apiUrl.origin` anti-relay check (`U2`), crash-safe cell parsing (`U3`), 6-stage sync stepper, `Top Up` gap warning, `Withdraw`/`Cancel`, and Provider view |
| **Devnet E2E & Demo** | `capstone/src/tests-devnet/`, `capstone/src/scripts/demo.ts` | Jest + `ts-jest` + `tsx` + CKB `0.208.0` | **7/7** real ephemeral CKB `0.208.0` devnet E2E tests (`pnpm test:devnet`, incl. live RBF `S1`, xUDT 2-signer merge & `T40`/fake skip, `autopay-rescue` subprocess, MetaMask `OmniLock 0x12` 402 flow) + end-to-end `pnpm demo` script |
| **Docs, Spikes & CI** | `capstone/src/docs/`, `capstone/src/VERSIONS.md`, `capstone/src/rust-toolchain.toml`, `.github/` | Markdown + Mermaid, GitHub Actions, Dependabot | Architecture & threat model (`docs/design.md`), verified spikes (`docs/spikes/` with `offckb 0.5.0` `system-scripts.json`), pinned Rust `1.95.0` CI (`capstone-ci.yml`), weekly Dependabot |

---

## 4. On-chain Design & Data Model

### 4.1 Molecule Schema & the `VaultConfig` Structure (88 bytes)

**Decision 1 (Schema & Prefix Indexing):** All vault parameters are packed into `lock.args` as a fixed-size Molecule `struct` of **88 bytes**, with `provider_lock_hash` first `[source: docs/Capstone Roadmap.en.md §3 Decision 1]` `[run: docs/capstone-spikes/s6-molecule-nostd/, s23.cjs]`.

```mol
// schema/vault.mol
array Byte32 [byte; 32];
array Uint64 [byte; 8];
array Uint128 [byte; 16];

struct VaultConfig {
    provider_lock_hash: Byte32,
    owner_lock_hash: Byte32,
    amount: Uint128,
    period_since: Uint64,
}
```

| Offset (bytes) | Length | Field | Type & Encoding | Meaning & Verification Basis |
|---|---|---|---|---|
| `0..32` | 32 B | `provider_lock_hash` | `Byte32` (blake2b-256 `Script.hash()`) | Placed at byte 0 so the Keeper can find every vault of a Provider with the indexer's `scriptSearchMode: "prefix"` and `args = provider_lock_hash` `[run: s23.cjs]`. |
| `32..64` | 32 B | `owner_lock_hash` | `Byte32` (blake2b-256 `Script.hash()`) | Placed right after the provider so that `(provider, owner)` pairs can be searched by a 64-byte prefix when needed; identifies the owner who unlocks Owner Mode and receives the refund on `close`. |
| `64..80` | 16 B | `amount` | `Uint128` little-endian | Matches the xUDT `u128` range exactly (RFC 0052), allowing collection of 18-decimal tokens larger than `u64::MAX` (e.g. `20 × 10^18`) `[run: s6-molecule-nostd/, xudt-vault/lock/]`. In CKB mode it is expressed in shannons (`1 CKB = 10^8 shannons`). |
| `80..88` | 8 B | `period_since` | `Uint64` little-endian (RFC 0017 encoding) | Minimum period between two collections: bit 63 = `1` (relative), bits 62–61 = `00` (block metric), bits 60–56 = `00000`, bits 55–0 = block count `N > 0` (e.g. `100` blocks = `0x8000_0000_0000_0064`). |

- **Build & layout verification `[run: scratch/s6-molecule-nostd]`**: `moleculec 0.9.2` generates `VaultConfigReader::TOTAL_SIZE = 88`, compiles cleanly for the `riscv64imac-unknown-none-elf` target (edition 2024, `molecule` with `default-features = false`), `from_slice` rejects every length other than 88 bytes, and `20 × 10^18` is read back exactly at `[64..80]`.
- **Required test assertions**: The Rust & TS tests confirm the byte offsets `0/32/64/80`, the `20 × 10^18` round-trip, and rejection of 87-byte / 89-byte lengths (`Error::BadArgs`).

### 4.2 Capacity Economics & Occupied Capacity Table

Per RFC 0022 `[source]` and verified directly with `ccc.CellOutput.from(...).occupiedSize` of `@ckb-ccc/core` 1.24.0 `[run]`:
$$\text{occupied\_bytes} = 8 + (32 + 1 + |\text{lock.args}|) + \mathbf{1}_{\text{type}} \cdot (32 + 1 + |\text{type.args}|) + |\text{data}|$$

| Cell Type | `lock.args` | `type.args` | `data` | Occupied Capacity (CKB) | Notes |
|---|---:|---:|---:|---:|---|
| **Vault — CKB Mode** | 88 B (`VaultConfig`) | None | 0 B | **129 CKB** | Fixed reserve that stays in the successor until `cancel`/`close` |
| **Vault — xUDT (32B args)** | 88 B (`VaultConfig`) | 32 B (issuer hash) | 16 B (`u128`) | **210 CKB** | CKB reserve is unchanged across every `collect` |
| **Vault — xUDT (36B args)** | 88 B (`VaultConfig`) | 36 B (issuer + 4B flags) | 16 B (`u128`) | **214 CKB** | Standard `issueToken` format (`week-4/src/xudt/lib.ts:31`) |
| **Payout / Refund — Secp256k1 (CKB)** | 20 B (`blake160`) | None | 0 B | **61 CKB** | Minimum CKB-mode `amount` threshold for a Provider using Secp256k1 |
| **Payout / Refund — OmniLock `0x12` (CKB)** | 22 B (`0x12‖20B‖0x00`) | None | 0 B | **63 CKB** | Minimum CKB-mode `amount` threshold for a Provider using MetaMask OmniLock `0x12` |
| **Payout / Refund — Secp256k1 (xUDT 32B/36B)** | 20 B | 32 B / 36 B | 16 B | **142 / 146 CKB** | Capacity required if a new payout cell `T` is created (merging into an existing cell costs 0 new CKB) |
| **Payout / Refund — OmniLock `0x12` (xUDT 32B/36B)** | 22 B | 32 B / 36 B | 16 B | **144 / 148 CKB** | Corresponding figure for a MetaMask OmniLock `0x12` wallet |

**Formula for the maximum number of collection periods (shown in the UI & checked in the SDK):**
- CKB mode (depositing `C` shannons into the vault cell):
  $$\text{charges\_remaining} = \left\lfloor \frac{C - 129 \times 10^8}{\text{amount}} \right\rfloor \quad (\text{when } C \ge 129 \times 10^8)$$
- xUDT mode (depositing `T_init` token units into a vault cell with capacity `210` or `214 CKB`):
  $$\text{charges\_remaining} = \left\lfloor \frac{T_{\text{init}}}{\text{amount}} \right\rfloor$$

### 4.3 Vault State Machine

```mermaid
stateDiagram-v2
    [*] --> Active: "Create Vault (Owner signs + pays period 1)"

    Active --> Active: "Collect (Non-owner, since >= period, sufficient balance)"
    Active --> Active: "Top-up / Partial Withdraw (Owner mode, reset since clock)"

    Active --> Closed: "Cancel / Rescue (Owner mode, withdraw 100% CKB & xUDT)"
    Active --> Closed: "Close (Non-owner, since >= period, balance < amount, refund 100% to Owner)"

    Closed --> [*]
```

*State machine invariant notes:*
- The `Active` state is represented by exactly one live cell carrying `vault_lock` (recreated on every state transition because Cells are immutable under the UTXO model).
- An `Active → Active` transition via Owner Mode is not counted as a valid payment at `demo-api` unless it pays a net `>= amount` to the Provider (Decision 9).
- The `Collect` and `Close` states are **completely mutually exclusive** (see Section 4.5.2).

### 4.4 Specification of the 6 Transaction Blueprints

Each blueprint below specifies exactly which transaction components must be built off-chain and validated on-chain. Notation: `V` = vault lock (`code_hash = VAULT_DATA_HASH`, `hash_type = data2`, `args = VaultConfig`), `O` = `owner_lock`, `P` = `provider_lock`, `F` = the Keeper's `fee_lock` (`F != P`), `T` = the offer's xUDT type script.

#### BP-1: `Create Vault` (CKB & xUDT Modes — Decisions 5, 9)

| Field | CKB Mode | xUDT Mode |
|---|---|---|
| **Inputs** | `>= 1` **plain CKB** cell of `O` (`since = 0`, ensures the `O` preimage is on chain for `close`); add further plain CKB cells of the Owner if needed to cover capacity + fee | `>= 1` **plain CKB** cell of `O` (`O` preimage); `>= 1` xUDT `T` cell of the Owner holding `>= T_vault + amount` |
| **Outputs** | `[0]` Vault: `lock = V`, `type = None`, `cap = reserve(129) + k * amount`, `data = 0x`<br>`[1]` Period 1: `lock = P`, `type = None`, `cap = amount`, `data = 0x`<br>`[2]` Change (if any): `lock = O`, `type = None`, `data = 0x` | `[0]` Vault: `lock = V`, `type = T`, `cap = 210/214 CKB`, `data = u128_le(k * amount)`<br>`[1]` Period 1: `lock = P`, `type = T`, `cap = 142/146/148 CKB`, `data = u128_le(amount)`<br>`[2]` Token change (if tokens remain): `lock = O`, `type = T`, `data = u128_le(rem)`<br>`[3]` CKB change (if any): `lock = O`, `type = None`, `data = 0x` |
| **CellDeps** | Dep of lock `O` | Dep of lock `O` + Dep of `KnownScript.XUdt` |
| **Since** | `0` on every input | `0` on every input |
| **Witnesses** | Signature of `O` (85B OmniLock / 65B Secp256k1) | Signature of `O` |
| **L1 enforcement** | Lock `V` **does not run** (it is an output); only lock `O` runs | Lock `O` + Type `T` run (`sum_in(T) >= sum_out(T)`) |

#### BP-2: `Collect` — CKB Mode (Decisions 2, 3, 4, 7)

| Field | Required Format |
|---|---|
| **Inputs** | `[0]` Live Vault cell `V` (`type = None`, `data = 0x`, `cap = C_in >= 129 CKB + amount`) with **`since = period_since`** (or `>= period_since`, same relative-block flag)<br>`[1..]` Plain CKB cells of the Keeper `F` (`F != P`, `since = 0`) to pay the fee (and top up capacity if needed) |
| **Outputs** | **`[0]` Successor (must be at index 0)**: `lock = V` (identical `code_hash`, `hash_type`, `args`), `type = None`, `data = 0x`, `cap = C_in - amount`<br>`[1]` Payout: `lock = P`, `type = None`, `data = 0x`, `cap = amount` (`>= 61 / 63 CKB`)<br>`[2]` Fee change (if any): `lock = F`, `type = None`, `data = 0x`, `cap = C_fee_in - tx_fee` |
| **CellDeps** | `Vault Lock` (`depType: "code"`) + Dep of lock `F` |
| **Witnesses** | `[0]` `0x` (Vault Lock does not read witnesses); `[1]` Signature of `F` |
| **Special constraints** | `F` **must differ from `P`** (if the fee is taken from a cell of `P`, netting gives `P_out - P_in = amount - fee < amount` → `Error::Underpaid` `[source: Roadmap §2.3 #12]`). There is no other vault input or output anywhere in the transaction. |

#### BP-3: `Collect` — xUDT Mode (2 variants: Merged 2-signer vs Fallback — Decisions 7, 10)

| Field | Variant A: Merge into the Provider's existing `T` cell (Default) | Variant B: Fallback (Provider has 0 clean live `T` cells, or a third-party Keeper) |
|---|---|---|
| **Inputs** | `[0]` Vault cell `V` (`type = T`, `cap = C_v`, `data = u128(bal)` exactly 16B), **`since >= period_since`**<br>`[1]` Clean 16B `T` cell of `P` (`type = T`, `len(data) == 16`, `cap = C_p`, `data = u128(p_bal)`), `since = 0`<br>`[2..]` Plain CKB cells of `F` to pay the fee, `since = 0` | `[0]` Vault cell `V` (`type = T`, `cap = C_v`, `data = u128(bal)` exactly 16B), **`since >= period_since`**<br>`[1..]` Plain CKB cells of `F` (enough for `142/146/148 CKB + tx_fee`), `since = 0` |
| **Outputs** | **`[0]` Successor**: `lock = V`, `type = T`, `cap = C_v`, `data = u128(bal - amount)` (exactly 16B)<br>`[1]` Merged payout: `lock = P`, `type = T`, `cap = C_p`, `data = u128(p_bal + amount)` (exactly 16B)<br>`[2]` Fee change: `lock = F`, `type = None`, `data = 0x` | **`[0]` Successor**: `lock = V`, `type = T`, `cap = C_v`, `data = u128(bal - amount)` (exactly 16B)<br>`[1]` New payout: `lock = P`, `type = T`, `cap = 142/146/148 CKB`, `data = u128(amount)` (exactly 16B)<br>`[2]` Fee change: `lock = F`, `type = None`, `data = 0x` |
| **CellDeps** | `Vault Lock` (`code`) + `XUdt` + Dep of `P` + Dep of `F` | `Vault Lock` (`code`) + `XUdt` + Dep of `F` |
| **Witnesses** | `[0]` `0x`; `[1]` Signature of `P` (`providerSigner`); `[2]` Signature of `F` (`feeSigner`) | `[0]` `0x`; `[1]` Signature of `F` (`feeSigner`) |

#### BP-4: `Top-up` / `Partial Withdraw` (Owner Mode — Decisions 5, 9)

| Field | Required Format |
|---|---|
| **Inputs** | `[0]` Vault cell `V` (`since = 0`)<br>`[1]` **At least 1 plain CKB cell of `O`** (triggers Owner Mode)<br>`[2..]` (xUDT-mode `topUp`): `T` cell of the Owner; add a plain CKB cell to pay the fee if needed |
| **Outputs** | `[0]` New Vault cell `V`:<br>- CKB mode: `cap = C_new >= 129 CKB`, `data = 0x` (`partialWithdraw` warns if `C_new < 129 CKB + amount`, because the vault then becomes eligible for `close` after 1 period).<br>- xUDT mode: keep `cap = C_v` unchanged (`210/214 CKB`), `data = u128(bal_new)` (exactly 16B).<br>`[1..]` For xUDT `topUp`: token change back to `O` (must be created when `inputs_udt > outputs_udt`). For xUDT `partialWithdraw`: a withdrawal output `{ lock: O, type: T, cap: 142/146/148 CKB, data: u128(withdraw_tokens) }` (16B, with the CKB capacity taken from the Owner's wallet). Finally, CKB change back to `O` (`completeFeeChangeToLock`). |
| **CellDeps** | `Vault Lock` (`code`) + Dep of `O` (+ `XUdt` in xUDT mode) |
| **Clock note** | Creating a new vault cell **resets the `since` clock** to the commit block `Bt`. If `Bt - Bp > G`, 402 access is interrupted for `Bt - Bp - G` blocks (see Sections 5.3 & 5.4). |

#### BP-5: `Cancel` & `Rescue` (Owner Mode — Decisions 3, 5, 6)

| Field | Required Format |
|---|---|
| **Inputs** | `[0..m-1]` One or **several** vault cells belonging to the same Owner `O` (`owner_lock_hash === O.hash()`, `since = 0`) — Owner Mode allows cancelling multiple vaults in a single tx `[source: Decision 3]`<br>`[m]` **At least 1 plain CKB cell of `O`** (triggers Owner Mode; at least 1 live cell `>= 61/63 CKB` at `O` is mandatory) |
| **Outputs** | **No output carries vault code**.<br>- CKB mode: the full `sum(vault_caps) + auth_cap - tx_fee` is returned to `O` (`type = None`, `data = 0x`).<br>- xUDT mode (including cancelling multiple vaults across several different tokens): the SDK aggregates token totals by `type.hash()` and **explicitly creates one 16B output `{ lock: O, type: T_i, data: u128(sum_i) }` for each token `T_i` with `sum_i > 0`** (preserving 100% of tokens and preventing `completeFeeChangeToLock` from burning tokens `[source: Roadmap §2.3 #32]`) + surplus CKB back to `O`; vaults with `0` tokens return only plain CKB with empty data to `O`. |
| **CellDeps** | `Vault Lock` (`code`) + Dep of `O` (+ `XUdt` if any xUDT vault is involved) |
| **`rescue` CLI** | Building BP-5 exactly requires only `RPC_URL`, `OWNER_PRIVKEY`, `VAULT_DEPLOYMENT_CONFIG` — it never calls the Keeper or the Demo API. |

#### BP-6: `Close` — Permissionless Vault Close (Decisions 2, 3, 11)

| Field | CKB Mode (`C_in - occupied < amount`) | xUDT Mode (`bal_in < amount`) |
|---|---|---|
| **Inputs** | `[0]` Vault cell `V`, **`since >= period_since`**<br>`[1..]` Plain CKB cells of the Closer `F` (`F != O`), `since = 0` | `[0]` Vault cell `V` (`type = T`, `cap = C_in`, `len(data) >= 16`, `bal_in < amount`), **`since >= period_since`**<br>`[1..]` Plain CKB cells of the Closer `F` (`F != O`), `since = 0` |
| **Outputs** | **No output carries vault code**.<br>`[0]` Refund: `lock = O` (preimage resolved from the earliest tx), `type = None`, `data = 0x`, `cap >= C_in`<br>`[1]` Closer's change: `lock = F`, `type = None`, `data = 0x`, `cap = C_fee_in - tx_fee` | **No output carries vault code**.<br>- If `bal_in == 0`: `[0]` Refund: `lock = O`, **`type = None`, `data = 0x`**, `cap >= C_in` (no junk 0-token xUDT cell is created `[run: xudt-vault/]`).<br>- If `bal_in > 0`: `[0]` Refund: `lock = O`, `type = T`, `cap >= C_in`, `data = u128(bal_in)` (**exactly 16B**, or split into a `142/146/148 CKB` cell carrying `T` with exactly 16B plus a surplus-CKB cell with `type = None, data = 0x`).<br>- `[last]` Change of the Closer `F`. |
| **CellDeps** | `Vault Lock` (`code`) + Dep of `F` | `Vault Lock` (`code`) + `XUdt` + Dep of `F` |
| **Enforcement** | `O` **must not appear in any input** (`owner_inputs == 0`). If `O` is present in an input → the transaction enters Owner Mode. | Same; the Closer bears the entire transaction fee. |

### 4.5 Formal On-chain Validation Specification

#### 4.5.1 Execution Dispatch Flow (4-Step Deterministic Dispatch)

When CKB-VM v2 triggers a Script Group of the Autopay Vault Lock, the `verify()` function performs the following 4 deterministic steps, strictly in order, with **true 0-byte heap allocation** across the entire release binary:

1. **Decode `VaultConfig` (88 bytes) with 0-byte heap**:
   - Read the vault's own script directly into a stack buffer `[0u8; 141]` via **`syscalls::load_script(&mut buf, 0)`** (a canonical Molecule `Script` with 88B `args` is always exactly `141` bytes: `16B header + 32B code_hash + 1B hash_type + 4B args_len + 88B args`):
     - `Ok(141)` → pass `&buf` to `vault_core::decode_vault_script_141(&buf)`, which validates the 48B Molecule header (`extract_script_code_hash(&buf[0..48], 141)?`) and `u32::from_le_bytes(buf[49..53]) == 88` (`BadScriptLayout`), then decodes `&buf[53..141]` via `decode_vault_config` (which pre-checks `args.len() != 88` before calling `VaultConfigReader::new_unchecked(args)`, avoiding `molecule::VerificationError(String)` and allowing the linker to dead-strip `alloc`/`buddy_alloc` completely).
     - `Ok(n)` with `n < 53` → `Err(Error::BadScriptLayout)`; any other `Ok(n != 141)` or `Err(SysError::LengthNotEnough(_))` → `Err(Error::BadArgs)` (eliminating OOM even on 500 KB garbage `lock.args`).
   - Extract `self_code_hash: [u8; 32]`, `provider_lock_hash: [u8; 32]`, `owner_lock_hash: [u8; 32]`, `amount: u128`, `period_since: u64`.
2. **Check Owner Mode (highest priority — Decision 5)**:
   - Iterate over all of `Source::Input` using an explicit `for i in 0..` loop over `load_cell_lock_hash(i, Source::Input)` (breaking on `SysError::IndexOutOfBound`, avoiding `QueryIter`).
   - If `>= 1` input has `lock_hash == owner_lock_hash` → return **`Ok(())`** immediately.
   - *Consequence*: Owner Mode places no limit on the number of vault inputs (allowing batch-cancel), does not check `since`, and does not require a successor. A transaction mixing 1 vault of Owner A (with an A input) and 1 vault of Owner B (without a B input) is still **rejected** when vault B's group runs step 3.
3. **Non-owner mode (`owner_inputs == 0`) — Preventing multi-vault transactions across Groups & across Deploys (Decision 3)**:
   - The set of guarded vault codes is `VAULT_CODES = { self_code_hash } ∪ PREVIOUS_DEPLOY_DATA_HASHES`. `PREVIOUS_DEPLOY_DATA_HASHES` is generated at compile time by **`contracts/autopay-vault-lock/build.rs`** from the `AUTOPAY_PREV_DEPLOY_HASHES` environment variable (default empty → `&[]`; comma-separated 64-char ASCII hex entries with optional `0x`/`0X`; fail-closed on non-UTF8 `VarError::NotUnicode` `[L-2]` and non-hex characters via `is_ascii_hexdigit()` `[L-1]`). It applies to **every `hash_type`**.
   - Count the inputs across all of `Source::Input` using an explicit `for i in 0..` loop (never `QueryIter`, because `QueryIter::next` panics on `LengthNotEnough` `[source: ckb-std-1.1.0/src/high_level.rs:568-570]`) whose `lock.code_hash ∈ VAULT_CODES` via `syscalls::load_cell_by_field(&mut [0u8; 48], 0, i, source, CellField::Lock)`, accepting only `Err(SysError::LengthNotEnough(n)) if n >= 53` (`Ok(_)` on a 48B buffer is always `< 53` → `BadScriptLayout`) and checking `header[0..4] == total_len` plus `off0/off1/off2 == 16/48/49` via `vault_core::extract_script_code_hash`. If `vault_input_count != 1` → `Err(Error::MultipleVaultInputs)`.
   - *Consequence*: This both guarantees `GroupInput` has exactly 1 cell (index `0`) and blocks two vaults with different args (different groups), different `hash_type` (`Data1`/`Data2`), or different deploys (`v1`/`v2`) from sharing one payout or one refund `[source: Roadmap §2.3 #14, #16, §3 Decision 3]`. **Security link to Decision 8 (`[M-1]`):** if a code cell is deployed with a Type Script (`--type-id`), the same code cell produces two distinct `code_hash` values (`type_hash` vs `data_hash`), allowing a `Type` + `Data2` close-refund bypass; therefore immutable deployment without Type ID (`output[0].type === null`) is a mandatory security requirement of Decision 3 (see §4.6).
4. **Count Vault Outputs over `VAULT_CODES` & branch into `Collect` vs `Close`**:
   - Count the outputs across all of `Source::Output` whose `lock.code_hash ∈ VAULT_CODES` (same `[u8; 48]` stack-reading loop, checking `PREVIOUS_DEPLOY_DATA_HASHES` as well).
   - Read `input_since = load_input_since(0, Source::GroupInput)?` (must be `Source::GroupInput`, **never** `Source::Input` `[source: Roadmap §2.3 #24]`), `vault_type_hash = load_cell_type_hash(0, Source::GroupInput)?` (32B on the stack), and `input_cap = load_cell_capacity(0, Source::GroupInput)?`.
   - Call `vault_core::check_since_and_amount(config.period_since, input_since, config.amount)?` early before scanning transaction inputs/outputs so malformed `period_since`, `amount == 0`, or early `since` fail deterministically with `ZeroAmount`/`BadSince`/`TooEarly`.
   - Deterministic branching:
     - `vault_output_count == 1` → **Collect Mode** (must be at `Output[0]` with `load_cell_lock_hash(0, Source::Output) == load_script_hash()`, which pins `code_hash + hash_type + args` simultaneously; pre-validate vault input & successor before provider-input netting loops so `BadInputData`/`SuccessorTail` take precedence over a `< 16B` provider cell `DataShort`):
       - `vault_type_hash == None` → `verify_collect_ckb(...)`
       - `vault_type_hash == Some(t_hash)` → `verify_collect_udt(..., t_hash)`
     - `vault_output_count == 0` → **Close Mode** (pre-validate vault depletion before output refund loops so `BalanceSufficient` takes precedence over `Overflow`):
       - `vault_type_hash == None` → `verify_close_ckb(...)`
       - `vault_type_hash == Some(t_hash)` → `verify_close_udt(..., t_hash)`
     - `vault_output_count >= 2` → `Err(Error::MultipleVaultOutputs)`.

#### 4.5.2 Pure Logic Layer Specification (`vault-core` — `#![no_std]`)

`vault-core` (`capstone/src/contracts/vault-core/src/lib.rs`) has no dependency on CKB-VM syscalls and is built with `ckb-std` (`default-features = false`) and `molecule` (`default-features = false`) so that `cargo test` and `cargo mutants` run directly on an x86_64 host `[run: E-W10, 147/147 tests, 90 mutants tested: 86 caught, 4 unviable, 0 missed]`.
*Week 10 implemented API surface*: exports `VAULT_CONFIG_SIZE` (`88`), `Error` (`#[repr(i8)]`), `VaultConfig`, `VaultMode` (`Owner | Collect | Close`), `UdtDataRead` (`Exact16(u128) | Short | TooLong`), `CollectCkbInput`, `CollectUdtInput`, `CloseCkbInput`, `CloseUdtInput`, and pure 0-heap functions `decode_vault_config` (pre-checks `args.len() != 88` before `VaultConfigReader::new_unchecked` so `alloc` is never pulled into the RISC-V binary), `decode_vault_script_141` (validates the 141B canonical `Script` stack buffer and returns `(self_code_hash, VaultConfig)`), `extract_script_code_hash`, `is_vault_code`, `checked_add_u128`, `parse_u128_le`, `resolve_mode`, `check_since_and_amount`, `check_collect_ckb`, `check_collect_udt`, `check_close_ckb`, `check_close_udt`, `is_clean_plain_ckb_cell`, `is_clean_udt_cell`, and `counts_for_udt_close_ckb_refund`.
*Tightening notes relative to the `vault-core-mutants/` spike prototype*: The official design adds (a) rejection of `amount == 0` (`Error::ZeroAmount`) in both `collect` and `close`, to stop strangers from rotating the vault outpoint every period (consistent with `period_since == 0`; only the Owner can `cancel`/`rescue`), and (b) a check of `input_cap.saturating_sub(occupied) >= amount` directly inside `check_collect_ckb`, so that `collect` and `close` are mathematically mutually exclusive even in `ckb-testtool`, where `CapacityVerifier` does not run.

1. **Shared function `check_since_and_amount(period_since: u64, input_since: u64, amount: u128)` (Decision 2)**:
   - If `amount == 0` → `Err(Error::ZeroAmount)`.
   - `p = Since::new(period_since)`, `s = Since::new(input_since)`.
   - All of the following must hold:
     1. `p.flags_is_valid()` (bits 60–56 == 0 and metric != `11`)
     2. `p.is_relative()` (bit 63 == 1)
     3. `matches!(p.extract_lock_value(), Some(LockValue::BlockNumber(pv)) if pv > 0)` (pins the block metric and forbids `period = 0`)
     4. `s.flags() == p.flags()` (forces `input_since` to carry exactly the valid 8 flag bits `0x80`)
     5. If (1)–(4) are violated → `Err(Error::BadSince)`.
     6. If `input_since < period_since` → `Err(Error::TooEarly)`.

2. **`check_collect_ckb(ctx: &CollectCkbInput)` (Decision 4)**:
   - Call `check_since_and_amount(ctx.period_since, ctx.input_since, ctx.amount)?`.
   - Check `ctx.input_data_empty == true`, otherwise → `Err(Error::BadInputData)` (keeps `collect` and `close` mutually exclusive even if a CKB vault was created with non-empty data `[run: vault-core-mutants]`).
   - Check the structure of `Output[0]` (successor): `succ_lock_matches` (`load_cell_lock_hash(0, Output) == load_script_hash()`), `succ_type_none` (`load_cell_type_hash(0, Output) == None`), `succ_data_empty` (`load_data_len(0, Output) == 0`); failure → `Err(Error::BadSuccessor)`.
   - Check capacity conservation & mutual exclusion with `close`: `u128::from(ctx.input_cap.saturating_sub(ctx.occupied)) >= ctx.amount` **and** `u128::from(ctx.input_cap).checked_sub(ctx.amount) == Some(u128::from(ctx.successor_cap))`; failure → `Err(Error::BadSuccessor)`.
   - Check the net payment to the Provider: `paid = ctx.provider_out_ckb.checked_sub(ctx.provider_in_ckb)`, where `provider_out_ckb` sums only outputs with `lock_hash == provider_lock_hash && type == None && data_len == 0` (blocking malicious type scripts and CCC cell-hiding data `[source: Roadmap §2.3 #4, #30]`), and `provider_in_ckb` sums every input with `lock_hash == provider_lock_hash`. If `paid.is_none_or(|p| p < ctx.amount)` → `Err(Error::Underpaid)`.

3. **`check_collect_udt(ctx: &CollectUdtInput)` (Decision 10 — Plain xUDT 16B Zero-Heap)**:
   - Call `check_since_and_amount(ctx.period_since, ctx.input_since, ctx.amount)?`.
   - Require the vault input data to be **exactly 16 bytes** (`Ok(16)` is valid; `Ok(<16)` → `Err(Error::DataShort)`; `Err(LengthNotEnough(_))` → `Err(Error::BadInputData)` — symmetric with `input_data_empty` in CKB mode, and eliminating heap allocation on `in_data` entirely).
   - Check `Output[0]` (successor):
     - `succ_lock_matches` → on failure return `Err(Error::BadSuccessor)`
     - `succ_type_matches_t` (`load_cell_type_hash(0, Output) == Some(t_hash)`) → on failure return `Err(Error::SuccessorType)`
     - `ctx.successor_cap == ctx.input_cap` (keeps the 210 / 214 CKB reserve unchanged) → on failure return `Err(Error::SuccessorCapacity)`
     - Read `successor_tokens`: `Ok(16)` is valid; `Ok(<16)` → `Err(Error::DataShort)`; `Err(LengthNotEnough(_))` → `Err(Error::SuccessorTail)`.
     - `ctx.input_tokens.checked_sub(ctx.amount) == Some(ctx.successor_tokens)` (blocks token burning at the successor and overflow) → on failure return `Err(Error::SuccessorAmount)`.
   - Check the net payment to the Provider in token `T` (deliberately asymmetric, so that junk outputs are blocked while inputs are never under-counted):
     - `provider_out_tokens` = the `u128` sum (`checked_add`) of outputs with `lock_hash == provider_lock_hash && type_hash == Some(t_hash)` **and `data.len() == 16`** (only `Ok(16)` is added; both `Ok(<16)` and `Err(LengthNotEnough(_))` **skip / add `0`**, so that a clean total that falls short returns `Underpaid`, consistent with CKB mode).
     - `provider_in_tokens` = the `u128` sum (`checked_add`) of **every** input with `lock_hash == provider_lock_hash && type_hash == Some(t_hash)` and **`data.len() >= 16`** (`load_amount_16_prefix` accepts `Ok(16) | Err(LengthNotEnough(_))` and returns `Err(Error::DataShort)` immediately on `Ok(<16)` — ensuring the Provider's inputs are never under-counted if the Provider has a `T` cell larger than 16B!).
     - If `provider_out_tokens.checked_sub(provider_in_tokens).is_none_or(|net| net < ctx.amount)` → `Err(Error::Underpaid)`.

4. **`check_close_ckb(ctx: &CloseCkbInput)` (Decision 11)**:
   - Call `check_since_and_amount(ctx.period_since, ctx.input_since, ctx.amount)?`.
   - Check the depletion condition: if `u128::from(ctx.input_cap.saturating_sub(ctx.occupied)) >= ctx.amount` → `Err(Error::BalanceSufficient)`.
   - Check the refund to the Owner: `owner_refund_ckb` = the total capacity (`u128` with `checked_add`) of outputs with `lock_hash == owner_lock_hash && type == None && data_len == 0` (since this is not Owner Mode, `owner_inputs == 0`). If `owner_refund_ckb < u128::from(ctx.input_cap)` → `Err(Error::RefundMissing)`.

5. **`check_close_udt(ctx: &CloseUdtInput)` (Decision 11)**:
   - Call `check_since_and_amount(ctx.period_since, ctx.input_since, ctx.amount)?`.
   - Read `input_tokens` from the vault input with `load_amount_16_prefix(0, Source::GroupInput)` (`Ok(<16)` → `Err(Error::DataShort)`, only the Owner can rescue; `Ok(16) | Err(LengthNotEnough(_))` still allows a clean close into a 16B `T` cell or plain CKB if the balance is `< amount`).
   - Check the token-depletion condition: if `ctx.input_tokens >= ctx.amount` → `Err(Error::BalanceSufficient)`.
   - Check the refund to the Owner:
     - `owner_refund_ckb`: the total capacity (`u128` with `checked_add`) of outputs with `lock_hash == owner_lock_hash` satisfying **`(type == None && data_len == 0) || (type == Some(t_hash) && data_len == 16)`** (a `T` output with `data.len() != 16` is **skipped / adds `0`**; this blocks any foreign type script `H != T`, blocks plain CKB carrying junk data, and blocks a closer from stuffing >16B of junk data into the Owner's xUDT refund cell; a vault with 0 tokens may still refund clean plain CKB directly `[run: xudt-vault/]`).
     - `owner_refund_tokens`: the `u128` sum (`checked_add`) of outputs with `lock_hash == owner_lock_hash && type == Some(t_hash)` and **`data_len == 16`** (both `Ok(<16)` and `Err(LengthNotEnough(_))` are **skipped / add `0`**).
     - If `owner_refund_ckb < u128::from(ctx.input_cap) || owner_refund_tokens < ctx.input_tokens` → `Err(Error::RefundMissing)`.

#### 4.5.3 Strict Zero-Heap Syscall Patterns & the 16-Byte xUDT Read Matrix (`ckb-std` 1.1.0)

`ckb-std` 1.1.0 explicitly warns that `high_level::load_cell_data` can panic with OOM if the cell data is too large `[source: ckb-std-1.1.0/src/high_level.rs:485-489]`, and `high_level::load_script()` allocates both a `Vec<u8>` sized to the script and a `Vec<usize>` inside `ScriptReader::verify`. By replacing `high_level::load_script()` with a stack-only 141B read and pre-checking `args.len() == 88` before `VaultConfigReader::new_unchecked`, the entire Autopay Vault Lock release binary achieves **true 0-byte heap allocation**: the linker dead-strips all `alloc` and `buddy_alloc` symbols (`0` occurrences in `llvm-nm` over `21,921` symbols), shrinking the stripped release binary to **14,312 bytes** and holding cycles **O(1)** even when a transaction contains **500 KB `lock.args` and 256 KB `cell_data`** `[run: E-W10]` (`default_alloc!` is kept only for `MODE=debug` builds).

| Operation | Zero-Heap Syscall Pattern | Basis & Evidence |
|---|---|---|
| Read the vault's own script & `VaultConfig` | `syscalls::load_script(&mut [0u8; 141], 0)` + `vault_core::decode_vault_script_141` + `decode_vault_config` length pre-check before `new_unchecked` | 0 bytes heap; rejects oversized `args` (e.g. 500 KB) immediately via `LengthNotEnough` → `BadArgs` without allocating; dead-strips `alloc`/`buddy_alloc` (`22,576 B` Week 9 stub → **`14,312 B`** Week 10 full binary `[run: E-W10]`). |
| Read the vault's `since` | `load_input_since(0, Source::GroupInput)` | `Source::GroupInput` is mandatory to prevent an attacker from placing an old cell at `Inputs[0]` and the new vault at `Inputs[1]` `[source: ckb-std high_level.rs:443]` `[run: E-W10, M1 killed]`. |
| Read a cell's `type_hash` | `load_cell_type_hash(i, source)` | Uses a `[u8; 32]` stack buffer, no `Vec<u8>` allocation `[source: ckb-std high_level.rs:302-312]`. |
| Read the `code_hash` of every cell's `lock` (Decision 3) | Explicit `for i in 0..` loop (never `QueryIter`) calling `syscalls::load_cell_by_field(&mut [0u8; 48], 0, i, source, CellField::Lock)`. Accept only `Err(SysError::LengthNotEnough(n)) if n >= 53` (`Ok(_)` on a 48B stack buffer is always `< 53` → `BadScriptLayout`); check `u32::try_from(n).ok() == Some(u32::from_le_bytes(buf[0..4]))` and `off0 == 16 && off1 == 48 && off2 == 49` via `vault_core::extract_script_code_hash`, then take `&buf[16..48]`. | The standard Molecule `table Script` has a 16B header (`total_size`, `off0=16`, `off1=48`, `off2=49`) with `code_hash` at `[16..48]` and min size 53B, avoiding OOM and keeping O(1) cycles (**41,063** CKB collect identical with 500 KB foreign `lock.args` `[run: E-W10]`) `[source: ckb-gen-types 1.1.2 blockchain.rs:6643-6648]`. |
| Check for empty data | `syscalls::load_cell_data(&mut [0u8; 1], 0, i, source)` returns `Ok(0)` | 0 heap allocations; immediately detects >=1 junk byte (or 256 KB junk data) on a CKB vault/successor/payout/refund. |
| Read xUDT amount (`syscalls::load_cell_data(&mut buf16, 0, i, source)`) | One syscall on a stack `[u8; 16]`, handled explicitly per the **4-Position Matrix** just below | 0 heap; fully blocks >16B tail data on outputs while never under-counting a >16B `T` input (verified up to 256 KB `cell_data`); full release binary reaches **61,508–71,961 cycles** in `ckb-testtool` `[run: E-W10]`. |
| Summing Capacity & Tokens | Use `u128::checked_add` for every CKB capacity sum and xUDT token sum | Avoids silent overflow (`wrapping_add`), returning `Error::Overflow (22)` cleanly; especially important since `ckb-testtool` skips `CapacityVerifier` `[source: week-6/src/ckb-udt/contracts/simple-udt/src/main.rs:119]`. |

**xUDT 16-byte read behavior matrix at the 4 positions (`syscalls::load_cell_data(&mut [0u8; 16], ...)`):**

| Read position | `Ok(16)` | `Ok(n < 16)` | `Err(SysError::LengthNotEnough(_))` |
|---|---|---|---|
| **1. Vault input (`collect`)** | Valid (`u128`) | Immediately returns `Err(Error::DataShort)` | Immediately returns `Err(Error::BadInputData)` |
| **2. Successor `Output[0]` (`collect`)** | Valid (`u128`) | Immediately returns `Err(Error::DataShort)` | Immediately returns `Err(Error::SuccessorTail)` |
| **3. Output summing loops (`provider_out_tokens`, `owner_refund_tokens`, xUDT `owner_refund_ckb`)** | Added to the clean total | **Skip (adds `0`)** → if the clean total falls short, returns `Underpaid` / `RefundMissing` | **Skip (adds `0`)** → if the clean total falls short, returns `Underpaid` / `RefundMissing` |
| **4. Provider input netting (`collect`) & Vault input (`close`)** | Valid (`u128`) | Immediately returns `Err(Error::DataShort)` (inputs are never under-counted) | Valid (`u128` from the first 16B — a >16B `T` input is not missed) |

#### 4.5.4 On-chain Error Code Registry (Complete Error Code Registry)

Every rejection branch returns a unique `i8` code (values `1..=30`, standard `#[repr(i8)]`) so that each attack test asserts the exact cause of rejection:

| Code (`i8`) | Enum Name (`Error`) | Raised At | Trigger Condition |
|---:|---|---|---|
| `0` | *(Success)* | — | Valid transaction (Owner Mode, Collect, or Close) |
| `1` | `BadArgs` | Syscall / Schema | `lock.args` is not exactly 88 bytes (i.e. `syscalls::load_script(&mut [0u8; 141], 0)` returns `Ok(n)` with `53 <= n != 141` or `Err(LengthNotEnough(_))`), or `decode_vault_config` rejects the slice length |
| `2` | `MultipleVaultInputs` | Syscall (Decision 3) | Non-owner mode has `!= 1` inputs carrying `code_hash ∈ VAULT_CODES` (including a different group, a different `hash_type`, or an old deploy) |
| `3` | `MultipleVaultOutputs` | Syscall (Decisions 3, 4, 11) | Non-owner mode has `> 1` outputs carrying `code_hash ∈ VAULT_CODES` |
| `4` | `BadScriptLayout` | Syscall / `vault-core` (Decision 3) | A cell's lock (or the vault's own 141B script in `decode_vault_script_141`) has a non-standard Molecule `Script` header (`total_len < 53`, `header[0..4] != total_len`, `off0 != 16`, `off1 != 48`, `off2 != 49`, or `args_len != 88` on a 141B vault script) |
| `9` | `ZeroAmount` | `vault-core` (Decisions 2, 7) | `VaultConfig.amount == 0` configuration in both `collect` and `close` (only the Owner can `cancel`/`rescue`) |
| `10` | `BadSince` | `vault-core` (Decision 2) | `period_since` has wrong flags / is not relative / is not the block metric / `value == 0`, or `input_since.flags() != period_since.flags()` |
| `11` | `TooEarly` | `vault-core` (Decision 2) | `input_since < period_since` (collection period not yet elapsed, or `close` grace period not yet over) |
| `12` | `Underpaid` | `vault-core` (Decisions 4, 10) | Provider's net receipt `< amount` (CKB: insufficient funds, payout carries a type/data, or the fee is deducted from a Provider cell; xUDT: insufficient `T` tokens, a `T` payout with `data.len() != 16` is skipped, or the Provider's `T` cell is reused) |
| `13` | `BadSuccessor` | `vault-core` / Syscall (Decisions 4, 10) | `Output[0]` does not match the vault's `script_hash`, or in CKB mode: it has a type script, has non-empty data, `successor_cap != input_cap - amount`, `amount > u64::MAX`, or `input_cap.saturating_sub(occupied) < amount` |
| `14` | `BalanceSufficient` | `vault-core` (Decision 11) | `close` is called while the available balance is still `>= amount` (CKB: `input_cap - occupied >= amount`; xUDT: `input_tokens >= amount`) |
| `15` | `RefundMissing` | `vault-core` (Decision 11) | `close` is called but the Owner does not receive `>= input_cap` (or `>= input_tokens` in xUDT) on clean outputs (`type == None && data == empty`, or in xUDT additionally `type == T && data.len() == 16`; every `T` output with `data.len() != 16` is skipped) |
| `16` | `BadInputData` | `vault-core` / Syscall (Decisions 4, 10) | `collect` is called on a CKB vault carrying non-empty data or an xUDT vault carrying `> 16B` of data (if `free_balance >= amount`, `close` also returns `BalanceSufficient` so recovery is Owner-only via `cancel`/`rescue`; if `free_balance < amount`, permissionless `close` is allowed) |
| `17` | `SuccessorType` | Syscall / `vault-core` (Decision 10) | xUDT-mode `collect`: `Output[0]` has no type script or `type_hash != vault_type_hash` |
| `18` | `SuccessorCapacity` | `vault-core` (Decision 10) | xUDT-mode `collect`: `successor_cap != input_cap` (would change the vault's CKB reserve) |
| `19` | `SuccessorAmount` | `vault-core` (Decision 10) | xUDT-mode `collect`: `successor_tokens != input_tokens - amount` (token burn or wrong balance) or `input_tokens < amount` |
| `20` | `SuccessorTail` | Syscall / `vault-core` (Decision 10) | xUDT-mode `collect`: `Output[0]` carries `> 16B` of data (caught within a single `[u8; 16]` stack syscall) |
| `21` | `DataShort` | Syscall (Decisions 10, 11) | An xUDT cell that must be read (`vault input` in `collect`/`close`, `successor Output[0]`, or the Provider's `T` input in netting) has `data.len() < 16` |
| `22` | `Overflow` | Syscall / `vault-core` | `u128::checked_add` overflow when summing CKB capacity or xUDT token amounts |
| `30` | `SyscallError` | Syscall | Unexpected `ckb_std::error::SysError` (`IndexOutOfBound`, `Encoding`, etc.) |

*Deterministic error precedence note (Week 10):* Running `check_since_and_amount` early and pre-validating the vault input and `Output[0]` successor before scanning provider/owner cells guarantees that `ZeroAmount`/`BadSince`/`TooEarly` fire before cell-loop errors, `SuccessorTail (20)` fires before a `< 16B` provider cell's `DataShort (21)`, and `BalanceSufficient (14)` fires before `Overflow (22)` `[run: E-W10]`.

### 4.6 Immutability, Deployment & Upgrade / Migration Policy (Decision 8)

- **Devnet (local development)**: `offckb deploy --network devnet --type-id` may be used for fast iteration without changing the Type ID address; *technical note*: when using `--type-id`, `hash_type = "type"` references the Type ID hash rather than the binary's data hash `[source: docs/Capstone Roadmap.en.md §2.3 #33]`. **Never mix `hash_type = "type"` and `hash_type = "data2"` vaults pointing to the same Type-ID code cell** (see red-team finding `[M-1]` below).
- **Testnet & Mainnet (fully immutable — mandatory security invariant of Decision 3)**: Deploy with `offckb deploy --network testnet --target build/release/autopay-vault-lock -o ./deployment -y` (reading `$OFFCKB_PRIVATE_KEY` from the environment, **without** the `--type-id` flag). `offckb` (0.5.0) writes `enable_type_id = false` in `deployment.toml` and `hashType: "data2"` (CKB-VM v2 per RFC 0051) + `depType: "code"` in `scripts.json`. Immediately after deployment, verify via RPC `get_transaction` that **`output[0].type === null`** on the deployed code cell `[run: E-W10]`.
- **Red-Team Finding `[M-1]` (Why Decision 8 is a mandatory security prerequisite of Decision 3)**: During the Week 10 red-team audit, an adversarial PoC (`poc_2_7_exploit_type_id_vs_data2_shared_close_refund`) proved that if the Lock binary is deployed inside a code cell carrying a Type Script (`--type-id`), that single code cell exposes **two distinct `code_hash` values** (`type_hash` under `hash_type = Type` and `data_hash` under `hash_type = Data2`). Because Decision 3 matches `lock.code_hash ∈ { self_code_hash } ∪ PREVIOUS_DEPLOY_DATA_HASHES`, an attacker can bundle two depleted vaults of the same owner — Vault A using `Type` and Vault B using `Data2` — in a single `close` transaction, return only one vault's capacity, and steal the second vault's capacity (`verify_tx` passed at `62,353` cycles; note `collect` + `collect` remains blocked with `BadSuccessor (13)` because `Output[0]` pins `script_hash`). When the production code cell has **`output[0].type === null`** (`enable_type_id = false`), `hash_type = Type` cannot resolve to the code cell at all, completely eliminating `[M-1]`. Therefore, **Decision 8 (`enable_type_id = false`, `output[0].type === null`) is a mandatory security requirement of Decision 3**, not merely an immutability preference.
- **Basis for immutability**: The official `docs.nervos.org` documentation (*Upgrade Scripts*, `script-upgrade-workflow`) states that using a Type ID under a lock that can be unlocked allows the code to be replaced at any time unless it is switched to a lock that can never be unlocked (zero-lock), and that the choice between referencing by data hash or by Type ID belongs to the dApp developer `[source]`. Both mainnet xUDT (RFC 0052 zero-lock) and iCKB (*"The deployed code is immutable"*, `[source: Talk #10225]`) chose immutability for contracts that hold funds.
- **Compile-time `PREVIOUS_DEPLOY_DATA_HASHES` (`build.rs`) & Migration Policy**:
  - `contracts/autopay-vault-lock/build.rs` emits `cargo:rerun-if-env-changed=AUTOPAY_PREV_DEPLOY_HASHES` and generates `$OUT_DIR/prev_deploy_hashes.rs`. When unset or empty, it emits `const PREVIOUS_DEPLOY_DATA_HASHES: &[[u8; 32]] = &[];` (keeping default `make build` deterministic). When set, it parses comma-separated 64-character hex entries (allowing optional `0x`/`0X` prefix and surrounding whitespace) and **fails closed** on non-UTF8 values (`VarError::NotUnicode`, closing red-team finding `[L-2]`) and on any non-hex character via `hex.bytes().all(|b| b.is_ascii_hexdigit())` (preventing Rust's `u8::from_str_radix("+a", 16)` from accepting leading `'+'`, closing red-team finding `[L-1]`).
  - Migration steps when a bug is found:
    1. Build the patched version with `AUTOPAY_PREV_DEPLOY_HASHES=<hex(DATA_HASH_V1)>` (comma-separated if multiple prior versions exist) so the v2 binary embeds `PREVIOUS_DEPLOY_DATA_HASHES = &[DATA_HASH_V1]` and **rejects every non-owner `collect`/`close` tx that mixes a v1 vault + a v2 vault** (Decision 3, verified by `ckb-testtool` and M4).
    2. Deploy v2 immutably via `data2` (`enable_type_id = false`, verify `output[0].type === null`).
    3. Publish the new `data_hash_v2` to the SDK/Keeper/Demo API; Owners `cancel` their v1 vaults themselves and recreate them as v2 vaults.

---

## 5. Off-chain Design (SDK, Keeper, Demo HTTP 402 API, Web UI)

### 5.1 TypeScript SDK (`packages/sdk`) & `rescue` CLI

#### 5.1.1 Public API

```ts
export interface VaultConfig {
  providerLockHash: ccc.Hex; // 32 bytes
  ownerLockHash: ccc.Hex;    // 32 bytes
  amount: bigint;            // uint128 (> 0; >= providerLock.occupiedSize in CKB mode)
  periodSince: bigint;       // uint64 relative block-metric (value > 0)
}

export interface VaultOffer {
  offerId: string;
  providerLock: ccc.ScriptLike;
  tokenType?: ccc.ScriptLike | null; // undefined/null => CKB mode; Script => xUDT T
  amount: bigint;
  periodBlocks: bigint;              // SDK enforces >= 100n for offers
  vaultCodeCellDep: ccc.CellDepLike;
  vaultCodeHash: ccc.Hex;
  vaultHashType: ccc.HashTypeLike;   // "data2" on testnet/mainnet
}

export interface VaultCellInfo {
  cell: ccc.Cell;
  blockNumber: bigint;       // Read directly from the raw JSON-RPC get_cells (IndexerCell.block_number)
  config: VaultConfig;
}

export interface AutopaySdk {
  encodeVaultConfig(cfg: VaultConfig): ccc.Hex;         // 88 bytes exact
  decodeVaultConfig(args: ccc.HexLike): VaultConfig;
  validateOwnerLock(client: ccc.Client, lock: ccc.Script): Promise<void>; // Allowlist (Decision 5)
  validateOffer(offer: VaultOffer, opts?: { allowShortPeriodDevnet?: boolean }): void;

  createVault(signer: ccc.Signer, params: CreateVaultParams): Promise<{ txHash: ccc.Hex; vaultLock: ccc.Script; warnings: string[] }>;
  topUp(signer: ccc.Signer, params: TopUpParams): Promise<{ txHash: ccc.Hex; warning?: string }>;
  partialWithdraw(signer: ccc.Signer, params: WithdrawParams): Promise<{ txHash: ccc.Hex; warning?: string }>;
  cancel(signer: ccc.Signer, vaultCells: ccc.Cell[]): Promise<{ txHash: ccc.Hex }>;
  collect(feeSigner: ccc.Signer, params: CollectParams): Promise<{ txHash: ccc.Hex }>;
  close(closerSigner: ccc.Signer, params: CloseParams): Promise<{ txHash: ccc.Hex }>;
  listVaultsByProvider(client: ccc.Client, offer: VaultOffer): AsyncGenerator<VaultCellInfo>;
  listVaultsByOwner(client: ccc.Client, vaultScriptPrefix: ccc.ScriptLike, ownerLockHash: ccc.Hex): AsyncGenerator<VaultCellInfo>;
  resolveOwnerLockPreimage(client: ccc.Client, vaultLock: ccc.Script, ownerLockHash: ccc.Hex): Promise<ccc.Script | undefined>;
  waitForCommitAndIndexer(client: ccc.Client, txHash: ccc.Hex, opts?: { timeoutMs?: number; pollMs?: number }): Promise<{ blockNumber: bigint }>;
}
```

#### 5.1.2 `owner_lock` Allowlist & SDK Security Rules (Decisions 5, 7, 12 — W11 Hardened)

1. **Strict fail-closed `owner_lock` & `provider_lock` allowlists (Code Hash + `args` rules, closing `S2`)**:
   - **`owner_lock` allowlist**:
     - **Entry 1 — `KnownScript.Secp256k1Blake160`**: `code_hash` & `hash_type` match `client.getKnownScript(KnownScript.Secp256k1Blake160)` **and** `args.length == 20` bytes `[source: CCC signerCkbPublicKey.ts:47-53]`.
     - **Entry 2 — `KnownScript.OmniLock` (MetaMask EVM Personal)**: `code_hash` & `hash_type` match `client.getKnownScript(KnownScript.OmniLock)` **and** `args.length == 22` bytes **and** `args[0] === 0x12` **and** `args[21] === 0x00` `[source: RFC 0042, CCC signerEvm.ts:76-82]`.
     - **Rejected outright**: `AnyoneCanPay` (RFC 0026), OmniLock with `args[21] !== 0x00` (any of the Admin `0x01` / ACP `0x02` / TimeLock `0x04` / Supply `0x08` flags enabled), OmniLock auth `0xFC` (delegation) or `0x01` (old EVM), `PWLock`, and any lock of unknown origin. *Why JoyID/Passkey is excluded from the MVP*: it needs an audit of its args rules and a separate `SignerSignType.JoyId` mapping in `demo-api` (Decisions 5 & 12).
   - **`provider_lock` strict fail-closed allowlist (Week 11 hardening `S2`)**: converted from a denylist (which could be bypassed via data-hash `hashType` referencing ACP/OmniLock or failed open if `getKnownScript` threw) to a strict **fail-closed allowlist**: `KnownScript.Secp256k1Blake160` (20B), `KnownScript.Secp256k1Multisig` (20B or 28B), or `KnownScript.OmniLock` (22B, `args[0] === 0x12`, `args[21] === 0x00`). Must also be dedicated to Autopay (not shared with an external payment protocol).
2. **Pure-CKB auth input for multi-address Signers & the `ownerLock` change destination**:
   - Both `SignerEvm` (returns `0x12`, `0x01`, `PWLock`) and `SignerCkbPublicKey` (returns `Secp256k1Blake160` + `AnyoneCanPay`) can pull in a cell from the wrong lock when `completeFeeBy` is called, and `client.findCellsByLock` sets no type/data filter (pulling in an xUDT/Spore cell would burn all of its tokens under `completeFeeBy`) `[source: CCC signerEvm.ts:51-90, signerCkbPublicKey.ts:59-92, client.ts:608-628, transaction.ts:2622-2629]`.
   - **Mandatory fix**: in `createVault`, `cancel`, `topUp` and `partialWithdraw`, before completing the fee, the SDK checks whether `tx.inputs` already contains a cell carrying `owner_lock`; if not, it queries for exactly one live **pure-CKB** cell at `owner_lock`:
     ```ts
     client.findCells({
       script: ownerLock,
       scriptType: "lock",
       scriptSearchMode: "exact",
       filter: { scriptLenRange: [0, 1], outputDataLenRange: [0, 1] },
     })
     ```
     If no cell is found → throw a clear error asking the user to deposit at least `61 / 63 CKB` to the recommended `owner_lock` address (seen in practice at `week-4/report.md:39-40` `[run]`).
   - Use **`tx.completeFeeChangeToLock(signer, ownerLock, rate)`** (`@ckb-ccc/core` `ckb/transaction.ts:2599-2677` `[source]`) instead of `completeFeeBy(signer, rate)`, so all pure-CKB change always returns to the correct `ownerLock`, keeping a live pure-CKB cell around to prevent the 0-cell deadlock.
   - Including the `owner_lock` input in `createVault` guarantees the **`owner_lock` preimage is always on chain** in the vault's earliest transaction so `close` can look it up (Decision 11 `[run: r5-offchain-checks.cjs, E-W11]`).
3. **100% xUDT token preservation in `createVault`, `topUp` & `cancel`, and 0-cell deadlock prevention**:
   - **A UDT change output must be created after `completeInputsByUdt`**: in CCC 1.24.0, `tx.completeInputsByUdt(signer, T)` **only collects extra inputs** and does not create a UDT change output (`ckb/transaction.ts:2306-2364` `[source]`), while `completeFeeChangeToLock` only creates pure-CKB change; because xUDT allows `sum(inputs) >= sum(outputs)` (RFC 0025), omitting the UDT change output would **silently burn all of the Subscriber's surplus tokens**! Therefore both `createVault` and `topUp` (xUDT mode) must compute:
     ```ts
     const udtChange =
       (await tx.getInputsUdtBalance(signer.client, tokenType)) -
       tx.getOutputsUdtBalance(tokenType);
     if (udtChange > 0n) {
       tx.addOutput({ lock: ownerLock, type: tokenType }, ccc.numLeToBytes(udtChange, 16));
     }
     ```
     (exactly the pattern verified at `week-4/src/xudt/lib.ts:97-111` `[source]`) before the CKB and fee completion step.
   - When `cancel`ling one or more vaults: the SDK rejects duplicate `OutPoint`s (`DUPLICATE_VAULT_OUTPOINT`, `S5`) and checks that every vault has `config.ownerLockHash === ownerLock.hash()`. For xUDT vaults, the SDK groups balances by `type.hash()` (`Map<Hex, { type: Script; total: bigint }>`) and **proactively creates one 16B output `{ lock: ownerLock, type: T_i, data: numLeToBytes(total_i, 16) }` for each token `T_i` with `total_i > 0n`** before `completeFeeChangeToLock`; vaults holding `0` tokens, misconfigured `< 16B` typed vaults (`S5` emergency rescue), and pure-CKB vaults return empty-data pure CKB to `ownerLock`.
   - Before signing `createVault`, the SDK counts the pure-CKB cells currently at `owner_lock` and checks whether the transaction creates a pure-CKB change output back to `owner_lock`. If the transaction would leave **0 live pure-CKB cells** at `owner_lock`, the SDK returns a strong warning (and the UI runs a pre-sign CKB/xUDT deadlock dry-run check).
4. **Dynamic minimum value control, Offer validation & Canonical Auth Hygiene**:
   - CKB mode: `amount >= BigInt(CellOutput.from({ capacity: 0n, lock: providerLock }).occupiedSize) * 100_000_000n` (**61 CKB** with Secp256k1, **63 CKB** with OmniLock `0x12` `[run]`).
   - xUDT mode: `amount > 0n` (with pre-checks in `collect()` and `u64`/`u128` overflow guards in `topUp()` / `collect()` Variant A, `S6`).
   - Total deposited into the vault at `createVault`: must cover at least one collection (`C_vault >= 129 CKB + amount` for CKB; `tokens_vault >= amount` for xUDT) so the vault cannot be `close`d right after a single period.
   - `periodBlocks >= 100n` by default for production/testnet offers (reference: CadencePay `[source]`); an override is allowed only explicitly via the devnet test flag (`allowShortPeriodDevnet: true`).
   - `validateOffer` also validates `ccc.CellDep.from(offer.vaultCodeCellDep)` (32B `txHash`, valid `depType`) and rejects `/[\r\n]/` in `offer.offerId`; `buildCanonicalAuthMessage` rejects `/[\r\n]/` and empty strings across all 4 fields (`origin`, `offerId`, `nonce`, `expiresAt`, closing `S4`).
5. **Commit & Indexer sync (`waitForCommitAndIndexer` — raw `get_transaction`, closing `S1`)**:
   - Do not use `client.waitTransaction` directly (`60_000` ms default, no early stop on `rejected` `[source: CCC client.ts:1139-1181]`), and **do not rely solely on `client.getTransactionNoCache(txHash)` for rejection detection**: in CCC 1.24.0, `JsonRpcTransformers.transactionResponseTo` returns `undefined` whenever the node returns `transaction: null`, which CKB 0.208.0 nodes return for `tx_status.status === "rejected"` `[run: E-W11]`.
   - `waitForCommitAndIndexer` (default `timeoutMs = 180_000`, `pollMs = 2_000`) queries **`rawRpcRequest(client, "get_transaction", [txHash])`** directly:
     - If `raw?.tx_status?.status === "rejected"` → throw `TransactionRejectedError(raw.tx_status.reason)` immediately (verified `< 2s` on live CKB 0.208.0 RBF replacement `[run: E-W11]`).
     - When `raw?.tx_status?.status === "committed"`, resolve `blockNumber` from `raw.tx_status.block_number` / `get_header(raw.tx_status.block_hash)` / CCC fallback, then poll raw JSON-RPC **`get_indexer_tip`** until `BigInt(indexerTip.block_number) >= blockNumber`.
6. **`autopay-rescue` CLI (Decision 6, `S7`)**:
   - Runs standalone: `autopay-rescue --rpc <url> --network <devnet|testnet> --vault-code <hash> --outpoint <txHash:idx>` (the private key is loaded only via `OWNER_PRIVKEY` env or `--privkey-file`; passing `--privkey` on argv is explicitly refused with exit code 1, and `--privkey-file` warns on overly permissive modes `mode & 0o077 !== 0`).
   - Resolves `--outpoint` cells with **`client.getCellLive(op, true)`** (rejecting spent outpoints), verifies `vaultCodeHash`/`vaultHashType`, validates `--fee-rate > 0` and `--vault-dep-index >= 0`, and prints the plain-CKB Owner-Mode prerequisite (`>= 61/63 CKB`) in `--help`.

### 5.2 Keeper Service (`keeper/`)

#### 5.2.1 Sequential Collection Loop & On-chain Scanning via Raw `get_cells` (Decisions 7, 10, 11 — W11 Hardened)

To eliminate fee/provider UTXO conflicts, concurrent poll races (`K3`), `ClientCacheMemory` poisoning after RBF/timeout (`K4`), uncommitted phantom vaults in `findCells` `[source + run: r5-offchain-checks.cjs]`, and CCC 1.24.0's `findCellsOnChain` discarding `block_number` `[source: CCC client/jsonRpc/transformers.ts:285-306, ckb-jsonrpc-types 1.2.1 indexer.rs:17-28]`:

1. **Synchronous `cycleRunning` mutex & idle cache clear (`K3`)**: `runPollCycle()` checks and sets a synchronous `cycleRunning` boolean mutex **before the first `await`** (released in an outer `try/finally`) so concurrent callers can never overlap scans or double-submit transactions. At the start of an idle poll cycle, the Keeper calls `await client.cache.clear()` to guarantee a clean cache.
2. **Scan the Vault list on chain only, via the raw JSON-RPC `get_cells`** (gets `IndexerCell.block_number` in 1 RPC call and bypasses `ClientCacheMemory`):
   - `script_search_mode: "prefix"`, `script = { code_hash: offer.vaultCodeHash, hash_type: offer.vaultHashType, args: providerLockHash }`.
   - In xUDT mode, additionally attach `filter: { script: offer.tokenType }`.
   - **Strict client-side filtering** (because `filter.script` matches by prefix only, e.g. a 32B `T` also matches a 36B/40B `T36`/`T40` `[run: r1-token-filter.cjs, E-W11]`):
     - CKB mode: keep only cells with `type == null` and `output_data === "0x"` (or `output_data !== "0x"` for the `close` branch only).
     - xUDT mode: keep only cells with `type.eq(offer.tokenType) === true` and `len(output_data) == 16` for `collect` (or `>= 16` for `close`).
     - Decode the 88B `VaultConfig`: keep only vaults with `cfg.amount === offer.amount && cfg.periodSince === offer.periodSince` (skip vaults that do not match the offer, Decision 12).
3. **Compute the maturity condition, enforce rolling `FEE_PRIVKEY` caps & decide the action (`K2`)**:
   - Read `tip = await client.getTip()` (`get_tip_block_number` `[source: CCC client.ts:175]`) and take `baseBlock = BigInt(cell.block_number)` directly from the `get_cells` result.
   - Trigger at `tip >= baseBlock + N - 3` (or configurable `proposalLeadBlocks`, default `2`, covering `ProposalWindow(2, 10)` `[run: S1]`).
   - Enforce both **per-cycle** and **rolling 1-hour** `FEE_PRIVKEY` caps (`maxFallbackCkbPerCycle`, `maxFallbackCkbPerHour`, `maxClosesPerCycle`, `maxClosesPerHour`) plus a per-cycle `closeLookupFailures` cap and a **10-minute `failedVaultCooldowns` negative cache** for `OwnerPreimageNotFoundError` / non-retryable `AutopayValidationError` outpoints so attacker-spammed depleted or preimageless vaults can neither drain `FEE_PRIVKEY` nor starve legitimate vaults (`K2`). All numeric config/env parameters are validated via `Number.isSafeInteger` (`K5`).
   - Compare the available balance:
     - **Enough for 1 collection** (CKB: `data === "0x" && cap - 129 CKB >= amount`; xUDT: `len(data) == 16 && tokens >= amount`) → run **`collect`**.
     - **Not enough for 1 collection** (CKB: `cap - occupied < amount`; xUDT: `len(data) >= 16 && tokens < amount`) → run **`close`** (look up the `owner_lock` preimage; if not found → log `NO_OWNER_PREIMAGE_ON_CHAIN`, record cooldown, and skip without stopping the loop).
4. **Sequential execution (max 1 tx in flight)**:
   - Build, sign and send one transaction at a time; wait for `waitForCommitAndIndexer` to return `committed` or throw `TransactionRejectedError` before moving on to the next vault.

#### 5.2.2 2-Signer `prepareTransaction` Order for xUDT Merging & the Fallback Branch (Decision 7, `K1`)

In xUDT mode, merging the collected amount into an existing Provider `T` cell avoids the `142/146/148 CKB` cost on every collection. However, `tx.completeFeeBy(feeSigner, rate)` only calls `feeSigner.prepareTransaction(tx)`, missing the witness placeholder and `cellDeps` of `providerSigner` — leading to an insufficient minimum fee (`531 → 616` shannons) and a wrong `tx.hash()` if a `cellDep` is added after `feeSigner` has already signed `[source + run: r5-offchain-checks.cjs]`.

**Mandatory order in the Keeper when merging xUDT (`K1`-hardened):**
1. Find a clean 16-byte `T` cell of the Provider via raw `get_cells` (`findCleanProviderTokenCell`):
   - `script: providerLock`, `scriptType: "lock"`, `scriptSearchMode: "exact"`, `filter: { script: offer.tokenType, scriptLenRange: [offer.tokenType.occupiedSize, offer.tokenType.occupiedSize + 1], outputDataLenRange: [16, 17] }`, **cursor-paginating up to 10 pages (`pageSize = 50`)**, re-filtering with `cell.cellOutput.type?.eq(offer.tokenType)` and guarding `pBal + chargeAmount <= MAX_U128` (closing prefix-match poisoning `K1` that could otherwise fill page 1 with prefix-extended `T40` or `MAX_U128` cells and force permanent Variant B fallback `[run: E-W11]`).
2. **If a `providerCell` is found**:
   - Build `tx` with `inputs = [{ previousOutput: vault.outPoint, since: cfg.periodSince }, { previousOutput: providerCell.outPoint }]`, `outputs = [successor, mergedProviderCell]`, `outputsData = [succData16, mergedData16]`.
   - Step A: `tx.addCellDeps(offer.vaultCodeCellDep)` and `await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt)`.
   - Step B: **`tx = await providerSigner.prepareTransaction(tx)`** (inserts the 65B/85B witness placeholder and the `cellDeps` of `providerSigner` BEFORE the fee is computed!).
   - Step C: `await tx.completeFeeBy(feeSigner, feeRate)` (adds `feeSigner`'s input/change and computes the fee on a size that already includes the witnesses + `cellDeps` of both signers).
   - Step D: `tx = await providerSigner.signOnlyTransaction(tx)`.
   - Step E: `tx = await feeSigner.signOnlyTransaction(tx)`.
   - Step F: `await client.sendTransaction(tx)`.
3. **Fallback branch (0 live clean `T` cells at the Provider)**:
   - Build `tx` with only `inputs = [vault]`, `outputs = [successor, newProviderPayoutCell(142/146/148 CKB)]`, `outputsData = [succData16, amount16]`.
   - Only `feeSigner` pays the capacity + fee (`addCellDeps` → `completeInputsByCapacity(feeSigner)` → `completeFeeBy(feeSigner, feeRate)` → `feeSigner.sendTransaction(tx)`), subject to both per-cycle and rolling 1-hour fallback CKB caps (`K2`).

#### 5.2.3 Bounded `owner_lock` Preimage Lookup for `close` (Decision 11, `S3`)

Because `VaultConfig` stores only `owner_lock_hash` (32B) and later `collect` transactions no longer contain `owner_lock` `[run: r5-offchain-checks.cjs]`, the Keeper (and the SDK `close`) does the following:
1. Check the local bounded LRU cache `ownerLockCache` (max `2,000` entries, `K2`; safe since `blake2b-256(Script)` is immutable).
2. On a miss, call `client.findTransactions({ script: vaultLock, scriptType: "lock", scriptSearchMode: "exact", groupByTransaction: true }, "asc", maxTxs)` scanning up to a bounded **`maxTxs = 5`** earliest transactions (supporting both standard SDK `createVault` and third-party-funded + owner-topped-up vaults).
3. Fetch each transaction body via `client.getTransactionNoCache(txHash)`, scan `outputs[].lock`, and resolve up to a bounded **`maxInputs = 64`** inputs per transaction (deduplicating prior tx fetches via `seenPrevTx`, closing unbounded RPC amplification `S3`) to find a `Script` with `script.hash() === owner_lock_hash`.
4. If found → store it in `ownerLockCache` and use it as the `lock` of the refund output. If not found (a vault created by hand outside the SDK, with no input/change from `owner_lock`) → emit a structured `NO_OWNER_PREIMAGE_ON_CHAIN` warning, add the outpoint to `failedVaultCooldowns` (10-min TTL, `K2`), and skip (the Owner can still `cancel`/`rescue` on their own).

#### 5.2.4 RPC Error Handling State Machine & Operational Security

| Observed error pattern (`[run: s1.cjs, race.cjs, s23.cjs, E-W11]`) | Cause | Keeper action |
|---|---|---|
| `Immature(Inputs[0])` | `tip` evaluated off, or a minor block reorg just occurred; `base + N - 3` not yet reached | Do not clear the cache, do not raise the fee; wait for the next poll cycle (backoff by block) |
| `TransactionFailedToResolve ... Unknown(OutPoint(...))` | The vault was `cancel`led/`topUp`ped by the Owner or collected/closed by another Keeper; or the fee input was already spent | Call **`client.cache.clear()`**; log `VAULT_SPENT` vs `FEE_CELL_SPENT` separately; skip the vault this cycle |
| `PoolRejectedRBF ... expect it to >= ...` | A conflicting tx is sitting in the mempool (an Owner `cancel`, or a self-inflicted UTXO conflict) | Call **`client.cache.clear()`**; check whether the pending tx uses the same vault outpoint so as to log `OWNER_OR_PEER_CONFLICT` vs `SELF_CONFLICT` separately; **never** automatically bid RBF against the Owner |
| `Max fee rate exceeded limit 10000000` | Network fee exceeds CCC's default protection threshold of `10,000,000 shannons/KB` `[source: CCC]` | Stop sending and raise an operational alert; configure `MAX_FEE_RATE` (default `<= 100_000` shannons/KB on testnet) |
| `status === "rejected"` after sending (`S1`) or `waitForCommitAndIndexer` timeout (`K4`) | Replaced by RBF, evicted from the mempool, or commit-wait timed out | Call **`client.cache.clear()`** (`clearCache: true` on both `TransactionRejectedError` and commit-wait timeouts, `K4`), log the reason and re-evaluate in the next cycle |
| RPC timeout / HTTP 5xx | Node temporarily down | Exponential backoff (2s → 4s → 8s → max 30s) |

*Operational note*: fund `FEE_PRIVKEY` only with enough CKB for gas + fallback reserve (1–2 cells of `148 CKB`), monitor its balance periodically, enforce rolling 1-hour + per-cycle spend/close caps (`K2`), and keep it fully separate from `PROVIDER_PRIVKEY`.

### 5.3 Demo API — HTTP 402 Access Gateway (`demo-api/`)

#### 5.3.1 HTTP 402 Flow Sequence Diagram

```mermaid
sequenceDiagram
    autonumber
    participant C as "Client (Web UI / CLI)"
    participant W as "Wallet (MetaMask / Secp256k1)"
    participant API as "Demo API (HTTP 402)"
    participant RPC as "CKB Node & Indexer"

    C->>API: "GET /premium (no auth yet)"
    API-->>C: "402 Payment Required { offer, nonce, expiresAt, origin }"

    Note over C,RPC: "If there is no paying vault yet:"
    C->>W: "Sign createVault tx (Vault + first-period payment + UDT change + owner_lock input)"
    W-->>C: "Signed tx"
    C->>RPC: "send_transaction -> wait committed + get_indexer_tip >= blockNumber"
    RPC-->>C: "Committed & Indexed"

    C->>API: "GET /premium (get a fresh nonce if needed)"
    API-->>C: "402 { offer, nonce, expiresAt, origin }"
    C->>W: "signMessage(canonicalMessage(origin, nonce, expiresAt))"
    W-->>C: "Signature { signature, identity, signType }"

    C->>API: "GET /premium + Header X-Autopay-Auth (nonce + Signature)"
    Note over API: "1. Atomic pop(nonce) before any await"
    Note over API: "2. Server builds expectedMessage itself from DEMO_API_ORIGIN"
    Note over API: "3. Regex identity + 65B sig + Signer.verifyMessage inside try/catch"
    API->>RPC: "get_tip_block_number + get_indexer_tip -> effectiveTip = min(nodeTip, indexerTip)"
    API->>RPC: "findTransactions(offer_vault_lock exact, desc, limit=10)"
    RPC-->>API: "Latest transactions"
    API->>RPC: "getTransactionNoCache + output-first + immutable body LRU (input caps)"
    RPC-->>API: "Confirm a payment within (effectiveTip - (N+G), effectiveTip]"
    API-->>C: "200 OK { data, sessionToken, expiresAtBlock }"

    C->>API: "GET /premium + Authorization: Bearer sessionToken"
    Note over API: "Check HMAC (length check + timingSafeEqual) + re-check the N+G window on-chain"
    API-->>C: "200 OK (or 402 if the N+G window has expired)"
```

#### 5.3.2 Endpoint, Header, CORS & Payload Schema Specification (W11 Hardened)

- **Mandatory security headers on every response (`200`/`400`/`401`/`402`/`405`/`408`/`413`/`429`/`431`/`500`)**: `Cache-Control: no-store`, `Content-Type: application/json`, `Vary: Origin`.
- **Input size, method & slowloris limits (`D1`–`D5`)**:
  - Total HTTP headers capped via `http.createServer({ maxHeaderSize: 8192 })` (`D3`), and authentication headers (`X-Autopay-Auth` / `Authorization`) capped at `<= 4 KB` (`431 Request Header Fields Too Large`).
  - Malformed request URLs (e.g. `//[::1`) return **`400 { error: "bad_request" }`** with `Cache-Control: no-store` instead of throwing `500` (`D1`).
  - Non-`GET`/`OPTIONS` requests to `/premium` or `/health` return **`405 Method Not Allowed`** with `Allow: GET, OPTIONS` (`D5`).
  - Request bodies exceeding `<= 4 KB` (`413 Payload Too Large`) or taking longer than `10s` (`408 Request Timeout`) detach listeners, set **`Connection: close`**, and call **`req.destroy()`** in `res.end`; server enforces `headersTimeout = 10s` and `requestTimeout = 15s` (`D2`).
  - Outer catch-all checks `if (res.headersSent) return;` and returns a sanitized `500` payload without leaking internal RPC URLs or error strings (`D4`).
- **CORS preflight configuration (for the Web UI calling cross-origin)**:
  - Keep **`DEMO_API_ORIGIN`** (the fixed identity origin of the API, used to build the canonical challenge message — never taken from a client header) strictly separate from **`DEMO_API_CORS_ORIGINS`** (the list of frontend origins allowed to access the API, e.g. `https://autopay-ui.example.com`).
  - Because `GET /premium` with the custom header `X-Autopay-Auth` / `Authorization` makes the browser send a CORS preflight **`OPTIONS /premium`**, the server must handle `OPTIONS` and respond with `Access-Control-Allow-Origin: <origin>` only when `Origin` exactly matches one entry in `DEMO_API_CORS_ORIGINS`, together with `Access-Control-Allow-Methods: GET, OPTIONS`, `Access-Control-Allow-Headers: X-Autopay-Auth, Authorization, Content-Type`, `Vary: Origin`.
- **Safe startup (fail-fast, `D6`)**: Verify that `DEMO_API_ORIGIN` is valid, that `DEMO_API_CORS_ORIGINS` does not contain the wildcard `*`, that `DEMO_API_HMAC_SECRET` is `>= 32` bytes long, that all numeric limits (`PORT`, `maxActiveNonces`, `maxTxsPerCheck`, `maxInputsPerTx`, `maxRpcResolvesPerCheck`, `maxTxCacheEntries`, `maxHeaderBytes`, `maxBodyBytes`) satisfy `Number.isSafeInteger(v) && v > 0` (`D6`), and that `provider_lock` passes the strict fail-closed `validateProviderLock` allowlist (`S2`).

1. **`GET /premium`** (no auth, or auth that does not prove payment → `402 Payment Required`):
   - **`402` response**:
     ```json
     {
       "error": "payment_required",
       "origin": "https://autopay-demo.example.com",
       "offer": {
         "offerId": "premium-api-v1",
         "providerLock": { "codeHash": "0x...", "hashType": "type", "args": "0x..." },
         "tokenType": null,
         "amount": "6100000000",
         "periodBlocks": "100",
         "graceBlocks": "15",
         "vaultCodeHash": "0x...",
         "vaultHashType": "data2"
       },
       "challenge": {
         "nonce": "32-byte-hex-from-crypto-randomBytes",
         "expiresAt": "2026-12-08T16:20:00.000Z"
       }
     }
     ```
   - **`429 Too Many Requests` response**: Returned when the nonce store reaches the maximum `MAX_ACTIVE_NONCES` (e.g. `10_000`) even after expired nonces have been swept (using O(1) insertion-order early-exit `sweepExpired()`, `N1`) — **never** evict unexpired nonces FIFO/LRU-style, so an attacker flooding the store cannot push out real users who are in the middle of a MetaMask signature (Decision 12 `[source: Roadmap §2.3 #28]`).
2. **`GET /premium` with one-time signature authentication** (a base64url JSON header `X-Autopay-Auth` containing `{ nonce, signature, identity, signType }`):
   - **`200 OK` response**:
     ```json
     {
       "status": "ok",
       "resource": { "message": "Premium payload unlocked by CKB Autopay Vault" },
       "access": {
         "ownerLockHash": "0x...",
         "lastPaymentTxHash": "0x...",
         "lastPaymentBlock": "12345678",
         "expiresAtBlock": "12345793"
       },
       "sessionToken": "<base64url(payload)>.<base64url(hmac_sha256)>"
     }
     ```
     *(Boundary-semantics note: `expiresAtBlock = lastPaymentBlock + N + G` is an **exclusive upper bound** — access is valid if and only if `effectiveTip < expiresAtBlock`, i.e. `effectiveTip ∈ [12345678, 12345792]`; at block `12345793` the request receives `402`.)*
   - **`401 Unauthorized` response**: Wrong/expired/reused nonce, malformed `identity`/`signature`/`signType`, signature mismatch, or a `sessionToken` with the wrong length/wrong HMAC/expired.
   - **`402 Payment Required` response**: The signature is valid and proves ownership of `owner_lock_hash`, but there is no valid payment for the caller's `offer_vault_lock` within the window `(effectiveTip - (N + G), effectiveTip]`.

#### 5.3.3 Nonce Validation, Canonical Message, Multi-Signature & Session Token (Decision 12)

1. **Canonical Message built entirely on the server side**:
   ```text
   CKB Autopay Vault Login
   Origin: <DEMO_API_ORIGIN>
   Offer: <offerId>
   Nonce: <nonce>
   Expires-At: <stored.expiresAt>
   ```
   - `DEMO_API_ORIGIN` is read from a static configuration environment variable at server startup; it is **never** taken from the request's `Origin` or `Host` header.
   - The client does **not** send a `message` string for the server to verify; the server rebuilds `expectedMessage` itself from `(DEMO_API_ORIGIN, offerId, nonce, stored.expiresAt)`.
2. **Atomic Nonce Consumption (preventing `async` race conditions)**:
   - Generate a nonce of at least 128 bits (`crypto.randomBytes(32).toString("hex")` = 256 bits).
   - The nonce store is a `Map<string, { expiresAtMs: number; expiresAtIso: string }>` with a TTL of **5 minutes** (`300_000` ms) and a maximum capacity of `MAX_ACTIVE_NONCES`.
   - On authentication: synchronously (before any `await`) run `const rec = nonceStore.get(nonce); nonceStore.delete(nonce);` — this guarantees that when two requests carrying the same nonce arrive in parallel, exactly one of them gets past the check `[source: Roadmap §2.3 #20]`.
   - Check `rec !== undefined && Date.now() <= rec.expiresAtMs`.
3. **Multi-signature verification & 1:1 mapping to `owner_lock`**:
   - Check that `signature` matches `/^0x[0-9a-fA-F]{130}$/` (exactly 65 bytes of hex).
   - Accept exactly 2 values of `signType`:
     - **`CkbSecp256k1`**: check that `identity` matches `/^0x(02|03)[0-9a-fA-F]{64}$/` (a 33-byte compressed secp256k1 pubkey; this works around `verifyMessageCkbSecp256k1` in CCC 1.24.0 not checking the length itself `[source: CCC secp256k1Signing.ts:36-48]`); build `ownerLock = Script.fromKnownScript(client, KnownScript.Secp256k1Blake160, hashCkbShort(identity))`.
     - **`EvmPersonal`**: check that `identity` matches `/^0x[0-9a-fA-F]{40}$/` (a 20-byte EVM address); build `ownerLock = Script.fromKnownScript(client, KnownScript.OmniLock, hexFrom([0x12, ...bytesFrom(identity), 0x00]))` `[source: CCC signerEvm.ts:76-82, evm/verify.ts:7-19]`.
   - Wrap `await ccc.Signer.verifyMessage(expectedMessage, new ccc.Signature(signature, identity, signType))` in `try/catch`: every decoding/curve exception is turned into a `401` and never leaks out as a `500`.
4. **HMAC-SHA256 Session Token**:
   - JSON payload: `{ ownerLockHash, offerId, exp }` with `exp <= now + 3600s` (1 hour).
   - Verify the HMAC signature with Node `crypto.createHmac("sha256", DEMO_API_HMAC_SECRET)`: **the check `actualBuf.length === expectedBuf.length` is mandatory before calling `crypto.timingSafeEqual(actualBuf, expectedBuf)`** (to avoid the `ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH` crash `[run: r5-offchain-checks.cjs]`).
   - **Important**: The session token only replaces the wallet-signing step for repeated requests within 1 hour; every `GET /premium` request **must still run the on-chain payment-window check of 5.3.4**, so cancelling a vault never extends access beyond the paid `N + G` window.

#### 5.3.4 On-chain Payment Verification Algorithm (Decision 9 — W11 Hardened)

Given a caller with an authenticated `owner_lock_hash` and an `offer` configuration (`providerLock`, `tokenType`, `amount`, `periodBlocks = N`, `graceBlocks = G`):

1. **Build the exact 88-byte `offer_vault_lock`** for the caller itself:
   `args = provider_lock_hash ‖ owner_lock_hash ‖ u128_le(offer.amount) ‖ u64_le(0x8000_0000_0000_0000n | N)`.
2. **Determine the `effectiveTip` anchor against Indexer lag**:
   - Read `nodeTip = await client.getTip()` (`get_tip_block_number`, lighter than `getTipHeader()` `[source: CCC client.ts:175]`) and `indexerTip = BigInt((await rawRpc("get_indexer_tip")).block_number)`.
   - Set **`effectiveTip = nodeTip < indexerTip ? nodeTip : indexerTip`** and the window's lower bound `minValidBlock = effectiveTip + 1n > (N + G) ? effectiveTip - (N + G) + 1n : 0n` (the window is inclusive `[minValidBlock, effectiveTip]`, equivalent to `(effectiveTip - (N + G), effectiveTip]`), which avoids wrongly rejecting when the indexer lags the node tip by a few blocks.
3. **Query the transaction history in descending order (O(1) against old spam)**:
   - Call `client.findTransactions({ script: offerVaultLock, scriptType: "lock", scriptSearchMode: "exact", groupByTransaction: true }, "desc", 10)` — **do NOT pass `filter.blockRange` on the built-in RocksDB indexer**, because RocksDB does not seek by `block_range`; it skips non-matching entries by iterating with `continue` `[source: ckb/util/indexer/src/service.rs:473-545]`.
   - *(Extension note)*: If you later move to `rich-indexer` (SQL / indexed `block_range`), pass the half-open range clamped against underflow `[numToHex(minValidBlock), numToHex(effectiveTip + 1n)]` `[source: ckb-jsonrpc-types indexer.rs:93-128]` `[run: r5-offchain-checks.cjs]`.
   - Initialize the counters `scanned = 0`, `rpcResolves = 0`. Iterate over each record `txRec`:
     - If `scanned >= MAX_TXS_PER_CHECK` (default `50`) or `rpcResolves >= MAX_RPC_RESOLVES_PER_CHECK` (default `100`) → stop and return `false` (402).
     - If `txRec.blockNumber < minValidBlock` → **stop early immediately** (because of the `"desc"` order) and return `false`.
     - **Increment `scanned += 1` BEFORE the confirmation-depth skip (`P1`)**: so spamming unconfirmed txs at tip when `MIN_CONFIRMATIONS > 0` cannot force unbounded `findTransactions` pagination.
     - If `txRec.blockNumber > effectiveTip || effectiveTip - txRec.blockNumber < MIN_CONFIRMATIONS` → skip (`continue`; `MIN_CONFIRMATIONS` measures additional blocks built on top of inclusion block, `P2`).
4. **Check the Tx with `getTransactionNoCache` — filter `outputs` first (short-circuit)**:
   - **You must call `txRes = await client.getTransactionNoCache(txRec.txHash)`** (never use `client.getTransaction`, because it falls back to `ClientCacheMemory` if the node returns `null` after a reorg/eviction `[source: CCC client.ts:1060-1071]`). If `txRes?.status !== "committed"` or `txRes.blockNumber == null` or `txRes.blockNumber < minValidBlock` or `txRes.blockNumber > effectiveTip` or `effectiveTip - txRes.blockNumber < MIN_CONFIRMATIONS` → skip.
   - Count every output carrying a code in `VAULT_CODES`: there must be **exactly 1 vault output**, matching `offerVaultLock` exactly (`lock.eq(offerVaultLock)`) and matching the type mode (`type == null && data === "0x"` for CKB; `type?.eq(T) && bytesFrom(data).length === 16` for xUDT). If not satisfied → skip immediately **without resolving inputs**.
   - Compute the total `provider_out`:
     - CKB mode: the sum of `capacity` over outputs with `lock.hash() === providerLockHash && type == null && data === "0x"`.
     - xUDT mode: the sum of `u128` over outputs with `lock.hash() === providerLockHash && type?.eq(T) && bytesFrom(data).length === 16` (tightened to exactly 16 bytes to match the `[16, 17]` filter of the Keeper and the Lock).
   - If `provider_out < offer.amount` → skip immediately **without resolving inputs**.
   - Input-count cap: if `tx.inputs.length > MAX_INPUTS_PER_TX` (default `32`) → skip (blocks an RPC-amplification attack using hundreds of junk inputs).
5. **Resolve inputs through the Immutable Body LRU Cache & block the Sybil Cancel+Create attack**:
   - **LRU cache scope (`MAX_TX_CACHE_ENTRIES = 2_000`)**: Store only **`txHash → { outputs, outputsData }`** (the tx body content is immutable under `blake2b-256`, so it is completely immune to reorgs) to look up the original cells of `inputs[].previousOutput`; **do NOT** cache `status === "committed"` or `blockNumber` for the txs checked in step 4. Each cache miss calls `getTransactionNoCache(prev.txHash)` and increments `rpcResolves` (stop immediately if it exceeds `MAX_RPC_RESOLVES_PER_CHECK`).
   - Count every input carrying a code in `VAULT_CODES`:
     - If `vaultInputs.length > 1` → skip.
     - If `vaultInputs.length === 1`: `vaultInputs[0].lock.eq(offerVaultLock)` is mandatory, and it must match the type mode (`None` or `T`). **This rule completely blocks the Sybil attack `cancel vault_A + create vault_B` that reuses a single payment** `[run: r5-offchain-checks.cjs, E-W11]`.
   - Compute the corresponding `provider_in` (CKB: every input carrying `providerLockHash`; xUDT: every input carrying `providerLockHash && type?.eq(T) && bytesFrom(data).length >= 16`).
   - If `provider_out - provider_in >= offer.amount` → **Valid! Return `{ txHash, blockNumber: txRes.blockNumber, expiresAtBlock: txRes.blockNumber + N + G }`** (exclusive: valid when `effectiveTip < expiresAtBlock`)!
6. **Configurable grace parameter `G`**:
   - **Testnet**: `G = keeper_poll_blocks + 10` (covers the far end of `ProposalWindow(2, 10)` so a slightly delayed Keeper does not break access).
   - **Devnet (testing with `N = 10`)**: set `G < N` (e.g. `G = 3`) so that both the boundary `N + G - 1` (valid) / `N + G` (`402`) and the top-up warning `Bt - Bp > G` can be tested `[source: Roadmap §2.3 #28]`.

### 5.4 Web UI (`app/` — W11 Hardened)

- **Wallet integration**: Built on **Next.js 16.4.6 + React 19.3.0 + `@ckb-ccc/connector-react` 2.3.1** (offline-safe build with no external font fetches), pinning the MetaMask Owner address to the recommended `OmniLock 0x12` address (`args = [0x12, ...20B_evm, 0x00]`) `[source: CCC signerEvm.ts:76-82]`. *Devnet note*: `SignerEvm.prepareTransaction` calls `getKnownScript(KnownScript.PWLock)` without `try/catch` `[source: CCC signerEvm.ts:121-128]`, so `createDevnetClient` registers both `KnownScript.PWLock` and `KnownScript.AnyoneCanPay`.
- **Mandatory UX & Security Guardrails (closing `U1`–`U5`)**:
  1. **Validated offer confirmation screen & strict short-period gating (`U1`, `U4`)**: Runs `validateOffer` immediately on fetched offers, displays `providerLock` hash and `vaultCodeHash`/`vaultHashType` with a prominent warning if a custom lock script differs from `TESTNET_VAULT_DEPLOYMENT.codeHash`, displays `amount`, `period`, token `T`, payable periods, and dynamic `129` / `occupiedSize + 16` reserve (`U5`). Short devnet periods (`< 100` blocks) are **never** auto-enabled from API JSON — they are strictly gated behind `NEXT_PUBLIC_ALLOW_SHORT_PERIOD_DEVNET === "true"` (`U1`).
  2. **Cross-origin 402 anti-relay check (`U2`)**: Validates `apiUrl` uses `http:`/`https:`, rejects CR/LF, and asserts **`new URL(fresh.origin).origin === new URL(apiUrl).origin`** in both `parseOfferChallengeResponse` and `handleUnlockPremium` before calling `signer.signMessage` (blocking cross-origin challenge relay & session hijacking).
  3. **Crash-safe cell & API parsing (`U3`, `U5`)**: Safe `tryDecodePeriod` & `tryParseBigInt` wrappers prevent white-screen crashes when a malicious on-chain cell carries invalid `periodSince` or untrusted API JSON carries malformed numbers; `fixedPointFrom`/`BigInt` live inside `try/catch` in `handleTopUp`/`handleWithdraw`, `actionBusy` prevents double-click races, and `lastPaymentTxHash` is regex-checked (`/^0x[0-9a-fA-F]{64}$/`) before building explorer links.
  4. **Cell top-up warning for `owner_lock` & CKB/xUDT 0-cell deadlock (`U4`)**: Checks the plain CKB balance at the `OmniLock 0x12` address (not just the wallet's total balance `[run: week-4/report.md:39-40]`) and runs a pre-sign CKB/xUDT deadlock `buildOnly` dry-run check before broadcasting.
  5. **`topUp` / `partialWithdraw` timing warning (`Bt - Bp > G`)**: Computes the distance from the last payment block `Bp` to `tip`; if `tip - Bp > G`, clearly shows the exact `tip - Bp - G` access-gap blocks and recommends topping up right after the next collection `[source: Roadmap §2.3 #18]`.
  6. **6-stage sync stepper & Provider dashboard**: Reads `block_number` directly from raw JSON-RPC `get_cells` for period countdowns, drives a 6-stage progress stepper (`Idle → Building → Signing → Pending → Committed → Indexer Synced`) before enabling `GET /premium`, and renders a Provider dashboard listing active/due/depleted vaults and asset totals.

---

## 6. Threat Model & Security Matrix

### 6.1 Comprehensive Threat Matrix

#### A. On-chain Attack Vectors (L1)

| ID | Attack vector | Attacker | Mitigation | Residual risk / Limit | Verification test |
|---|---|---|---|---|---|
| **T-01** | Collecting early or using a wrong `since` flag (bit 56 set, absolute, metric `11`/epoch/timestamp, `period = 0`), or configuring `amount = 0` to keep rotating the vault outpoint | Malicious Keeper | `check_since` checks `flags_is_valid()`, `is_relative()`, `LockValue::BlockNumber(v)` with `v > 0`, `s.flags() == p.flags()`, `input_since >= period_since` (Decision 2); rejects `amount == 0` (`ZeroAmount`) in both `collect` and `close`; the node runs `SinceVerifier` | `ckb-testtool` does not run `SinceVerifier` → compensated by devnet E2E | `vault-core` tests + `ckb-testtool` raw `u64` + devnet `s1` |
| **T-02** | Placing an old, matured cell at `Inputs[0]` and the new vault at `Inputs[1]` to bypass the time lock | Malicious Keeper | Always call `load_input_since(0, Source::GroupInput)` and `load_cell_capacity(0, Source::GroupInput)` (Decisions 2, 4, 10) | None remaining | `ckb-testtool`: vault at `Inputs[1]` + manual syscall mutation `GroupInput → Input` |
| **T-03** | Merging multiple vaults (same group, different group, different `hash_type`, or an old + new deployment) to share one payout or one `close` refund | Malicious Keeper / Closer | Non-owner mode requires exactly 1 input and `<= 1` output carrying `code_hash ∈ VAULT_CODES` across the whole tx (Decision 3; `PREVIOUS_DEPLOY_DATA_HASHES` injected fail-closed via `build.rs`), **paired with Decision 8 (`enable_type_id = false`, `output[0].type === null`)** so a single code cell cannot be referenced under both `type_hash` (`Type`) and `data_hash` (`Data2`) (closing red-team finding `[M-1]`) | Cannot block scripts of an *external project* that also count by `provider_lock_hash` → the Provider must use a dedicated receiving lock for Autopay; deploying with `--type-id` re-opens `[M-1]` on `close` so production code cells MUST have `type === null` | `ckb-testtool`: multi-vault collect/close, cross-deploy `v1+v2` (`M4`), cross-`hash_type` (`Data1`/`Data2`/`Type`), mixed owner+collect + RPC verification `output[0].type === null` |
| **T-04** | Attaching a malicious (`output-only`) Type Script to the successor, the CKB payout, or the `close` refund to permanently lock the cell | Malicious Keeper / Closer | CKB collect/close require `type == None` on the successor, payout and refund; xUDT requires exactly `type == T` (or `type == None` for the CKB refund in `close`) (Decisions 4, 10, 11) | None remaining (the corresponding vulnerability was demonstrated on CadencePay v3 `[run]`) | `ckb-testtool`: payout/successor/refund carrying a foreign type (`output-only` fixture + `M5`) |
| **T-05** | Attaching >=1 byte of junk data to a CKB payout/refund (hidden from CCC `[0, 1]`) or >16B of junk data to an xUDT payout/refund (hidden from the Keeper's `[16, 17]` filter) | Malicious Keeper / Closer | CKB requires `data_len == 0` (1-byte probe) on the vault input, successor, payout and refund; plain xUDT requires **exactly 16 bytes** (`Ok(16)`) on the vault `collect`, successor, payout `T` and refund `T` (while input netting still counts every `T` input `>= 16B`) (Decisions 4, 10, 11) | xUDT extension scripts that need `XudtData` >16B are out of MVP scope | `ckb-testtool` + `vault-core` (`BadInputData`, `SuccessorTail`, `Underpaid`, `RefundMissing`, `M6`) |
| **T-06** | Reusing an existing Provider cell as a fake payout (recycling attack), including a `T` cell with `> 16B` of data | Malicious Keeper | Netting: `sum(provider_outputs) - sum(provider_inputs) >= amount` for both CKB and xUDT `T`; on the xUDT input side every `T` cell with `len >= 16` is counted (`Ok(16) \| LengthNotEnough`) so Provider inputs are never undercounted (Decisions 4, 10) | In CKB mode, the Keeper must not pay fees from the Provider's cells (Decision 7) | `ckb-testtool`: provider recycling of CKB & xUDT (including 17B and 16B+17B `T` inputs) + fee from a provider cell (`Underpaid`, `M7`, `M8`) |
| **T-07** | Burning xUDT tokens on the successor or payout (xUDT RFC 0025/0052 allows burning) | Malicious Keeper | The lock checks exactly `succ_tokens == in_tokens - amount`, `succ_cap == in_cap`, `out_data.len() == 16`, and `net_provider_tokens >= amount` (Decision 10) | None remaining | `ckb-testtool` real-`xudt` suite (`attacks_udt.rs`: 23 tests) |
| **T-08** | Causing a CKB-VM heap OOM with oversized vault `lock.args`, a foreign cell carrying large `lock.args`, or oversized xUDT/CKB cell data | Malicious Keeper | **True 0-byte heap allocation** across the entire Lock Script: `syscalls::load_script(&mut [0u8; 141], 0)` + `decode_vault_script_141` + pre-length check before `VaultConfigReader::new_unchecked` (linker dead-strips `alloc`/`buddy_alloc` completely, 14,312B stripped ELF), stack `[u8; 48]` `code_hash` read (`LengthNotEnough(n) if n >= 53`, verifying `header[0..4] == n` and `off0/off1/off2 == 16/48/49`), 32B `load_cell_type_hash`, 1B/16B stack `load_cell_data`, explicit `for i in 0..` loops (never `QueryIter`) | None remaining on the Lock Script execution path | `ckb-testtool` (`attacks_overflow_and_dos.rs`): 500 KB `lock.args` + 256 KB `cell_data` O(1) cycles (**41,063** CKB collect / **71,954** xUDT collect / **49,965** xUDT close) + `llvm-nm` 0 `alloc`/`buddy_alloc` symbols |
| **T-09** | Integer overflow when adding capacity/tokens, or when subtracting `input_cap - amount` with `amount > u64::MAX` | Misconfiguring party / Attacker | `u128::checked_add` and `u128::checked_sub` on every balance computation | None remaining | `vault-core` + `ckb-testtool` (`attacks_overflow_and_dos.rs`: `Error::Overflow (22)` on `provider_out_tokens`, `provider_in_tokens`, `owner_refund_tokens`) |
| **T-10** | Mixing in a CKB vault carrying non-empty data (or `cap < occ + amount` in `ckb-testtool`) so that `collect` and `close` overlap | Faulty vault creator | `check_collect_ckb` requires `input_data_empty == true` (`BadInputData`) **and** `input_cap.saturating_sub(occupied) >= amount` (`BadSuccessor`), mathematically and absolutely excluding `close` | Malformed-data vaults (`!input_data_empty` in CKB or `>16B` in xUDT) with `free_balance >= amount` are Owner-only (`cancel`/`rescue`); only depleted malformed-data vaults (`free_balance < amount`) can be closed permissionlessly | `vault-core` + `ckb-testtool` (`misconfigured.rs`: depleted/sufficient malformed CKB & xUDT + owner cancel) |
| **T-11** | Closing early (`close`) right after the last collection to destroy the vault before the Owner can top up | Malicious Closer | `close` requires `check_since` (a full one-period grace) and refunds 100% to `owner_lock_hash` (Decision 11) | If the Owner does not top up during the entire period after the last collection, the vault can be closed (by design) | `vault-core` + `ckb-testtool` (`attacks_close.rs`: 24 tests) + devnet `Immature` |
| **T-12** | Using an `owner_lock` or `provider_lock` that needs no signature (ACP RFC 0026, OmniLock flag `0x02`/`0x01`, auth `0xFC`) | Attacker | Strict allowlist in the SDK for `owner_lock` (`Secp256k1Blake160` 20B and `OmniLock 0x12` flag `0x00` 22B) and ACP banned for `provider_lock` (Decision 5) | **L1 limit**: the Lock only sees a 32B hash, so it cannot block a hand-made vault created outside the SDK with a weak `owner_lock` | SDK unit tests reject ACP, OmniLock flag ≠ 0, auth `0xFC`/`0x01` |
| **T-13** | A token-spoofing vault (a fake `T` whose type rejects every spend) to trap the Keeper's 142–148 CKB payout | Owner / Attacker | The Provider specifies exactly 1 token `T` (the whole script); the Keeper uses `filter.script = T` + client-side `type.eq(T)` (Decision 10) | **L1 limit**: the Lock does not check the xUDT `code_hash`; protection lives in the Keeper/SDK/Provider | `r1-token-filter.cjs` + Jest devnet test skipping `T36` & fake tokens |
| **T-14** | The Owner hits a 0-cell deadlock at `owner_lock`, or **burns surplus xUDT tokens** during `createVault`/`topUp`/`cancel` | Wallet / SDK bug | The SDK filters plain-CKB auth cells (`scriptLenRange: [0,1]`, `outputDataLenRange: [0,1]`), **explicitly creates the UDT change output** after `completeInputsByUdt` in `createVault`/`topUp` and an output returning all tokens in `cancel`, uses `completeFeeChangeToLock(signer, ownerLock, rate)`, and warns before spending the last cell (Decision 5) | An Owner who spends every cell outside the SDK still has to deposit `>= 61/63 CKB` into `owner_lock` to `cancel`/`rescue` | SDK tests for plain-CKB auth selection, xUDT change conservation in `createVault`/`topUp`/`cancel` |

#### B. Off-chain Attack Vectors (Demo API 402, Keeper, Economics & Operations)

| ID | Attack vector | Attacker | Mitigation | Residual risk / Limit | Verification test |
|---|---|---|---|---|---|
| **T-15** | Topping up every `period - 1` blocks to reset the `since` clock and use the service for free | Cheating Subscriber | Grant access based on a **committed payment** within `(effectiveTip - (N+G), effectiveTip]`, not on the existence of a vault (Decision 9) | An honest Owner who tops up when `Bt - Bp > G` will lose access temporarily → UI/SDK warns | `demo-api` test: top-up does not extend access |
| **T-16** | Sybil `cancel vault_A + create vault_B` paying exactly `1 × amount` to unlock access for both A and B | Sybil Subscriber | Decision 9: require exactly 1 vault output belonging to the caller and `0` or `1` vault inputs matching the same caller | None remaining | `r5-offchain-checks.cjs` + `demo-api` test |
| **T-17** | Phishing a signature over a bare nonce from a malicious site / forging the `Origin`/`Host` header / replaying a nonce in parallel | Attacker | The server builds the canonical message itself from the static `DEMO_API_ORIGIN` + `stored.expiresAt`; atomic `get+delete` before any `await`; `Cache-Control: no-store` (Decision 12) | None remaining | `demo-api` tests: wrong origin, forged `Origin`/`Host`, 2 concurrent requests with the same nonce |
| **T-18** | Flooding `GET /premium` to push real users' unexpired nonces out of memory, or sending oversized payloads | DoS Attacker | Sweep expired entries, then return **`429`** if `MAX_ACTIVE_NONCES` is still reached (unexpired nonces are never evicted); request body size limit `<= 4 KB` (Decision 12) | An attacker can cause temporary denial of new requests → recommend adding per-IP rate limiting at the reverse proxy | `demo-api` test: a full nonce store returns `429` and keeps unexpired nonces intact |
| **T-19** | Crashing `demo-api` with a malformed identity/signature or an HMAC token of the wrong length (`timingSafeEqual`) | Attacker | Strict regexes (`CkbSecp256k1` 33B / `EvmPersonal` 20B / sig 65B), `try/catch` wrapping `verifyMessage`, check `a.length === b.length` before `timingSafeEqual`, fail-fast if `DEMO_API_HMAC_SECRET < 32B` | None remaining | `r5-offchain-checks.cjs` + `demo-api` fuzz/negative tests |
| **T-20** | Causing RPC timeouts / RPC amplification on `demo-api` by spamming old history or txs containing hundreds of junk inputs | DoS Attacker | `order: "desc"` + early stop at `blockNumber < minValidBlock` (no `blockRange` on RocksDB) + `MAX_TXS_PER_CHECK` + filter `outputs` first + caps **`MAX_INPUTS_PER_TX`** & **`MAX_RPC_RESOLVES_PER_CHECK`** + bounded LRU body cache | Spamming > `MAX_TXS_PER_CHECK` new txs on the very `offer_vault_lock` within the window costs the spammer L1 fees | `demo-api` tests: early-stop, `MAX_TXS_PER_CHECK`, `MAX_INPUTS_PER_TX`, output-first |
| **T-21** | A shallow reorg invalidating a 0-conf tx, or indexer lag wrongly revoking access | PoW Reorg / Indexer Lag | Use **`client.getTransactionNoCache`** for `status === "committed"` & `blockNumber`; the LRU caches only the **immutable tx body** (`txHash → { outputs, outputsData }`); compute the window from `effectiveTip = min(nodeTip, indexerTip)`; configurable `MIN_CONFIRMATIONS` | With `MIN_CONFIRMATIONS = 0` on the demo, a single request may slip through within a few seconds of a reorg and then be cut off at the very next request | `demo-api` unit tests for reorg fallback & indexer lag |
| **T-22** | A malicious Provider issues an offer with `period = 1` block to drain the vault within seconds | Malicious Provider | The SDK rejects offers `< 100` blocks (except with the devnet flag); the UI clearly displays the block count & number of collections before signing (Decision 12) | The L1 Lock only enforces `period > 0` (not `>= 100`) so devnet can run fast | SDK unit tests + UI checklist |
| **T-23** | An RBF race where the Owner's `cancel` replaces a pending `collect` tx, polluting the Keeper's `ClientCacheMemory` | Owner / Network | The Keeper scans via raw JSON-RPC `get_cells` (which carries `block_number`, bypassing the cache), runs sequentially with 1 in-flight tx, and calls `client.cache.clear()` on error or at the start of an idle poll round (Decision 7) | Up to 1 poll cycle of delay after an RBF | `r5-offchain-checks.cjs` + devnet RBF recovery test |
| **T-24** | The Keeper's 2-signer xUDT merge fails from insufficient fee or a corrupted `feeSigner` signature, or gets stuck when the Provider has 0 `T` cells | Operational error | Call `providerSigner.prepareTransaction` before `completeFeeBy(feeSigner)`; filter for clean 16B `T` cells; automatically fall back to creating a new `T` cell with the fee key (Decision 7) | The fallback temporarily costs `142/146/148 CKB` from the fee key (the funds still belong to the Provider); W11 Keeper enforces a per-cycle `FEE_PRIVKEY` budget cap against depleted-vault `close` / fallback spam | `r5-offchain-checks.cjs` + devnet 2-signer & 0-cell fallback test |
| **T-25** | The Provider's service / Keeper dies completely — users are stuck with locked funds | Operational incident | An independent `rescue` CLI that submits directly to a public CKB RPC or a personal node (Decision 6) | Requires at least 1 plain CKB cell at `owner_lock` | `rescue` acceptance test with the Keeper off |

### 6.2 Summary of Known Limits

Every inherent limit of the design is disclosed openly (included verbatim in the README's *Known Limits* section):
1. **Subscriber-side queries**: Because `provider_lock_hash` leads `args`, the Subscriber view scans by `code_hash` prefix and then filters client-side (S2); this is not optimal if the network-wide vault count is very large.
2. **Relative clock & top-ups**: The relative `since` restarts after every late collection or top-up/partial withdrawal; a top-up made more than `G` blocks after the most recent payment interrupts access for `Bt - Bp - G` blocks.
3. **Block metric & plain xUDT (16B) only**: No support for epoch/timestamp metrics, and no support for xUDT extension scripts that require `XudtData` >16B on payout/vault `collect`.
4. **No config check at creation time on L1**: The Lock Script does not run on outputs, so it cannot prevent a hand-made vault with bad `args` or malformed data (`!input_data_empty` in CKB or `>16B` in xUDT); `collect`/`close` reject bad `period_since` or `amount == 0`, malformed-data vaults with `free_balance >= amount` are Owner-only (`cancel`/`rescue`), and only depleted malformed-data vaults (`free_balance < amount`) can be closed permissionlessly.
5. **Allowlist & 402 limits**: Only `Secp256k1Blake160` (20B) + `CkbSecp256k1` and MetaMask `OmniLock 0x12` flag `0x00` (22B) + `EvmPersonal` are supported.
6. **Owner Mode requires 1 plain CKB cell**: `cancel`, `rescue`, `topUp` need at least 1 live plain CKB cell `>= 61/63 CKB` at `owner_lock`.
7. **`owner_lock` preimage for `close` & 0-token xUDT refund shape**: Preimage resolution is 100% guaranteed for SDK-created vaults; for a hand-made vault created outside the SDK whose `owner_lock` has never appeared on chain, the Keeper will skip it on `close` (the Owner can still `cancel` it themselves). On 0-token xUDT `close`, `counts_for_udt_close_ckb_refund` accepts either clean plain CKB (preferred by SDK/Keeper) or a clean 16B 0-token `T` cell, both spendable by the owner.
8. **Grace period after cancellation**: An Owner who cancels the vault keeps access until the end of block `Bp + N + G - 1` (expiring at `expiresAtBlock = Bp + N + G`, i.e. at most `G` extra blocks after the paid period `N`).
9. **Off-chain token type validation**: The nature of token `T` is protected at the Provider/Keeper/SDK layer, not by the Lock Script.
10. **Provider receiving-address isolation**: The Provider must use a signature-requiring `provider_lock` (not ACP) dedicated to Autopay, to avoid the scenario where a third-party script shares the payout by `lock_hash`. (Note: a self-paying vault with `owner_lock_hash == provider_lock_hash` is safe on L1 because any `owner_lock` input enters Owner Mode, forcing `provider_in == 0` in non-owner `collect`.)
11. **Third-party Keeper economics & `FEE_PRIVKEY` spam budget**: A Keeper that does not hold the Provider's key must front `142/146/148 CKB` for every new payout `T` cell; in W11 the Keeper caps per-cycle `FEE_PRIVKEY` spend on `close` fees and Variant-B fallback cells to mitigate depleted-vault spam.
12. **Immutable (`type === null` mandatory) & no in-place upgrade**: Fixing a Lock bug requires deploying a new immutable `data2` binary compiled with `AUTOPAY_PREV_DEPLOY_HASHES=<old_data_hash>` and Owners migrating on their own. Per red-team finding `[M-1]`, deploying a production code cell with `--type-id` (any Type Script) exposes two `code_hash` aliases (`Type` vs `Data2`) and enables a shared `close`-refund bypass; therefore **`enable_type_id = false` with verified `output[0].type === null` (Decision 8) is a mandatory security invariant of Decision 3**.

---

## 7. Testing, Verification & Operations Strategy

### 7.1 Test Pyramid

| Tier | Tooling | Scope & quantitative goals | Current status |
|---|---|---|---|
| **1. Pure Core Unit & Mutation Tests** | `cargo test` + `cargo-mutants` 27.1.0 on host | `vault-core` (`#![no_std]`): **one dedicated test per condition**, including `decode_vault_script_141` and misconfigured args (`amount == 0`, `period == 0`, unknown metric, reserved bits, `successor_cap < occupied`); target **100% mutants killed (0 missed)** | **PASS (W10–W11)** `[run: E-W10, E-W11]`: **147/147** tests passing; **`90` mutants tested in `77s`: `86` caught, `4` unviable, `0` missed** (100% viable kill rate) |
| **2. On-chain Adversarial Tx Suite** | `ckb-testtool` 1.1.1 + committed `tests/fixtures/{xudt,output-only}` | Happy paths + **≥ 22 CKB attacks** + **≥ 11 xUDT attacks** (including payout/refund >16B & provider input >16B netting) + **≥ 9 `close` attacks** + **misconfigured args** + overflow/DoS/precedence (each test asserts the exact `Error` code); + **manual mutation table M1–M8** for the syscall layer | **PASS (W10–W11)** `[run: E-W10, E-W11]`: **136/136** `ckb-testtool` tests passing (`tests.rs`: 26, `attacks_ckb.rs`: 34, `attacks_udt.rs`: 23, `attacks_close.rs`: 24, `misconfigured.rs`: 14, `attacks_overflow_and_dos.rs`: 15); **M1–M8 `8/8` killed**; CKB collect **41,063** cycles (O(1) with 500 KB args + 256 KB data), xUDT collect **61,508–71,961** cycles |
| **3. Cycle Profiling & Replay** | `dump_tx` + `ckb-debugger` 1.1.2 (`-f`) + `offckb debug --tx-hash` | Replay rejected txs with `ckb-debugger -f`; measure real live cycles of CKB & xUDT `collect`/`cancel`/`close` on Pudge Testnet | **PASS (W10–W11)** `[run: E-W10, E-W11]`: `ckb-debugger -f` replayed 2 attack txs (`11` / `21,728` cycles; `12` / `37,894` cycles); `offckb debug --network testnet` measured CKB `collect` **`38,956`**, CKB `cancel` **`11,386`**, CKB `close` **`27,821`**, xUDT 2-signer merge `collect` **`48,450`** lock + **`18,800`** xUDT, xUDT `cancel` **`11,386`** lock + **`13,529`** xUDT, xUDT 0-token `close` **`28,893`** lock + **`15,926`** `input[0].type` |
| **4. Off-chain Unit & Security Regression Tests (SDK, Keeper, Demo API)** | Node `--test` (`pnpm test`) + `pnpm typecheck` + `next build` | `VaultConfig` 88B codec, fail-closed `owner_lock`/`provider_lock` allowlists (`S2`), plain-CKB auth selection, 0-burn xUDT conservation, `completeFeeChangeToLock`, raw `get_transaction` (`S1`), bounded preimage lookup (`S3`), `autopay-rescue` CLI (`S7`), Keeper `scriptLenRange` + pagination (`K1`), rolling hourly caps & cooldowns (`K2`), synchronous `cycleRunning` mutex (`K3`), timeout `cache.clear()` (`K4`), `CkbSecp256k1` & `EvmPersonal` auth, atomic nonce/`429`/O(1) sweep, `400`/`405`/`413`/`408`/`431` (`D1`–`D5`), Sybil cancel+create, `scanned` before `minConfirmations` (`P1`), boundaries `N + G - 1` / `N + G` | **PASS (W11)** `[run: E-W11]`: **`78/78`** offline unit & security regression tests passing (**`58`** `@autopay/sdk`, **`9`** `@autopay/keeper`, **`11`** `@autopay/demo-api`); all 5 workspace packages build & typecheck with 0 errors (incl. Next.js 16.4.6 `app`); all **24** red-team findings CLOSED |
| **5. Devnet E2E & Chaos/RBF Tests** | Jest (`pnpm test:devnet`) + `tsx scripts/demo.ts` (`pnpm demo`) on ephemeral CKB `0.208.0` | Full CKB & xUDT lifecycle (`issueXudtToken`), real `Immature`, sequential 2-vault collect, real on-chain RBF `rejected` (`< 2s` `S1`) → `cache.clear()`, `topUp` clock reset + `demo-api` non-extension, xUDT fallback → 2-signer merge skipping `T40`/fake → 0-burn `cancel` → `close` `Immature` + 0-token plain-CKB refund, standalone `autopay-rescue` CLI subprocess, dual `CkbSecp256k1` + MetaMask `OmniLock 0x12` `EvmPersonal` 402 flow | **PASS (W11)** `[run: E-W11]`: **`7/7`** real CKB `0.208.0` devnet E2E tests passing (`179.1s`, `pnpm test:devnet`) + **`pnpm demo` PASS (`exit 0`)** |
| **6. Testnet Live Proof** | Pudge Testnet (`offckb deploy` `data2`, `https://testnet.ckbapp.dev/`) | Public tx-hash evidence for deploy, create, live `demo-api` 402, collect (CKB + 2-signer xUDT merge), cancel (0 burn), and permissionless `close` (CKB + 0-token xUDT plain-CKB refund) + `offckb debug` + `VERIFY.md` | **PASS — W10–W11 CKB & 18-Decimal xUDT LIVE** `[run: E-W10, E-W11]`: immutable `data2` deploy (`output[0].type === null`) + all **14** W11 live Pudge Testnet txs (1 fee funding + 6 CKB + 7 xUDT `20 × 10^18`) + live `demo-api` (`402 → 200` + Bearer `200`) + 6 `offckb debug` profiles verified; `VERIFY.md` & video walkthrough planned for W12 |

### 7.2 Traceability Matrix

| Decision / Threat | Applicable component | Verification evidence | Required test cases |
|---|---|---|---|
| **Decision 0** (xUDT + Close in the core) | Whole system | `[source: Roadmap §2.4, §3]` `[run: cadencepay-probe/, xudt-vault/, E-W10, E-W11]` | Devnet E2E (`7/7`) + Live Pudge Testnet E2E for both CKB & 18-decimal xUDT (`E-W11`) |
| **Decision 1** (`VaultConfig` 88B, `Uint128`) | `vault.mol`, Lock, SDK | `[run: s6-molecule-nostd/, s23.cjs, E-W10, E-W11]` | `layout` 88B, `20e18`, `decode_vault_script_141`, prefix search `s23`, live Pudge Testnet `20 × 10^18` xUDT vaults |
| **Decision 2 / T-01, T-02** (`check_since` block > 0, `ZeroAmount`, `GroupInput`) | `vault-core`, Lock | `[source: RFC 0017, ckb-std since.rs]` `[run: s1.cjs, s1c.cjs, E-W10, E-W11]` | Unit tests + `ZeroAmount` + `cargo mutants` 100% + `Inputs[1]` test + M1/M2 killed + devnet E2E 1/4/5 `Immature` |
| **Decision 3 / T-03, T-08** (1 vault input & `<= 1` vault output across the whole tx, stack `[u8; 48]`, `build.rs`, `type === null`) | Lock (syscall), `build.rs`, Deployment | `[source: RFC 0022, ckb-gen-types]` `[run: CCC Script.toBytes(), E-W10]` | Multi-vault tests + cross-deploy `v1+v2` (`M4`) + cross-`hash_type` + owner batch-cancel + 500 KB args/256 KB data O(1) + RPC `output[0].type === null` (`[M-1]`) |
| **Decision 4 / T-04, T-05, T-06, T-10** (CKB collect, empty type/data, `occupied`, netting) | `vault-core`, Lock | `[source: RFC 0022, CCC client.ts:953]` `[run: cadencepay-probe/, E-W10, E-W11]` | 34 CKB attack tests (`Underpaid`, `BadSuccessor`, `BadInputData`, `M5`, `M6`, `M7`) + live Pudge Testnet CKB `collect` (`38,956` cycles) |
| **Decision 5 / T-12, T-14** (Owner mode, fail-closed `owner_lock` & `provider_lock` allowlists, plain-CKB auth, 0-burn UDT change & cancel, `completeFeeChangeToLock`) | Lock, SDK, UI | `[source: RFC 0026, RFC 0042, CCC signerEvm.ts, signerCkbPublicKey.ts, transaction.ts:2306-2677]` `[run: week-4/report.md, E-W10, E-W11]` | Lock Owner Mode (`M3`) + `@autopay/sdk` 58/58 tests (`S2`, `S5`, plain-CKB auth, 0-burn UDT conservation) + Devnet E2E + live Pudge Testnet CKB & xUDT `cancel` (`11,386` cycles, 0 burn) |
| **Decision 6 / T-25** (independent `autopay-rescue` CLI) | SDK / CLI | `[source: FiberPass review]` `[run: E-W11]` | `rescue-cli.test.mjs` (`S7`: `getCellLive`, `--privkey` argv refusal) + Devnet E2E 6 subprocess while Keeper is stopped |
| **Decision 7 / T-06, T-23, T-24** (Min amount, dedicated fee key, raw `get_cells`, raw `get_transaction` `S1`, `cycleRunning` mutex `K3`, `cache.clear()` `K4`, `scriptLenRange` + paginated 2-signer merge `K1`, rolling caps `K2`) | SDK, Keeper | `[source: CCC transaction.ts:2509, transformers.ts:285-306, ckb-jsonrpc-types indexer.rs:17-28]` `[run: r5-offchain-checks.cjs, race.cjs, E-W10, E-W11]` | `M7` + `@autopay/keeper` 9/9 (`K1`–`K4`) + Devnet E2E 2/3/5 (live RBF `< 2s`, 2-signer merge & fallback) + live Pudge Testnet 2-signer xUDT merge (`0` new CKB) |
| **Decision 8** (Immutable `data2`, no Type ID — required by Decision 3 `[M-1]`) | Deployment | `[source: RFC 0051, docs.nervos.org script-upgrade-workflow, iCKB]` `[run: E-W10, E-W11]` | Verify `deployment.toml` (`enable_type_id = false`), `scripts.json` (`hashType: "data2"`, `depType: "code"`), and RPC `output[0].type === null` |
| **Decision 9 / T-15, T-16, T-20, T-21** (402 by paid period, anti-Sybil, `desc` early-stop, `scanned` before `minConfirmations` `P1`, `getTransactionNoCache`, `effectiveTip`, input caps, `get_indexer_tip`) | Demo API, SDK, UI | `[source: ckb indexer/service.rs:473-545, CCC client.ts:175,758-875,1060-1181]` `[run: r5-offchain-checks.cjs, E-W11]` | `@autopay/demo-api` 11/11 (`P1`, Sybil cancel+create, top-up & post-cancel, caps, lag/reorg) + Devnet E2E 4/7 + live Pudge Testnet `demo-api` CKB & xUDT `200 OK` |
| **Decision 10 / T-05, T-07, T-08, T-13** (xUDT collect, 0-heap 16B exact outputs, `>= 16B` input netting, `type.eq(T)`) | Lock, `vault-core`, Keeper, SDK | `[source: RFC 0052, RFC 0025, ckb-std high_level.rs:302,485]` `[run: xudt-vault/, r1-token-filter.cjs, E-W10, E-W11]` | 23 real-`xudt` attack tests (`M8`, `Overflow`) + Devnet E2E 5 (`T40`/fake skip) + live Pudge Testnet `20 × 10^18` xUDT 2-signer merge (`48,450` lock / `18,800` xUDT cycles) |
| **Decision 11 / T-11** (Permissionless `close`, 1-period grace, 0-token plain CKB, 16B `T` refund, bounded `owner_lock` preimage `S3`) | `vault-core`, Lock, Keeper, SDK | `[source: CadencePay end()]` `[run: vault-core-mutants, xudt-vault/, r5-offchain-checks.cjs, E-W10, E-W11]` | 24 close attack tests + SDK `S3` bounds + Devnet E2E 5 `close` `Immature` & 0-token refund + live Pudge Testnet CKB `close` (`27,821` cycles) & xUDT 0-token `close` (`28,893` cycles) |
| **Decision 12 / T-17, T-18, T-19, T-22** (Offer min 100b `U1`, anti-relay `U2`, crash-safe UI `U3`, `DEMO_API_ORIGIN`, CR/LF ban `S4`, CORS preflight, atomic nonce/`429`/O(1) sweep, `400`/`405`/`413`/`408`/`431` `D1`–`D5`, `EvmPersonal`/`CkbSecp256k1`, HMAC, `no-store`) | Demo API, SDK, UI | `[source: Owl Pilot, CCC signer/index.ts, secp256k1Signing.ts, evm/verify.ts]` `[run: r5-offchain-checks.cjs, E-W11]` | `@autopay/demo-api` 11/11 + `@autopay/sdk` 58/58 + Devnet E2E 7 (`CkbSecp256k1` & MetaMask `OmniLock 0x12` `EvmPersonal` 402 flow → expiry) + red-team re-verification (24/24 CLOSED) |

### 7.3 CI/CD & Testnet / Mainnet Readiness Checklist

**CI/CD (GitHub Actions — aligned with `ckb-script-templates` `[source]`):**
- Pin Rust `1.95.0` in `rust-toolchain.toml`, install target `riscv64imac-unknown-none-elf` + `clang 18+`.
- The pipeline must be green on every PR:
  1. `moleculec` schema drift check (compare the generated file with the committed one).
  2. `cargo test` + `cargo clippy -- -D warnings` + `cargo fmt --check` for `vault-core` and `tests`.
  3. `cargo mutants` on `vault-core` (fail if `missed > 0`).
  4. `make build` the RISC-V release binary (`-C target-feature=+zba,+zbb,+zbc,+zbs -C passes=lower-atomic`) + run the entire `ckb-testtool` suite.
  5. `pnpm test` + `pnpm typecheck` for `packages/sdk`, `keeper`, `demo-api`, `app`.
- Enable Dependabot (learned from Trickle `[source]`).

**Testnet Readiness Checklist (W10–W12):**
- [ ] Confirm Decision 0 with Neon before 2026-12-13.
- [x] `vault-core` has 0 surviving mutants (`90` tested: `86` caught, `4` unviable, `0` missed); the syscall layer completes the manual mutation table M1–M8 (`8/8` killed); all `136` `ckb-testtool` tests (including 96+ adversarial/misconfigured/overflow/DoS tests) and `147` `vault-core` unit tests are green (`283/283` total `[run: E-W10, E-W11]`).
- [x] Fund the deployer, isolated `feeSigner` (`500 CKB`, tx `0x63132bb4…c43c896`), and test accounts on Pudge Testnet, and issue an 18-decimal test xUDT (`200 × 10^18`, tx `0x81760d5c…d47e299a`, `typeHash = 0x0e29324b…3736c145` `[run: E-W11]`; MetaMask `OmniLock 0x12` interactive browser walkthrough remaining for W12 demo video).
- [x] Deploy the Lock binary to Pudge Testnet with `offckb deploy --network testnet` (**without** `--type-id`), confirm `enable_type_id = false`, `output[0].type === null`, `hashType: "data2"`, `depType: "code"` (`codeHash = 0xdb1bfe43…1c4511e`, deploy tx `0xab0f1d37…c240813b` block `23332813` `[run: E-W10, E-W11]`).
- [ ] Record all tx hashes in `VERIFY.md` (deploy, create/collect/cancel/close for both CKB & xUDT) + finalize 3–5 min demo video *(W11 complete: all 14 live Pudge Testnet CKB + 18-decimal xUDT tx hashes and all 6 `offckb debug --network testnet` cycle profiles verified and recorded in `capstone/week-11/report.md` & `README.md` `[run: E-W11]`; `VERIFY.md` & demo video remaining for W12)*.
- [x] Implement & verify fail-fast `DEMO_API_ORIGIN`, `DEMO_API_CORS_ORIGINS`, `DEMO_API_HMAC_SECRET` ≥ 32B, `G`, `MAX_ACTIVE_NONCES`, `MAX_TXS_PER_CHECK`, `MAX_INPUTS_PER_TX`, `MAX_RPC_RESOLVES_PER_CHECK`, and separate `FEE_PRIVKEY` ≠ `PROVIDER_PRIVKEY` (using a strict allowlisted non-ACP `provider_lock` dedicated to Autopay `[run: E-W11]`).

**Additional Pre-Mainnet Checklist (Post-Capstone):**
- [ ] Independent security audit (external audit) of the entire Lock Script & `vault-core`.
- [ ] Raise `MIN_CONFIRMATIONS` (e.g. `6–24` blocks) on `demo-api` to match the real economic value.
- [ ] Move the Keeper key to an HSM/KMS or a hot wallet with a capped auto-funding limit, and add reverse-proxy rate limiting + Prometheus/Grafana alerts for the fee-key balance and indexer lag.
- [ ] Ensure `xUDT` points to the correct Mainnet deployment (`hashType: "data1"`, `0x50bd8d66...8a1b95` `[source: CCC clientPublicMainnet.advanced.ts:140-156]`).

---

## 8. Source Lookup & Verified Evidence Tables

### 8.1 Primary Source Catalog (`[source]`)

| Code | Primary source | Verified content |
|---|---|---|
| **S-RFC17** | [RFC 0017: Transaction Valid Since](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0017-tx-valid-since/0017-tx-valid-since.md) | `since` bit layout (bit 63 relative, bits 62–61 metric, bits 60–56 reserved = 0); the relative anchor is the block that committed the input |
| **S-RFC22** | [RFC 0022: Transaction Structure](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0022-transaction-structure/0022-transaction-structure.md) | Lock runs only for inputs, Type runs for both inputs/outputs, script groups, capacity formula |
| **S-RFC25** | [RFC 0025: Simple UDT](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0025-simple-udt/0025-simple-udt.md) | Rule 4: `sum(inputs) >= sum(outputs)` (allows burning tokens) |
| **S-RFC26** | [RFC 0026: Anyone-Can-Pay Lock](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0026-anyone-can-pay/0026-anyone-can-pay.md) | Signature-free unlock when returning `>=` CKB/UDT (rules 2.e–2.g) |
| **S-RFC28** | [RFC 0028: Change Since Relative Timestamp](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0028-change-since-relative-timestamp/0028-change-since-relative-timestamp.md) | The relative timestamp anchor is the header of the commit block |
| **S-RFC42** | [RFC 0042: Omnilock](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0042-omnilock/0042-omnilock.md) | Structure `<21B auth> <omnilock_args>`, auth flags `0x00`/`0x01`/`0x12`/`0xFC`, mode flags Admin `0x01`/ACP `0x02`/TimeLock `0x04`/Supply `0x08` |
| **S-RFC51** | [RFC 0051: CKB Edition Meepo (2024)](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0051-ckb-meepo-2024/0051-ckb-meepo-2024.md) | Mapping `data`→VM0, `data1`→VM1, `data2`/`type`→VM2; testnet/mainnet activation schedule |
| **S-RFC52** | [RFC 0052: Extensible UDT (xUDT)](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0052-extensible-udt/0052-extensible-udt.md) | First 16B `u128` LE + optional `XudtData`, extension scripts, owner mode, immutable zero-lock deployment |
| **S-CKB** | `ckb-verification` 1.2.1 (`SinceVerifier::verify`), `ckb-script` 1.2.1 (`verify_env.rs`), `ckb/util/indexer/src/service.rs:473-545`, `ckb-jsonrpc-types` 1.2.1 (`indexer.rs:17-28,93-128,183,244-249`), `ckb-types` 1.1.4 (`core/cell.rs:158-160`), `ckb-gen-types` 1.1.2 (`blockchain.rs:6643-6648`) | `InvalidSince`/`Immature`, `ProposalWindow(2, 10)`, `IndexerCell.block_number`, RocksDB `block_range` iteration `continue`, half-open `IndexerRange` `[start, end)`, `filter.script` prefix match, Molecule table offsets of `Script` |
| **S-STD** | `/opt/cargo/registry/.../ckb-std-1.1.0/src/since.rs:8-137`, `high_level.rs:242-312,443-489,568-570` | `flags_is_valid`, `is_relative`, `extract_lock_value` (`value * 1000`), `partial_cmp` ignoring reserved bits, `load_cell_type_hash` into 32B stack, `load_cell_data` OOM warning, `QueryIter::next` panic on `LengthNotEnough` |
| **S-TEST** | `ckb-testtool` 1.1.1 (`context.rs:127-165,271-324,433-455`) | `build_script` defaults to `ScriptHashType::Type` (use `build_script_with_hash_type(..., Data2, ...)` for data hash); `verify_tx` runs only `OutputsDataVerifier` + scripts at tip `number(0)`, skipping `SinceVerifier` & `CapacityVerifier` |
| **S-CCC** | `week-4/src/ccc-next-app/node_modules/@ckb-ccc/core/src/`: `client/client.ts:175,498-628,758-879,947-957,1060-1181`, `client/jsonRpc/transformers.ts:285-306`, `ckb/transaction.ts:2250-2364,2509-2677`, `signer/signer/index.ts:106-150`, `signer/evm/signerEvm.ts:51-147`, `signer/evm/verify.ts:7-19`, `signer/ckb/signerCkbPublicKey.ts:47-92`, `signer/ckb/secp256k1Signing.ts:36-94`, `client/clientPublicTestnet.advanced.ts:32-330`, `client/clientPublicMainnet.advanced.ts:32-330` | `getTip`, `ClientCacheMemory`, `findCells`/`findCellsOnChain` (drops `block_number`), `findTransactions`, `getTransaction` cache fallback vs `getTransactionNoCache`, `waitTransaction`, `completeInputsByUdt` (does not create UDT change), `completeFeeChangeToLock`, `SignerEvm` (`0x12`, `0x01`, `PWLock`), `SignerCkbPublicKey`, `verifyMessage`, and the testnet/mainnet `KnownScript` hashes |
| **S-DOCS** | [docs.nervos.org Capacity](https://docs.nervos.org/docs/tech-explanation/capacity), [Type ID](https://docs.nervos.org/docs/script/type-id), [Upgrade Scripts](https://docs.nervos.org/docs/script/script-upgrade-workflow), [ckb-script-templates rust.yml](https://github.com/nervosnetwork/ckb-script-templates/blob/main/.github/workflows/rust.yml) | Capacity formula, Type ID freeze policy, Rust 1.95.0 + clang 18+ CI configuration |
| **S-REPO** | `docs/Capstone Roadmap.en.md`, `docs/CKBuilder Syllabus.md`, `docs/CKB Builder Handbook.md`, `week-4/src/xudt/lib.ts`, `week-4/report.md`, `week-5/src/simple-lock/deployment/system-scripts.json`, `week-6/src/ckb-udt/contracts/simple-udt/src/main.rs` | Capstone requirements, devnet system scripts, `issueToken` 36B xUDT args & UDT change pattern (`lib.ts:97-111`), `checked_add` pattern, MetaMask OmniLock `0x12` experiment |
| **S-PRIOR** | CadencePay (`Linnnetteseven/ckbuilders` `8cd6705`), CapKey (`TeeYml/capkey`), FiberPass (`buidlLabs3/fiberpassbackend`), ServiceSeal (`DegenerateAlchemist/service-seal`), Clasp (`Enoch208/Clasp`), Trickle (`LusoCryptoLabs/trickle`), CKAutomata (`Hallab7/ckb-automata`), Owl Pilot (`Birdmannn/owl`), iCKB Audit (`Talk #10225`) | Feature comparison, security lessons & community/Spark feedback |

### 8.2 Execution Evidence Catalog (`[run]`)

| Code | Command / Script executed | Verified observed result |
|---|---|---|
| **E-S1** | `node docs/capstone-spikes/s1.cjs` & `s1c.cjs` (isolated chain `ckb 0.208.0`) | `Immature(Inputs[0])` for `tip - base = 0..6`, ACCEPTED at `tip - base = 7`, committed at `base + 10`; bit 56 and metric `0b11` return `InvalidSince(Inputs[0])` |
| **E-S23** | `node docs/capstone-spikes/s23.cjs` | Prefix search by `provider` (limit=2 paging) returns exactly 2/3 vaults; `findCellsByLock` (exact) returns 0; the Keeper-paid collect succeeds (`depType: "code"`) |
| **E-RACE** | `node docs/capstone-spikes/race.cjs` | A spent outpoint returns `Unknown(OutPoint(...))`; a conflicting tx with the same fee returns `PoolRejectedRBF ... expect it to >= 1000364`; a higher fee replaces it successfully |
| **E-S6** | `moleculec --language rust --schema-file vault.mol > src/generated.rs && cargo test && cargo build --release --target riscv64imac-unknown-none-elf` (reproduced 2026-12-08 in scratch) | `VaultConfigReader::TOTAL_SIZE = 88`, `test t::layout ... ok`, RISC-V release build succeeds with `20 × 10^18` |
| **E-MUT** | `cargo test && cargo mutants` on `vault-core-mutants/` 39 tests (reproduced 2026-12-08 in scratch) | **`39 passed; 0 failed`**; **`30 mutants tested in 17s: 30 caught (0 missed)`** |
| **E-CAD** | `docs/capstone-spikes/cadencepay-probe/` on CadencePay v3 (`8cd6705`) | 46 upstream tests green + the probe confirms a payout carrying `output-only` is accepted (`ACCEPTED`) and cannot be spent (`error code 66`) |
| **E-XUDT** | `xudt-vault/` + `xudt-vault/lock/` with the devnet xUDT binary (`sha256 e9b92e57…8239349`, 33,696B; reproduced 2026-12-08 in scratch with Rust 1.100.0 + Clang 18.1.3) | `6 passed; 0 failed`: the real xUDT accepts a burn (1000→900+50, 21,752 cycles) & a 0-token close to plain CKB (20,648 cycles), and rejects a mint (`-52`); `vault-udt-proto` blocks all 8 attacks, reaching **58,372 cycles** (standard split & `Inputs[1]`, 58,636 on Rust 1.98.1) and **66,059 cycles** (merging into the Provider's `T` cell, 66,345 on Rust 1.98.1) |
| **E-R1** | `node docs/capstone-spikes/r1-token-filter.cjs` | `filter.script = T` matches both `T` (32B) and `T36` (36B); adding client-side `type.eq(T)` keeps only `T` |
| **E-R5** | `node docs/capstone-spikes/r5-offchain-checks.cjs` (reproduced 2026-12-08 with `@ckb-ccc/core` 1.24.0) | 6/6 PASS: `ClientCacheMemory` poisoning + `clear()`, `numToHex(-1n)` throws + half-open `[start, tip+1)`, Sybil cancel+create rejected + junk-data payout rejected, `getIndexerTip === undefined` + `timingSafeEqual` throws on wrong length, 2-signer witness raises the min fee `531 → 616` shannons & `addCellDeps` changes `tx.hash()`, `owner_lock` preimage recovery from `createVault` |
| **E-CAP** | Node script with `@ckb-ccc/core` 1.24.0 `CellOutput.occupiedSize` & `Script.toBytes()` (run 2026-12-08) | Occupied: Vault CKB `129`, Vault xUDT 32B/36B `210`/`214`, Secp256k1 `61`/`142`/`146`, OmniLock `0x12` `63`/`144`/`148`; `Script` Molecule offsets `off0=16, off1=48, off2=49`, `hashType`: `data=0, type=1, data1=2, data2=4` |
| **E-ENV** | Verification VM toolchain check (run 2026-12-08) | `node v22.23.5`, `rustc 1.100.0`, `offckb 0.5.0`, `Moleculec 0.9.2`, `ckb-debugger 1.1.2`, `Ubuntu clang 18.1.3`, `@ckb-ccc/core 1.24.0` |
| **E-W9** | Week 9 monorepo build & schema verification (`capstone/src/`, run 2026-12-09) | `rust-toolchain.toml` installed `rustc 1.95.0 (59807616e 2026-04-14)` + `riscv64imac-unknown-none-elf`; `offckb system-scripts -o docs/spikes/system-scripts.json` regenerated `offckb 0.5.0` genesis hashes (`s1.cjs` verified); `make check-schema && make build && make check && make clippy && make fmt-check` and `pnpm build && pnpm typecheck` all pass with zero warnings |
| **E-W10** | Week 10 full on-chain Lock Script, mutation testing, red-team audit, `ckb-debugger` replay & Pudge Testnet `data2` deploy (`capstone/src/`, run 2026-12-09) | **Binary**: stripped `build/release/autopay-vault-lock` = **`14,312` bytes** (SHA-256 `b632dbfa67cbac06e9ee089d4af32061cf534fd77b86a3fbba577c5299ec2d40`, CKB `data_hash` `0xdb1bfe434659ef18b6d923d83b33e6fb59e29b7453403113664fe229b1c4511e`), **0** debug/`alloc`/`buddy_alloc` symbols across `21,921` `.debug` symbols. **Tests**: **`283/283` Rust PASS** (`147` `vault-core` + `136` `ckb-testtool`, O(1) cycles with 500 KB `lock.args` + 256 KB `cell_data`), **`16/16` `@autopay/sdk` PASS**, `make check-schema && make check && make clippy && make fmt-check` 0 warnings. **Mutations**: `cargo-mutants` **`90` tested in `77s`: `86` caught, `4` unviable, `0` missed**; Manual Syscall M1–M8 **`8/8` killed**. **Red-Team**: closed `[L-1]` (`is_ascii_hexdigit`) & `[L-2]` (`NotUnicode` fail-closed) in `build.rs`, verified `[M-1]` (`Type` + `Data2` close bypass requires Decision 8 `output[0].type === null`). **`ckb-debugger -f`**: tx `0xec44edfc…faedad1` (`-i 1 -t input -s lock` → `Run result: 11`, `21,728` cycles) & tx `0xcabeaf8a…db5f6b8` (`-i 0 -t input -s lock` → `Run result: 12`, `37,894` cycles). **Pudge Testnet**: immutable `data2` deploy tx `0xab0f1d378a29a2206c6ec4742f12a588f42d7998426b404c7a2204d5c240813b` (block `23332813`, `enable_type_id = false`, RPC verified `output[0].type === null`, `codeHash = 0xdb1bfe434659ef18b6d923d83b33e6fb59e29b7453403113664fe229b1c4511e`); 3-lock live smoke test `create` `0xbdf332cdd228ea8adf18ba699d66ac3780666c35856bafd745a3659818963211` (block `23332908`) → permissionless `collect` `0x9a73a4570ac1b4b9cd2df02d2448d6bda66fec2ffdd8c825f03d5b397f63a9ec` (block `23332914`, `offckb debug`: **`38,956`** lock cycles / `1,652,718` keeper secp256k1 cycles) → Owner `cancel` `0x408f31fdc99bee1ebccf7510392c2e388328eaf1afa01ccaff1420b890bbf3b2` (block `23332918`, `offckb debug`: **`11,386`** lock cycles / `1,613,130` owner secp256k1 cycles). |
| **E-W11** | Week 11 full off-chain stack (`@autopay/{sdk,keeper,demo-api,app}`, `autopay-rescue`), red-team audit closure, devnet E2E, `pnpm demo` & live Pudge Testnet CKB + 18-decimal xUDT proofs (`capstone/src/`, run 2026-12-09) | **Rust Gate**: `make check-schema && make build && make test && make check && make clippy && make fmt-check` PASS (`283/283`, `14,312` B binary SHA-256 unchanged). **TS CI Gate**: `pnpm install --frozen-lockfile && pnpm build && pnpm typecheck && pnpm test` PASS across all 5 packages (incl. Next.js 16.4.6 `app`), **`78/78` offline tests** (`58` SDK, `9` Keeper, `11` Demo API). **Devnet E2E & Demo**: `pnpm test:devnet` **`7/7` PASS (`179.1s`)** on ephemeral CKB `0.208.0` (incl. live RBF `< 2s` `S1`, xUDT 2-signer merge & `T40`/fake skip, `autopay-rescue` subprocess, MetaMask `OmniLock 0x12` `EvmPersonal` 402 flow) + `pnpm demo` PASS (`exit 0`). **Red-Team Audit**: `0` Critical, `8` High (`U1`–`U3`, `K1`, `K2`/`S3`, `K3`, `S1`/`K4`, `S2`), `6` Medium (`D1`, `D2`, `P1`, `S4`, `S5`, `U4`), `10` Low (`N1`, `D3`–`D6`, `P2`, `S6`, `S7`, `K5`, `U5`) — all **24 findings (26 IDs) CLOSED** & locked by `+12` regression tests. **Live Pudge Testnet (`periodBlocks = 3n`, 3-lock isolation, `feeLock` funded `0x63132bb4…c43c896` block `23337556`)**: CKB Vault A `create` `0xf0976ef8…216c6ebc` (`23337559`, live `demo-api` `402 → 200` `expiresAtBlock = 23337577` + Bearer `200`) → `collect` `0x9a786217…fa560fef5` (`23337565`, `offckb debug`: **`38,956`** lock cycles) → `cancel` `0xca2b8166…3a9bf7e1` (`23337568`, **`11,386`**); CKB Vault B `create` `0xc5f5a296…c76e9a2e` (`23337572`) → `collect` `0xf9878d8b…df06a373` (`23337578`) → permissionless `close` `0xebc820aa…6d160dcc` (`23337585`, **`27,821`**); 18-decimal xUDT (`typeHash = 0x0e29324b…3736c145`, `20 × 10^18 > u64::MAX`) `issueXudtToken` `0x81760d5c…d47e299a` (`23337589`) → Vault C `create` `0xa5410200…84ab7db3` (`23337592`, live `demo-api` `402 → 200` `expiresAtBlock = 23337610` + Bearer `200`) → Variant A 2-signer merge `0x294eeff7…3185f4d8` (`23337598`, `0` new CKB `146 → 146 CKB`, **`48,450`** lock / **`18,800`** xUDT cycles) → 0-burn `cancel` `0x879cefb0…b33231e6` (`23337601`, **`11,386`** lock / **`13,529`** xUDT); Vault D `create` `0x2b104fe4…1912ade2` (`23337605`) → merge `0xd2642ba9…2f6ed02a` (`23337612`) → 0-token plain-CKB `close` `0x5cd04439…a398bcad` (`23337619`, **`28,893`** lock / **`15,926`** `input[0].type`). **Hygiene/Secrets**: `0` matches for `$OFFCKB_PRIVATE_KEY` across `447` repo files, `0` stray temp/env artifacts. |
