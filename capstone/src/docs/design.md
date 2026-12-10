# CKB Autopay Vault — Architecture & Security Design

> Companion specification to [Capstone System Design.en.md](../Capstone%20System%20Design.en.md) and [Capstone Roadmap.en.md](../Capstone%20Roadmap.en.md).  
> Every platform claim rests on primary sources (`[source]`) or local verification runs (`[run]` in [spikes/README.md](spikes/README.md)).

---

## 1. Decision 0 Status & Scope

- **Decision 0 (taken 2026-12-06):** Continue building **CKB Autopay Vault** with **xUDT in the core** (Decision 10), **permissionless `close`** with a 1-period grace window (Decision 11), **HTTP 402 `demo-api`** (Decisions 9 & 12), **Keeper**, **SDK + standalone `rescue` CLI** (Decisions 5–7), and the **Next.js Web UI**.
- **Mentor Confirmation Checkpoint (due 2026-12-13, W7 report):** Confirm Decision 0 with Neon — specifically confirming both the core scope (xUDT + close + HTTP 402 demo) and the W10/W11 cut rule (if the schedule slips, drop the Next.js UI first and keep the CLI + `demo-api` + testnet transaction proofs so xUDT stays intact as the core differentiator from CadencePay).
  - *Status as of 2026-12-09 (Week 11 complete — full off-chain SDK/Keeper/Demo-API/Web-UI implemented, red-team audited, 78/78 offline + 7/7 devnet E2E + live Pudge Testnet CKB & 18-decimal xUDT proofs verified):* Pending Neon's confirmation by 2026-12-13; to be recorded inline here once received.
- **Prior art attribution:** This design cites and credits [CadencePay](https://talk.nervos.org/t/11137) (provider payment netting, 100-block minimum offer interval, permissionless `close` concept), [CapKey](https://github.com/TeeYml/capkey) (successor at `Output[0]`, `owner_lock` input check), [FiberPass](https://github.com/buidlLabs3/fiberpassbackend) (standalone rescue requirement), [CKAutomata](https://talk.nervos.org/t/11255) (`since`-gated recurring payments), [Owl Pilot](https://github.com/Birdmannn/owl) (origin-bound challenge envelope, atomic nonce consumption, zero type hash meaning no type), [Clasp](https://github.com/Enoch208/Clasp) (`VERIFY.md` and real-vs-simplified transparency), and [Trickle](https://github.com/LusoCryptoLabs/trickle) (workspace separation, CI, Dependabot).

---

## 2. Why Not a Plain CKB Transfer or a Session Key?

Spark reviews of earlier on-chain spending ideas (FiberPass, CapKey, ServiceSeal, CKAutomata) asked whether a custom script is genuinely more practical than using CKB directly, or than delegating a session key.

1. **Why not a plain CKB transfer?**
   - A plain transfer forces the subscriber's wallet to come online and sign every billing cycle, or else hand custody/keys to a centralized backend.
   - An Autopay Vault lets the subscriber pre-fund once and move the recurring billing rules — exact `amount`, minimum `period_since`, fixed `provider_lock_hash`, and instant unilateral `cancel`/`rescue` — into an immutable L1 Lock Script.
   - The HTTP 402 `demo-api` demonstrates the concrete SaaS/API use case end to end without trusting any custodial ledger.
2. **Why not a session key with an on-chain budget (e.g., Owl Pilot)?**
   - A session key can sign arbitrary transactions matching its policy until the cumulative budget is drained or revoked, enforces no relative `since` billing cadence, and requires keeping the delegated signing key online in a browser or server.
   - Autopay Vault requires **no delegated key at all**: anyone can trigger a due collection permissionlessly, and the L1 Lock Script guarantees at most one exact charge per period to the fixed provider.
3. **Why a Lock Script instead of a Type Script (vs. CadencePay)?**
   - Using a custom Lock Script with input `since` avoids proxy locks and header deps, and **leaves the cell's `type` slot free** so a single vault cell can directly hold any plain 16-byte xUDT token (RFC 0052).
   - It also rejects arbitrary type scripts and non-empty data on CKB payouts/refunds (closing the unspendable-payout griefing vector verified on CadencePay v3 in `docs/spikes/cadencepay-probe/`), and adds a 1-period grace window before permissionless `close`.

---

## 3. Cell Layouts (CKB Mode & xUDT Mode)

### 3.1 `VaultConfig` Molecule Schema (88 Bytes Exact — Decision 1)

Defined once in [schema/vault.mol](../schema/vault.mol) and compiled to both Rust `#![no_std]` (`contracts/vault-core/src/generated.rs`) and TypeScript (`packages/sdk/src/generated/vault.{js,d.ts}`):

```mol
array Byte32 [byte; 32];
array Uint64 [byte; 8];
array Uint128 [byte; 16];

struct VaultConfig {
    provider_lock_hash: Byte32, // bytes [0..32]  — prefix-indexed by Keeper
    owner_lock_hash: Byte32,    // bytes [32..64] — owner auth & close refund target
    amount: Uint128,            // bytes [64..80] — LE u128 (shannons or xUDT units)
    period_since: Uint64,       // bytes [80..88] — LE u64 (RFC 0017 relative block since)
}
```

### 3.2 On-Chain Cell Structures & Occupied Capacity

Per RFC 0022 (`occupied = 8 + lock + type + data`, verified via `@ckb-ccc/core` 1.24.0 `CellOutput.occupiedSize`):

| Cell Role | `lock` | `type` | `data` | Occupied CKB |
|---|---|---|---|---:|
| **Vault (CKB mode)** | `autopay-vault-lock` (`data2`, 88B `VaultConfig`) | `None` | `0x` (0B, mandatory) | **129 CKB** |
| **Vault (xUDT 32B / 36B args)** | `autopay-vault-lock` (`data2`, 88B `VaultConfig`) | Exact token `T` (32B / 36B args) | `u128_le(tokens)` (16B exact) | **210 / 214 CKB** |
| **Payout / Refund (CKB, Secp256k1 / OmniLock `0x12`)** | `provider_lock` or `owner_lock` (20B / 22B args) | `None` | `0x` (0B, mandatory) | **61 / 63 CKB** |
| **Payout / Refund (xUDT, Secp256k1 / OmniLock `0x12`)** | `provider_lock` or `owner_lock` (20B / 22B args) | Exact token `T` (32B / 36B args) | `u128_le(tokens)` (16B exact) | **142 / 146 CKB** (Secp256k1)<br>**144 / 148 CKB** (OmniLock `0x12`) |

- CKB mode payable charges: `floor((vault_cap - 129 CKB) / amount)`.
- xUDT mode payable charges: `floor(vault_tokens / amount)` (the 210 / 214 CKB cell reserve stays unchanged across collections and returns on `cancel` or `close`).

---

## 4. Protocol Flows (Mermaid Diagrams)

### 4.1 Flow 1 — `create` (Subscribe + Immediate Period-1 Payment)

```mermaid
sequenceDiagram
    autonumber
    participant Owner as "Subscriber (SDK / Web UI)"
    participant Node as "CKB Node & Indexer"
    participant API as "Demo API (HTTP 402)"

    Owner->>API: "GET /premium"
    API-->>Owner: "402 { offer, nonce, expiresAt, origin }"
    Note over Owner: "Validate offer (period >= 100, min amount, owner_lock allowlist)"
    Note over Owner: "Ensure >= 1 plain-CKB owner_lock input (records preimage for close)"
    Owner->>Node: "Send createVault tx: Output[0] Vault, Output[1] Period-1 Payout to Provider, Output[2] UDT/CKB change to Owner"
    Node-->>Owner: "Wait committed (getTransactionNoCache) & get_indexer_tip >= blockNumber"
    Owner->>API: "GET /premium + X-Autopay-Auth (signed canonical message)"
    API->>Node: "Verify committed payment within (effectiveTip - (N+G), effectiveTip]"
    API-->>Owner: "200 OK { resource, sessionToken, expiresAtBlock }"
```

### 4.2 Flow 2 — `collect` (Permissionless Recurring Charge)

```mermaid
flowchart LR
    VIn["Input[0]: Vault Cell (since >= period_since)"] --> Tx["Collect Transaction"]
    KIn["Input[1..]: Keeper Fee Cells (F != P) + optional Provider T Cell"] --> Tx
    Tx --> VOut["Output[0]: Vault Successor (same lock, cap/tokens reduced by amount)"]
    Tx --> POut["Output[1]: Clean Payout to Provider (net >= amount, type=None/0B or type=T/16B)"]
    Tx --> FOut["Output[2]: Keeper CKB Change (lock = F)"]
    Tx -. "L1 Lock verifies" .-> Rules["Decision 2 (since & amount > 0) + Decision 3 (1 vault in/out) + Decision 4/10 (netting, 0-heap)"]
```

### 4.3 Flow 3 — `cancel` / `rescue` (Unilateral Owner Withdrawal)

```mermaid
flowchart LR
    VIn["Inputs[0..m-1]: One or More Owner Vaults (since = 0)"] --> Tx["Owner Mode Transaction"]
    OIn["Input[m]: Plain-CKB Owner Auth Cell (lock_hash == owner_lock_hash)"] --> Tx
    Tx --> TokOut["Output[0..k-1]: Explicit 16B xUDT Return Cells to Owner (if vault_tokens > 0)"]
    Tx --> CkbOut["Output[k]: All Reclaimed CKB + Change to Owner (no vault outputs)"]
    Tx -. "L1 Lock verifies" .-> OwnerCheck["Owner input present -> Immediate Ok(()) (works even if Keeper/API are offline)"]
```

### 4.4 Flow 4 — `top-up` (Refunding & Relative Clock Reset)

```mermaid
sequenceDiagram
    autonumber
    participant Owner as "Subscriber (SDK / Web UI)"
    participant Node as "CKB L1"
    participant API as "Demo API (HTTP 402)"

    Note over Owner: "Check tip - Bp <= G; warn if Bt - Bp > G (access gap = Bt - Bp - G blocks)"
    Owner->>Node: "Owner Mode tx: spend Vault + plain-CKB owner_lock input (+ xUDT input)"
    Node-->>Owner: "New Vault cell committed at Bt (relative since clock restarts at Bt)"
    Note over API: "Demo API searches tx history (desc), NOT live vault cell"
    Note over API: "Access stays valid until Bp + N + G; top-up itself buys no extra access"
```

### 4.5 Flow 5 — `close` (Permissionless Depleted-Vault Cleanup)

```mermaid
flowchart LR
    VIn["Input[0]: Depleted Vault (since >= period_since, free balance < amount)"] --> Tx["Close Transaction (owner_inputs == 0)"]
    CIn["Input[1..]: Closer Fee Cells (F != O)"] --> Tx
    Tx --> ORefund["Output[0]: Full Refund to Owner preimage (>= input_cap CKB, >= input_tokens xUDT; 0-token -> plain CKB)"]
    Tx --> FChange["Output[1]: Closer CKB Change (lock = F, no vault outputs)"]
    Tx -. "L1 Lock verifies" .-> CloseRules["Decision 2 (1-period grace) + Decision 3 (1 vault in, 0 out) + Decision 11 (balance < amount & clean refund)"]
```

---

## 5. Threat Model

### 5.1 Actors & Trust Boundaries

| Actor | Capabilities | Trust Assumption |
|---|---|---|
| **Subscriber (Owner)** | Holds `owner_lock` private key (Secp256k1 or MetaMask OmniLock `0x12`); can craft any tx or API call. | Untrusted by Provider (`demo-api` verifies committed L1 payments); self-custodial (can `rescue` unilaterally). |
| **Provider (Merchant)** | Publishes HTTP 402 offer, runs `demo-api`, receives payouts at dedicated non-ACP `provider_lock`. | Untrusted by Subscriber for principal custody; SDK validates offer minimum period (`>= 100` blocks) and amount before signing. |
| **Keeper (Relayer / Closer)** | Permissionless; constructs `collect`/`close` txs and pays fees from `fee_lock != provider_lock`. | Untrusted for correctness (L1 enforces all conservation & timing rules); trusted only for liveness. |
| **Attacker** | Can submit arbitrary CKB transactions, race pending txs with RBF, or flood/spoof HTTP requests to `demo-api`. | Assumed fully adversarial across L1 and HTTP surfaces. |

### 5.2 Key Threats & Mitigations

| Threat | Mechanism | Mitigation |
|---|---|---|
| **Early / malformed `since` or zero-amount drain** | Crafting `since` with reserved bits, absolute/epoch/timestamp metric, `period = 0`, `amount = 0`, or placing an old cell at `Inputs[0]` with the vault at `Inputs[1]`. | `vault-core::check_since_and_amount` enforces `amount > 0`, `flags_is_valid()`, `is_relative()`, `LockValue::BlockNumber(v > 0)`, `s.flags() == p.flags()`, `input_since >= period_since`; syscall layer reads `load_input_since(0, Source::GroupInput)` (never `Source::Input`); node runs `SinceVerifier`. |
| **RBF race & cache poisoning** | Owner `cancel` replaces a pending keeper `collect` via RBF (`PoolRejectedRBF`), leaving CCC `ClientCacheMemory` with orphaned outputs and locked inputs; CCC 1.24.0 `getTransactionNoCache` returns `undefined` on `transaction: null` rejected txs (`S1`), stalling timeouts. | Keeper uses a synchronous `cycleRunning` mutex before the first `await` (`K3`), scans via raw JSON-RPC `get_cells` (bypasses cache, returns `block_number`), queries raw `get_transaction` in `waitForCommitAndIndexer` (`S1`) to throw `TransactionRejectedError` immediately, calls `client.cache.clear()` on RBF/rejection/wait-timeout/idle poll (`K4`), and never outbids an owner cancel. |
| **Top-up clock reset & honest-user access loss** | Relative `since` restarts on every `topUp` (`Bt`); a cheating subscriber could top up every `N - 1` blocks to block collection, while an honest subscriber topping up when `Bt - Bp > G` risks a temporary gap. | `demo-api` grants access strictly per committed payment within `(effectiveTip - (N + G), effectiveTip]` (Decision 9), never from vault existence. SDK/UI recommend topping up within `G` blocks of a payment and warn of the exact `Bt - Bp - G` gap outside `G`. |
| **Payout / refund type-script griefing** | Hostile keeper/closer attaches an `output-only` type script to the successor, CKB payout, or `close` refund so the recipient can never spend it (verified on CadencePay v3). | CKB collect/close count only outputs with `type == None`; xUDT collect/close count only outputs with `type == Some(T)` (or `type == None` for plain-CKB capacity refund in xUDT close). |
| **Non-empty data wallet-hiding & mode overlap** | Attaching >=1 junk byte to a plain CKB payout/refund hides it from CCC's `outputDataLenRange: [0, 1]` wallet queries; non-empty data on a CKB vault input makes `occupied` grow and overlaps `collect` with `close`; >16B xUDT tail data breaks clean 16B filtering or risks heap OOM. | `is_clean_plain_ckb_cell` requires `data_empty` on CKB vault input, successor, payout, and plain-CKB refund; `is_clean_udt_cell` requires exact 16B data on xUDT vault collect, successor, payout, and `T` refund (while provider input netting counts all `T` inputs >=16B so inputs are never undercounted). Malformed-data vaults (`!input_data_empty` in CKB or `>16B` in xUDT) with `free_balance >= amount` reject both `collect` (`BadInputData`) and `close` (`BalanceSufficient`), keeping modes disjoint and reserving recovery to Owner Mode (`cancel`/`rescue`); only depleted malformed-data vaults (`free_balance < amount`) can be closed permissionlessly. |
| **Multi-vault / cross-deployment shared payout or refund** | Packing two vaults (same group, different groups, different `hash_type`, or old + new deployment) into one tx so both groups count one payout or one `close` refund; or, if a code cell is deployed with `--type-id`, pairing a `Type` vault with a `Data2` vault pointing to the same code cell (`[M-1]`). | Decision 3: in non-owner mode, `resolve_mode` + explicit `for i in 0..` loops (never `QueryIter`) + stack `[u8; 48]` `extract_script_code_hash` (`total_len >= 53`, `header[0..4] == total_len`, `off0/off1/off2 == 16/48/49`) + `is_vault_code` enforce `vault_input_count == 1` and `vault_output_count <= 1` across `self_code_hash ∪ PREVIOUS_DEPLOY_DATA_HASHES` (compiled via `build.rs` from `AUTOPAY_PREV_DEPLOY_HASHES`, default `&[]`, fail-closed on non-UTF8 `[L-2]` and non-hex `[L-1]`) for all `hash_type` values. **Red-team `[M-1]` (Decision 3 ↔ Decision 8):** deploying a code cell with a Type Script (`--type-id`) creates two distinct `code_hash` aliases (`type_hash` vs `data_hash`) for the same code cell, enabling a `Type` + `Data2` shared `close`-refund bypass (`62,353` cycles PoC). Therefore **Decision 8 (`enable_type_id = false`, verified `output[0].type === null` on the production code cell) is a mandatory security requirement of Decision 3**, not merely an immutability preference. |
| **Signature-free `owner_lock` / `provider_lock` (ACP / OmniLock flags / data-hash bypass)** | An `owner_lock` or `provider_lock` using Anyone-Can-Pay, OmniLock ACP/Admin/`0xFC`, or referencing ACP/OmniLock via data-hash `hashType` (`S2`) bypasses signature enforcement or fail-open denylists. | SDK enforces strict **fail-closed allowlists** for both `owner_lock` (`Secp256k1Blake160` 20B, `OmniLock` 22B `0x12` flags `0x00`) and `provider_lock` (`Secp256k1Blake160` 20B, `Secp256k1Multisig` 20B/28B, `OmniLock` 22B `0x12` flags `0x00` — closing `S2`). Documented as an L1 limit since the lock sees only the 32B hash. |
| **Owner-mode 0-cell deadlock & xUDT burn** | Spending the owner's last plain-CKB cell at `owner_lock` prevents `cancel`/`rescue` until re-funded; pulling a typed cell or omitting UDT change under `completeFeeBy` burns xUDT tokens; duplicate outpoints or `< 16B` typed vaults break `cancel` (`S5`). | SDK selects plain-CKB auth cells (`scriptLenRange: [0, 1]`, `outputDataLenRange: [0, 1]`), uses `completeFeeChangeToLock(signer, ownerLock, rate)`, explicitly returns all xUDT change/balances, rejects duplicate `OutPoint`s & rescues `< 16B` typed vaults in `cancel` (`S5`), and runs CKB/xUDT pre-sign deadlock warnings (`U4`). |
| **Sybil `cancel vault_A + create vault_B` shared payment** | One tx cancels `vault_A` (owner mode) and creates `vault_B` while paying `1 × amount`, tricking a naive tx search into granting access to both A and B. | Decision 9 requires exactly 1 vault output matching the caller's exact 88B `offer_vault_lock`, and either 0 vault inputs or 1 vault input matching the same `offer_vault_lock`. |
| **Hostile 402 offer, relay phishing, malformed cells, or HTTP DoS** | Malicious provider offering `period = 1` block (`U1`), cross-origin 402 challenge relay (`U2`), malformed on-chain cell white-screen DoS (`U3`), CR/LF prompt injection (`S4`), malformed URL `500` (`D1`), slowloris/oversized body desync (`D2`), unconfirmed tip spam bypassing `maxTxsPerCheck` (`P1`), nonce-store flood, or RocksDB `block_range` scan DoS. | SDK refuses offers `< 100` blocks (UI gates override strictly behind `NEXT_PUBLIC_ALLOW_SHORT_PERIOD_DEVNET === "true"`, `U1`), validates `vaultCodeCellDep` & rejects CR/LF (`S4`), UI verifies `reportedOrigin === apiUrl.origin` (`U2`), displays `providerLock`/`vaultCodeHash` (`U4`), and safely wraps cell/API parsing (`U3`); `demo-api` returns `400` on malformed URLs (`D1`), `413`/`408` with `Connection: close` + `req.destroy()` (`D2`), `405` on non-GET/OPTIONS, `429` without live eviction + O(1) `sweepExpired()`, counts `scanned` before `minConfirmations` skip (`P1`), and uses `"desc"` early-stop + output-first short-circuit + input/RPC caps. |

### 5.3 Additional Edge Cases & Week 10/11 Operational Guardrails

- **True 0-byte heap & deterministic error precedence (W10 verified):** `autopay-vault-lock` replaces `high_level::load_script()` with `syscalls::load_script(&mut [0u8; 141], 0)` + `vault_core::decode_vault_script_141` and pre-checks `args.len() != 88` inside `decode_vault_config` before `VaultConfigReader::new_unchecked`. The linker dead-strips all `alloc` and `buddy_alloc` symbols in release (`14,312` B stripped ELF, `0` debug/alloc symbols), maintaining O(1) cycles even under 500 KB `lock.args` + 256 KB `cell_data` (`41,063` CKB collect / `71,954` xUDT collect / `49,965` xUDT close). Early `check_since_and_amount` and vault/successor pre-validation lock deterministic error precedence (`SuccessorTail (20)` before `DataShort (21)`, `BalanceSufficient (14)` before `Overflow (22)`).
- **`[M-1]` Production code-cell deployment invariant (Decision 3 ↔ Decision 8):** Every testnet/mainnet deployment MUST set `enable_type_id = false` and verify `output[0].type === null` via RPC `get_transaction` (confirmed on Pudge Testnet deploy tx `0xab0f1d37…c240813b`, block `23332813`).
- **Week 11 SDK & Rescue Hardening (`S1`–`S5`, `S7`):** `waitForCommitAndIndexer` queries raw JSON-RPC `get_transaction` directly to detect `tx_status.status === "rejected"` when `transaction: null` (`S1`); `validateProviderLock` uses a strict fail-closed allowlist blocking data-hash bypasses (`S2`); `resolveOwnerLockPreimage` is bounded to `maxTxs = 5` and `maxInputs = 64` per tx (`S3`); `validateOffer` validates `vaultCodeCellDep` and rejects CR/LF in `offerId` and canonical auth fields (`S4`); `cancel()` rejects duplicate `OutPoint`s and rescues `< 16B` typed vaults (`S5`); `autopay-rescue` uses `client.getCellLive(op, true)` and refuses `--privkey` argv (`S7`).
- **Week 11 Keeper Anti-Drain, Anti-Poisoning & Concurrency Guardrails (`K1`–`K4`):** `findCleanProviderTokenCell` sets `scriptLenRange: [tokenType.occupiedSize, tokenType.occupiedSize + 1]`, cursor-paginates up to 10 pages (`pageSize = 50`), and checks `pBal + chargeAmount <= MAX_U128` to prevent prefix-match poisoning into permanent Variant B fallback (`K1`); `KeeperEngine` enforces rolling 1-hour + per-cycle `FEE_PRIVKEY` fallback/close caps (`maxFallbackCkbPerHour`, `maxClosesPerHour`), a 10-minute `failedVaultCooldowns` negative cache, per-cycle `closeLookupFailures` cap, and 2,000-entry `ownerLockCache` LRU (`K2`), guards `runPollCycle()` with a synchronous `cycleRunning` mutex before the first `await` (`K3`), and clears `ClientCacheMemory` on `waitForCommitAndIndexer` timeouts (`K4`).
- **Week 11 Demo API & Web UI Hardening (`D1`–`D2`, `P1`, `U1`–`U4`):** `demo-api` returns `400` on malformed URLs (`D1`), terminates oversized/slow bodies (`413`/`408`) with `Connection: close` + `req.destroy()` and tight `headersTimeout = 10s` / `requestTimeout = 15s` (`D2`), and increments `scanned` before `minConfirmations` skips (`P1`). The Web UI gates short devnet periods strictly behind `NEXT_PUBLIC_ALLOW_SHORT_PERIOD_DEVNET === "true"` (`U1`), asserts `reportedOrigin === apiUrl.origin` before wallet signing (`U2`), wraps all on-chain/API decoding to block render crashes (`U3`), and validates/displays `providerLock` & `vaultCodeHash` with pre-sign CKB/xUDT deadlock checks (`U4`).
- **0-token xUDT `close` refund format:** `counts_for_udt_close_ckb_refund` permits a 0-token xUDT vault to be closed into either a clean plain-CKB output (`type == None && data_empty`, preferred by SDK/Keeper and verified live on Pudge Testnet tx `0x5cd04439…a398bcad` at `28,893` lock cycles) or a clean 16-byte 0-token `T` cell (`type == Some(T) && data_len == 16`), both of which remain safely spendable by the owner.
- **Self-paying vault (`owner_lock_hash == provider_lock_hash`):** Safe on L1 — any `owner_lock` input enters Owner Mode, so non-owner `collect` necessarily has `provider_in == 0` and still enforces exact successor and net payout conservation (verified in Week 10 `ckb-testtool` tests for both CKB and xUDT).

---

## 6. Invariants & Rules Mapped to Verification Tests

### 6.1 On-Chain Invariants (`vault-core` & `autopay-vault-lock`)

| Decision | Invariant | Implementation Entry Point | Verification Tests (W10–W11 Complete: 283/283 Rust PASS + Live CKB & xUDT Testnet) |
|---|---|---|---|
| **Decision 1** | `lock.args` is an exact 88-byte Molecule `VaultConfig` (`provider ‖ owner ‖ u128 amount ‖ u64 period_since`), read via 0-heap 141B `syscalls::load_script`. | `vault_core::decode_vault_config`, `decode_vault_script_141`, `schema/vault.mol` | `vault-core` unit tests (88B layout, `20 × 10^18`, 141B script bounds, 87B/89B → `BadArgs`) + `ckb-testtool` 0B/87B/89B/500KB args + `make check-schema` + `@autopay/sdk` 16/16 codec tests |
| **Decision 2** | Non-owner `collect`/`close` require `amount > 0`, valid relative block-metric `period_since` (`value > 0`), matching `input_since` flags, and `input_since >= period_since` (read via `Source::GroupInput`). | `vault_core::check_since_and_amount` | `vault-core` 1-test-per-condition suite + `cargo mutants` (`90` tested, `86` caught, `4` unviable, `0` missed) + `ckb-testtool` raw `u64` & `Inputs[1]` + M1/M2 killed + live testnet `collect` (`38,956` CKB / `48,450` xUDT lock cycles) + W11 devnet E2E `Immature` |
| **Decision 3 & Decision 8** | Non-owner mode allows strictly 1 vault input and `<= 1` vault output across `self_code_hash ∪ PREVIOUS_DEPLOY_DATA_HASHES` (`build.rs` `AUTOPAY_PREV_DEPLOY_HASHES`, fail-closed on `[L-1]`/`[L-2]`) for all `hash_type`; production code cell MUST be immutable (`enable_type_id = false`, `output[0].type === null`, closing `[M-1]`); Owner mode allows batch cancel. | `vault_core::resolve_mode`, `extract_script_code_hash`, `is_vault_code`, `contracts/autopay-vault-lock/build.rs` | `vault-core` mode/layout tests + `ckb-testtool` multi-vault / `v1+v2` cross-deploy (`M4`) / cross-`hash_type` (`Data1`/`Data2`/`Type`) / owner batch-cancel / 500 KB args O(1) + Pudge Testnet deploy RPC check `output[0].type === null` (`0xab0f1d37…c240813b`) |
| **Decision 4** | CKB `collect`: empty vault input data, `Output[0]` identical lock / no type / empty data / `cap == input - amount` and `input - occupied >= amount`, provider net receipt `>= amount` on clean plain-CKB outputs (`type == None && data_empty`). | `vault_core::check_collect_ckb`, `is_clean_plain_ckb_cell`, `checked_add_u128` | `vault-core` CKB collect + mutation tests + `attacks_ckb.rs` (34 tests) + M5/M6/M7 killed + `ckb-debugger -f` replay (`11`/`12`) + live Pudge Testnet `collect` (`0x9a7862…fef5`, `38,956` lock cycles) |
| **Decision 5 (L1)** | Any input carrying `lock_hash == owner_lock_hash` immediately enters Owner Mode (`Ok(())`). | `vault_core::resolve_mode` (`has_owner_input == true`) | `vault-core` mode tests + `ckb-testtool` owner cancel/batch/partial-withdraw/owner-output-only + M3 killed + live Pudge Testnet CKB & xUDT `cancel` (`11,386` lock cycles) |
| **Decision 10** | xUDT `collect`: exact 16B vault input & `Output[0]` successor, exact type `T`, unchanged CKB capacity, `succ_tokens == in_tokens - amount`, provider net `T` receipt `>= amount` (clean 16B outputs, `>= 16B` inputs). | `vault_core::check_collect_udt`, `is_clean_udt_cell`, `UdtDataRead`, `parse_u128_le` | `vault-core` xUDT collect + mutation tests + `attacks_udt.rs` (23 real-`xudt` tests) + `attacks_overflow_and_dos.rs` (`Overflow 22`, 256 KB data, `SuccessorTail` precedence) + M8 killed + live Pudge Testnet 18-decimal xUDT 2-signer merge (`0x294eef…f4d8`, `48,450` lock + `18,800` xUDT cycles) |
| **Decision 11** | Permissionless `close`: due (`check_since_and_amount`), depleted (`input_cap - occupied < amount` or `input_tokens < amount`), 0 vault outputs, full owner refund on clean outputs (`(None && empty)` or in xUDT also `(Some(T) && 16B)`). | `vault_core::check_close_ckb`, `check_close_udt`, `counts_for_udt_close_ckb_refund` | `vault-core` close + mutation tests + `attacks_close.rs` (24 tests) + `misconfigured.rs` (14 tests) + `BalanceSufficient` precedence + live Pudge Testnet CKB `close` (`0xebc820…0dcc`, `27,821` cycles) & xUDT 0-token plain-CKB `close` (`0x5cd044…bcad`, `28,893` cycles) |

### 6.2 Off-Chain Rules (`packages/sdk`, `keeper`, `demo-api`, `app`)

| Decision | Off-Chain Rule | Verification Tests (W11 Complete: 78/78 Offline + 7/7 Devnet E2E + Live Pudge Testnet CKB & xUDT Proofs) |
|---|---|---|
| **Decision 5 (SDK)** | Fail-closed `owner_lock` & `provider_lock` allowlists (`S2`); plain-CKB auth input selection; explicit 0-burn xUDT change/return outputs; `completeFeeChangeToLock`; duplicate-outpoint guard & `< 16B` rescue (`S5`); 0-cell deadlock warning (`U4`). | `@autopay/sdk` **58/58** unit/regression tests (incl. `S1`–`S5`, `S7`, `SignerEvm` multi-lock plain-CKB, 0-burn UDT conservation) + Devnet E2E 1/4/5 + live Pudge Testnet CKB & xUDT `cancel` (0 burn) |
| **Decision 6** | Standalone `autopay-rescue` CLI needing only RPC URL + owner key (`OWNER_PRIVKEY` or `--privkey-file`, refusing `--privkey` argv, `getCellLive`, `S7`) and >=1 plain-CKB cell at `owner_lock`. | `packages/sdk/test/rescue-cli.test.mjs` + Devnet E2E 6 (`autopay-rescue` subprocess while Keeper is stopped) |
| **Decision 7** | Dynamic CKB minimum amount (`providerLock.occupiedSize`: 61/63 CKB), `fee_lock != provider_lock`, raw `get_cells` scan, synchronous `cycleRunning` mutex (`K3`), raw `get_transaction` RBF detection (`S1`) + `client.cache.clear()` (`K4`), `scriptLenRange` + paginated 2-signer `prepareTransaction` merge (`K1`), rolling hourly + per-cycle `FEE_PRIVKEY` caps & 10-min negative cache (`K2`), bounded preimage lookup (`S3`). | `@autopay/keeper` **9/9** unit/regression tests (`K1`–`K4`) + Devnet E2E 2/3/5 (`S1` live RBF `< 2s`, `T40`/fake-token skip, 2-signer merge & fallback, preimage `close`) + live Pudge Testnet CKB & 18-decimal xUDT 2-signer merge (0 new CKB) & `close` |
| **Decision 9** | Payment-based 402 access: exact caller `offer_vault_lock` output + 0/1 matching input (anti-Sybil), `order: "desc"` early-stop + `MAX_TXS_PER_CHECK` (counting `scanned` before `minConfirmations` skip, `P1`), output-first short-circuit, `getTransactionNoCache`, `effectiveTip = min(nodeTip, indexerTip)`, `get_indexer_tip` sync. | `@autopay/demo-api` **11/11** unit/regression tests (`D1`, `D2`, `D5`, `P1`, Sybil cancel+create, top-up & post-cancel, caps, lag/reorg) + Devnet E2E 4/7 + live Pudge Testnet `demo-api` (`402 → 200` + Bearer `200` for both CKB & xUDT) |
| **Decision 12** | Offer min 100 blocks (UI strictly env-gated `U1`); `reportedOrigin === apiUrl.origin` anti-relay (`U2`); crash-safe UI cell parsing (`U3`); static `DEMO_API_ORIGIN` canonical message & CR/LF ban (`S4`); atomic nonce consume + `429` cap + O(1) sweep; `CkbSecp256k1` & `EvmPersonal` strict validation; length-checked `timingSafeEqual` HMAC; `Cache-Control: no-store`; `400`/`405`/`413`/`408`/`431` limits (`D1`–`D5`). | `@autopay/demo-api` **11/11** + `@autopay/sdk` **58/58** + Next.js 16.4.6 `app` production build + Devnet E2E 7 (dual `CkbSecp256k1` & MetaMask `OmniLock 0x12` `EvmPersonal` 402 flow → expiry to `402`) + red-team re-verification (24/24 findings CLOSED) |
