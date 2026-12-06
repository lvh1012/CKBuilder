# Capstone Roadmap — CKB Autopay Vault (Weeks 9–12)

> Vietnamese version: [Capstone Roadmap.vi.md](Capstone%20Roadmap.vi.md) (same content, section for section).
> Written 2026-12-06 and reviewed the same day. Independent of the [CKBuilder Syllabus](CKBuilder%20Syllabus.md): it rests on primary sources (RFCs, node and library source code, the code of related projects) and on spikes run on this machine, not on the Syllabus week by week.
> Assumptions: **10h+/week**, preferred stretch goal is a **vault that holds xUDT**.

**Rule of this document: nothing in it is unverified.** Every fact carries one of two labels:
- **[source]** = read at the primary source (the link or file path is given);
- **[run]** = reproduced on this machine on 2026-12-06; command and output are in [capstone-spikes/README.md](capstone-spikes/README.md), scripts beside it.

Design choices are labelled **Decision**. A decision is a choice, not a claim; each one lists the verified facts it rests on and the test that will hold the implementation to it. Anything that could not be verified was removed instead of being left in with a caveat.

## 1. What the Capstone is

**CKB Autopay Vault**: a vault cell guarded by a custom Lock Script. *Anyone* (a keeper) can charge at most `amount` per `period` to a fixed **provider**; the **owner** (subscriber) can cancel and withdraw at any time without anyone else's help.

CKB has no `approve/allowance`, so recurring charges normally mean the wallet signs every time, or the keys go to a service. The vault lets the owner pre-fund it and keeps the rules (cap, period, recipient) **inside a script on L1**, not in anyone's backend.

Report days (all Sundays **[run]** `date -d`): W9 = 2026-12-27, W10 = 2027-01-03, W11 = 2027-01-10, W12 = 2027-01-17.

## 2. Research findings

### 2.1 Foundations

- **`since` layout [source]** RFC 0017 (Status: Active): highest 8 bits are flags, low 56 bits are the value; bit 63 = relative; bits 62–61 = metric (`00` block, `01` epoch, `10` timestamp, `11` invalid); "the next 5 bits are reserved … must all be set to zero". The base of a relative since is the commitment block of the transaction that created the input cell. RFC 0028 (Status: Active) changes the timestamp base to the commitment block's header timestamp.
- **Node behaviour [source + run]** `ckb-verification` 1.2.1 `SinceVerifier::verify`: a non-zero since with bad flags → `InvalidSince`; otherwise a since that is not yet met → `Immature`. Seen on a real node (ckb 0.208.0): `Immature(Inputs[0]): the transaction is immature because of the since requirement` and `InvalidSince(Inputs[0]): the since field is invalid`.
- **When the pool accepts a time-locked tx [source + run]** The pool checks a submitted tx against the block it expects it to be committed in, `tip + 1 + proposal_window.closest()` (`ckb-script` 1.2.1 `verify_env.rs`; `TX_PROPOSAL_WINDOW = ProposalWindow(2, 10)`). With a relative block since of 10: rejected at tip − base = 0…6, accepted at tip − base = 7, committed in block base + 10. So **a charge commits no earlier than `base + N`**, and a keeper may submit 3 blocks ahead.
- **Timestamp unit [source]** The node multiplies a timestamp since value by 1000 (`value.checked_mul(1000)`) before comparing it with header times in ms, so **the value is in seconds**. `ckb-std` 1.1 `extract_lock_value` does the same. RFC 0028's test vector ("600,000 (10 minutes)") reads like ms and is misleading.
- **ckb-std 1.1 [source + run]** `Since` has `is_relative`, `flags_is_valid`, and `PartialOrd`. `partial_cmp` returns `None` for absolute vs relative or mixed metrics, but **it does not check the reserved bits**: it returned `Some(Equal)` for a since with bit 56 set. `high_level::load_input_since` reads an input's since. The crate builds and tests on the host with `default-features = false`.
- **ckb-testtool 1.1.1 [source]** `verify_tx` runs only `OutputsDataVerifier` and the scripts, with a fixed tip `HeaderBuilder::default().number(0)`; it never runs `SinceVerifier`. A since is set with `CellInput::new_builder().since(..)` (ckb-gen-types 1.1.2). `dump_tx` writes a mock tx for `ckb-debugger -f` (already used in Week 6, `week-6/report.md` row 6).
- **Which scripts run [source]** RFC 0022: lock scripts run for inputs only ("A lock script is only executed for inputs"); type scripts run for inputs and outputs; inputs are grouped by script and each group runs once. So an output's lock never runs, and a type script on a cell runs when that cell is spent.
- **Occupied capacity [source + run]** A cell's capacity must cover 8 + lock (32 + 1 + args) + type + data bytes, 1 CKB per byte (RFC 0022; docs.nervos.org `capacity.md`). Computed with CCC `occupiedSize`: vault with 80-byte args = **121 CKB**, secp256k1 payout = **61 CKB**, xUDT vault = **202 CKB**, xUDT payout to secp256k1 = **142 CKB**.
- **`hash_type` [source]** RFC 0051: `data` → VM 0, `data1` → VM 1, `data2` → VM 2, `type` → VM 2.
- **OffCKB [run]** 0.4.13 (and 0.5.0, latest on npm): `offckb deploy --network devnet|testnet --target <bin> -o ./deployment [--type-id] [--privkey <k> | --privkey-file <path>] [-y]`. Without `--type-id` it records `hashType: 'data2'` and `depType: 'code'` in `scripts.json` (source of both versions); it also writes `<network>/<name>/deployment.toml` and `migrations/*.json`. `offckb debug --tx-hash` only works on a tx that is on chain.
- **CI template [source]** ckb-script-templates `rust.yml` pins Rust 1.95.0 on Ubuntu and runs `make build test check clippy`; the README asks for "clang 18+".
- **iCKB audit [source]** "CKB doesn't run output locks"; "of the 231 planted bugs that still compiled, the tests catch 229"; "every reachable corner tested"; "The deployed code is immutable."
- **Type ID [source]** docs.nervos.org "Type ID for Upgradable Scripts": Type ID makes the type script unique; whoever can unlock the code cell can replace the code ("Type ID alone does not imply that the stored code is mutable — the Lock Script also plays a critical role").
- **xUDT [source]** RFC 0052 (Status: Proposal): data starts with the amount, u128 little-endian; all sUDT rules hold. RFC 0025 rule 4: sum of inputs **≥** sum of outputs (burning is allowed).

### 2.2 Spike results (all six answered on 2026-12-06)

| # | Question | Answer | Label |
|---|---|---|---|
| S1 | What does the node say to an early collect, and when does it pass? | `Immature(Inputs[0])` until tip = base + N − 3; committed in block base + N. Bad flags give `InvalidSince(Inputs[0])`. | [run] `s1.cjs`, `s1c.cjs` |
| S2 | Can a keeper find "every vault paying provider P"? | Yes: `client.findCells({script: {codeHash, hashType, args: P}, scriptType: "lock", scriptSearchMode: "prefix"})` returned exactly the two vaults paying P and skipped the third; paging with `limit = 2` works. `findCellsByLock` uses `"exact"` (0 results with a prefix). `args: "0x"` + prefix returns every vault of the code hash. | [run] `s23.cjs`, [source] CCC `client/client.ts` |
| S3 | Can a keeper add the vault input by hand and pay the fee itself? | Yes: `inputs: [{previousOutput, since}]`, then `completeInputsByCapacity(keeper)` (counts inputs already present) and `completeFeeBy(keeper, rate)` added one keeper input and a change output; accepted and committed. A single binary uses `depType: "code"`. | [run] `s23.cjs`, [source] CCC `ckb/transaction.ts` |
| S4 | Devnet client? `Script.hash()`? since in ckb-testtool? | `new ccc.ClientPublicTestnet({url, scripts})` works (the `url` option is marked deprecated in 1.24.0 but works; the signer needs the AnyoneCanPay entry too). `Script.hash()` exists (`Entity.Base`). testtool: `CellInput::new_builder().since(..)`. | [run] all spikes, [source] |
| S5 | `offckb deploy` on testnet, data1 or data2? | Flags above; key via `--privkey-file`; record is `data2` + `depType: code`. Funding comes from the key's own cells (testnet faucet: faucet.nervos.org, "Nervos Pudge Faucet", HTTP 200). | [run] `offckb deploy --help`, offckb source |
| S6 | Does Molecule-generated code build in a `no_std` contract? | Yes: `VaultConfig` generated by moleculec 0.9.2 builds for `riscv64imac-unknown-none-elf` (edition 2024, `molecule` with `default-features = false`); `TOTAL_SIZE = 80`, fields at 0/32/64/72, `from_slice` rejects any other length. | [run] `s6-molecule-nostd/` |

### 2.3 What the review found that the first draft missed

1. **CCC rewrites `since` [run]** `Since.from(x).toNum()` drops reserved bits and throws on metric `11`, so a bad-flag since **cannot be sent through CCC**. Attack tests for bad flags belong in ckb-testtool (raw `u64`), or go through raw RPC as in `s1c.cjs`.
2. **The Lock must call `flags_is_valid()` itself [run]** (see 2.1). The node already rejects bad flags, so this is a second layer, and it keeps ckb-testtool tests honest, because testtool does not run the node check.
3. **Every charge restarts the clock [source + run]** A relative since counts from the commitment block of the cell being spent, and the successor is a new cell. A late charge therefore moves every later charge, and **an owner top-up also restarts the clock**. An owner who tops up every `period − 1` blocks keeps a live vault that can never be charged. If the provider granted access just because a vault exists, that owner would use the service for free. → Decision 9.
4. **Payout type-script griefing [source]** Type scripts run when a cell is spent (RFC 0022). If the Lock counted any output with the provider's lock as payment, a hostile keeper could attach an always-failing type script to the payout. The owner pays, and the provider can never spend the cell. → Decision 4.
5. **Replace-by-fee is on [run]** A conflicting tx with a higher fee replaced a pending one (`PoolRejectedRBF … expect it to >= 1000364` at equal fee, accepted at higher fee). A pending keeper charge can be replaced by the owner's cancel, and the other way round only when the charge is already due. → Threat model and keeper error handling.
6. **Exact error strings for the keeper [run]** not due: `Immature`; vault already spent: `TransactionFailedToResolve … Unknown(OutPoint(..))`; conflict pending: `PoolRejectedRBF`; client-side guard: `Max fee rate exceeded limit 10000000` (CCC refuses fee rates above 10,000,000 shannons/KB by default).
7. **The last 121 CKB stay in the vault [source]** The successor must keep at least 121 CKB, so a vault funded with `C` supports `floor((C − 121 CKB) / amount)` charges, and the 121 CKB come back on cancel. If `amount` < 61 CKB, the payout cell needs extra capacity from the keeper.
8. **Replaying a rejected tx [run]** `offckb debug` needs a tx hash on chain. A rejected tx is replayed from ckb-testtool's `dump_tx` file with `ckb-debugger -f <file>`, as in Week 6.
9. **The pure `validate()` + `cargo-mutants` plan works [run]** cargo-mutants 27.1.0 on a 10-test `no_std` prototype: 12 mutants, 10 caught, **2 missed**, because each bad-since test broke two conditions at once. Lesson for W10: one test per condition.
10. **Versions [run + source]** local: ckb 0.208.0 (bundled by offckb 0.4.13), CCC 1.24.0 (latest), ckb-std 1.1.0 and ckb-testtool 1.1.1 (latest), Rust 1.98.1, Node 26.13.0. Latest upstream: ckb v0.210.0 (2026-09-17), offckb 0.5.0 (2026-11-30), `@ckb-ccc/connector-react` 2.3.1, `@ckb-ccc/shell` 1.4.0.

### 2.4 Prior art (code or primary posts read, 2026-12-06)

| Project | Where limits are enforced | Period | Fixed recipient on chain | Third-party keeper | What was read and status |
|---|---|---|---|---|---|
| [CapKey](https://github.com/TeeYml/capkey) | L1 lock: per-tx cap + lifetime allowance; `spent = input − output[0]` includes the fee | No (no `since`; "CapKey does not claim expiry") | No ("The recipient is not restricted") | No (needs an input with `delegate_lock_hash`) | **[source]** `contracts/capkey-lock/src/main.rs`, README, 12 `#[test]`; successor at output 0, no type on it. Created 2026-11-17, 5 commits. Spark 2026-11-28: "does not fall within the scope" |
| [FiberPass](https://github.com/buidlLabs3/fiberpassbackend) | Backend ledger. The lock checks only an auth input (owner refund / operator payout / operator rebalance), the vault id and a rising nonce; **it never reads capacity or output locks** | Off-chain | Off-chain | Operator | **[source]** `lockscripts/fiberpass-vault-lock/src/main.rs`; no tests for the lock ("draft script"). Spark 2026-09-10: overlaps Clasp, built on deprecated Lumos |
| [ServiceSeal](https://github.com/DegenerateAlchemist/service-seal) | **No contract in the repo** (TypeScript only); the code checks one terminal signature per debit. The dual-signature type script exists only as a plan | No | No (decrements credit units, moves no CKB) | No | **[source]** repo tree, `src/session.ts`, post. Spark 2026-11-28: "lacks general reference value", "less practical than simply using CKB directly" |
| [Clasp](https://github.com/Enoch208/Clasp) | Off-chain policy engine in a SQLite server (`packages/wallet-core/src/engine.ts`, 10 steps); settles over Fiber; **no on-chain script** | Rate limits off-chain | Allowed recipients off-chain | n/a | **[source]** full tree, README, `REAL_VS_MOCKED.md`; 179 `it(` call sites counted (README claims 178; not run). Overall winner + 1st in Wallet & Payment UX, "Gone in 60ms" (2026-08-30) |
| [Trickle](https://github.com/LusoCryptoLabs/trickle) | Payer-side session: `AllowanceSession.tick()` refuses ticks over `maxRate`/`maxTotal`, locally; grant is an off-chain signed object | `maxRate` per 1 s window, client-side | Payee in the grant | No | **[source]** `packages/stream/src/session.ts`, README; the only on-chain part is an M-of-N custody lock. 5 commits, MIT |
| [Fiber Offers](https://github.com/nervosnetwork/fiber/discussions/1833) | Merchant-signed offer + off-chain resolver; "nothing in this format lets a merchant or resolver take a payment"; "A resolver does not enforce the interval" | `recurrence.interval`, off-chain | Merchant | No (payer initiates every payment) | **[source]** discussion (2026-12-04, 0 replies) + `docs/spec-v1.md` §11, §15 |
| [CadencePay](https://talk.nervos.org/t/11137) (CKBuilders capstone) | **L1 type script** behind the Input Type Proxy Lock: "claim — anyone; header ≥ next_claim, pays exactly `amount` to the recipient, next_claim += interval"; recipient, amount, interval fixed in cell data; subscriber can top up / cancel; "close — anyone, only when balance < amount" | Yes: `load_header(0, HeaderDep)` vs `next_claim_block` (absolute schedule, min 100 blocks) | **Yes** (`recipient_lock_hash`, paid amount netted against the recipient's own inputs) | **Yes** | **[source]** `experiments/time-lock-script/contracts/cadencepay/src/main.rs` (v3, 296 lines), 46 `#[test]` in `tests/src/cadencepay_v3.rs`; no UDT support. Post 2026-11-06; review request [CKBuilder-projects #52](https://github.com/Nervos-Community-Catalyst/CKBuilder-projects/issues/52), open |
| [CKAutomata](https://talk.nervos.org/t/11255) | L1 `job-lock-v3` + `recurring-policy-v2`: fixed `amount` to `recipient_lock_hash` every `interval_blocks`; `load_input_since(0, GroupInput)` must equal `not_before` or `not_after` | Yes (`since`) | Yes | After a takeover delay; the executor takes a fixed reward from the job cell | **[source]** `contracts/recurring-policy-v2/src/main.rs` (Hallab7/ckb-automata). Spark 2026-11-28: "does not fall within the scope" |
| [QuotaCell](https://talk.nervos.org/t/11002) | On-chain caps + approved recipient per delegate; owner revokes | No | Per delegate | No (delegate signs) | **[source]** Talk topic (active to 2026-11-20) |
| FiberStream Pay ([11430](https://talk.nervos.org/t/11430)), Fiber Weir ([10723](https://talk.nervos.org/t/10723)), validating-fiber-signer ([11426](https://talk.nervos.org/t/11426)), FiberVPN ([11300](https://talk.nervos.org/t/11300)) | All off-chain (402 middleware, off-chain state machine — "On-chain Lock Script — NOT BUILT", channel signer, VPN quota daemon) | No | No | No | **[source]** the four topics and their repos; no on-chain script of their own. Spark rejected Fiber Weir (2026-09-30) and FiberVPN (2026-12-04) for overlap |
| **Autopay Vault** | **L1 lock script** | `since` per period | `provider_lock_hash` in args | **Yes, permissionless** | — |

**Positioning (changed by the re-scan).**
- **Autopay is not first.** CadencePay, another capstone of this same CKBuilders cohort, already enforces period + fixed recipient + permissionless keeper on L1, with 46 tests, and asks for review in CKBuilder-projects #52. CKAutomata does since-based recurring payments to a fixed recipient with a delayed open executor.
- **Verified differences from CadencePay:** (1) a custom **lock** that uses the input `since` field, so it needs no proxy lock and no header dep; (2) charge **up to** `amount`, not exactly `amount`; (3) a **relative** period, so a late keeper cannot charge several overdue periods back to back (CadencePay's `next_claim += interval` allows catch-up); (4) **xUDT** (CadencePay has no UDT code); (5) access per paid period in the 402 demo (Decision 9).
- **Decision 0 (W9 day 1, yours with Neon): continue with these differences, or pivot.** Whatever the choice, the README cites CadencePay and CKAutomata and credits the ideas taken from them.
- **The README must answer** the Spark rejections of on-chain spending ideas (FiberPass, CapKey, ServiceSeal, CKAutomata, 09–11/2026), above all ServiceSeal's "less practical than simply using CKB directly". A plain CKB transfer cannot give: **recurring charges without re-signing, a hard on-chain cap and recipient, and cancel at any time without anyone else**, for one concrete user (an API/SaaS provider, shown with the 402 demo).

**What to learn from each.**
- **CadencePay:** net the provider's payment against the provider's own inputs ("Netting stops someone counting the receiver's own recycled cell as a payment") → Decision 4; a minimum interval (100 blocks); a "close" that anyone may run when the balance can no longer pay one period, refunding everything to the subscriber (a fix for the 121 CKB reserve, 2.3 item 7).
- **CapKey:** successor at output 0 with no type script; a `spent > 0` guard; one exact error code per rejection test; a Limits section. *Avoid:* a lifetime budget in place of a period; counting the fee as spending.
- **FiberPass:** the reviewer's "how do users withdraw if the service dies" → a **rescue** path that needs no keeper. *Avoid:* a lock that limits nothing while a backend holds the rules; Lumos (deprecated, per the Spark reply).
- **Clasp:** README sections "Verify it yourself", "Real testnet proof", "What's real vs mocked" (`docs/REAL_VS_MOCKED.md`).
- **Trickle:** on-chain and off-chain code in separate packages; Dependabot and CI set up (its last 4 commits, 2026-11-02).
- **ServiceSeal:** the committee judged it against "simply using CKB directly". Autopay's answer has to be concrete and shown in the demo, not argued.

**Outside the roadmap.** The Fiber hackathon "Show me the use case" ([Talk 11371](https://talk.nervos.org/t/show-me-the-use-case-fiber-network-product-hackathon-announcement/11371)) closes "Friday 18 December 23:59 UTC", before the Capstone starts; "Only new projects are eligible"; "Infrastructure-focused projects are not eligible"; it asks for "a user-facing product on Fiber Network" → not a fit, skipped. Opportunity map ([Talk 10665](https://talk.nervos.org/t/ai-machine-payments-and-fiber-in-2026-an-opportunity-map-for-ckb-and-fiber-developers/10665)): 3 replies, all on 2026-08-26, none names a recurring-payment project. Fiber x402 [PR #1301](https://github.com/nervosnetwork/fiber/pull/1301) is still an open draft (last updated 2026-06-04). **[source]**

## 3. Design decisions

1. **Decision: args = `VaultConfig { provider_lock_hash: Byte32, owner_lock_hash: Byte32, amount: Uint64, period_since: Uint64 }`, a Molecule struct of 80 bytes, provider first.** Basis: the indexer finds vaults by args prefix (S2), the struct layout is fixed (S6). The subscriber view uses code-hash prefix and filters client-side (S2); write that limit in the README.
2. **Decision: `period_since` holds a full since encoding (relative, block metric).** The Lock accepts a collect only if the vault input's since: (a) `flags_is_valid()`, (b) is relative, (c) has the same metric as `period_since`, (d) `partial_cmp(period) ∈ {Equal, Greater}`; anything else is rejected with its own error code. Basis: 2.1 ckb-std, prototype in `vault-core-mutants`. Block metric, not timestamp: the unit is now known (seconds), but blocks give exact, deterministic tests on devnet (S1 boundary at base + N).
3. **Decision: exactly one input in the whole transaction may carry the vault code (same `code_hash` + `hash_type`), not just one in the group.** Basis: each script group runs once and sees the whole tx (RFC 0022), so two vaults with different args form two groups. Without this rule both groups could count the same payout output, and the keeper would keep the difference. Test: "two vaults, different groups, one shared payout" must fail with the specific code.
4. **Decision: collect-mode outputs.** Output 0 is the successor: same lock (code + args), capacity `== input − amount` (the fee cannot come from the vault), **no type script, empty data**. No other output carries the vault code. The provider's **net** receipt is `≥ amount`: capacity of outputs with `lock_hash == provider_lock_hash` **and no type script**, minus capacity of inputs with that lock hash (netting taken from CadencePay's `net_received`). Basis: output locks never run, so only these checks protect the owner (RFC 0022, iCKB); a type script on the successor or the payout could make the cell unspendable (2.3 item 4); successor at output 0 follows CapKey's code. Netting stops a provider cell that is spent and re-created in the same tx from counting as payment; Decision 3 stops two vaults from sharing one payout.
5. **Decision: owner mode = some input has `lock_hash == owner_lock_hash`.** That input's own lock checks the signature. Basis: the same pattern in CapKey (`input_with_lock_exists(&args.delegate_lock_hash)`) and FiberPass (`has_auth_input`) [source].
6. **Decision: rescue.** `cancel` can be built with only an RPC endpoint and the owner's key: a standalone `rescue` CLI, with an acceptance test that runs while the keeper is stopped.
7. **Decision: minimum amounts.** The SDK refuses `amount < 61 CKB` (a payout cell must exist on its own, 2.1) and warns that 121 CKB stay in the vault until cancel (2.3 item 7).
8. **Decision: the testnet deploy pins the binary by data hash, `data2` (VM 2), `depType: code`, no Type ID.** Basis: this is what `offckb deploy` without `--type-id` records (S5); Type ID would leave a code-replacement path in a lock that holds funds (Type ID docs, iCKB "deployed code is immutable"). Type ID only for devnet iteration.
9. **Decision: the provider grants access per paid period, not because a vault exists.** The create tx also pays the first period straight to the provider (a normal output, signed by the owner); each keeper charge extends access by one period from its commit block (read with `get_transaction`, used in all spikes). A top-up restarts the vault clock (2.3 item 3) but buys no access. The 402 demo enforces this. *Rejected alternative:* an absolute schedule kept in cell data (no drift, no reset). It needs data checks on every mode and lets a late keeper charge several overdue periods back to back; not worth it for the MVP.

## 4. Roadmap

About 10h per week. Each week has **exit criteria**; if they are not met, cut scope instead of slipping into the next week. The spikes planned for W9 are already done (section 2.2), and those 4h move to the core logic.

### Week 9 (report 2026-12-27) — Design, skeleton, core logic
- (0.5h) **Decision 0** (section 2.4): read CadencePay's contract and tests, then settle with Neon whether to continue with the listed differences or pivot. Record the answer in `design.md`.
- (1.5h) `capstone/docs/design.md`: threat model (subscriber, provider, keeper, attacker; include RBF and the top-up reset), cell layout, 4 flows (create / collect / cancel / top-up) in mermaid, invariants I1–I9 = Decisions 2–9, and the "why not a plain CKB transfer" answer.
- (0.5h) Copy `docs/capstone-spikes/` into `capstone/docs/spikes/`. Re-run `s1.cjs` once on the pinned versions to check the results still hold.
- (3h) Skeleton: `capstone/{contracts,schema,packages/sdk,keeper,app,demo-api}`; cargo workspace from ckb-script-templates; pnpm workspace; contract stub; CI with `make build test check clippy` on Rust 1.95.0 (the template's pin); Dependabot; pin ckb 0.208.0 / offckb 0.4.13 / Node 26 / Rust in a `VERSIONS.md` (the versions the spikes ran on; move up only after re-running the spikes).
- (3.5h) `vault-core` lib crate (`no_std`, host-tested): port the prototype, add owner mode and the output checks of Decision 4 as pure functions over plain structs, **one test per condition**, `cargo mutants` with 0 missed.
- (1h) Local build check with the clang 14 workaround from memory; record whether `make build` passes.
- **Exit:** design + diagrams, green CI, `vault-core` green with 0 missed mutants.

### Week 10 (report 2027-01-03) — On-chain
- (3h) Lock binary: a thin syscall layer (`load_script`, `load_input_since`, `QueryIter` over inputs and outputs) that fills the structs and calls `vault-core`.
- (4h) ckb-testtool tests, each asserting the exact error code: happy paths (owner cancel, partial withdraw, collect on time, collect late) and **at least 20 attack tests**: since = 0 / absolute / epoch metric / timestamp metric / reserved bits / below the period (raw `u64`, since CCC cannot build these); two vaults in one group; two vaults in different groups sharing a payout; another vault's input; wrong provider lock; payout with a type script; payout below `amount`; a provider cell recycled from the inputs counted as payment; successor with a different lock/args, not at output 0, with a type script, with data, with capacity ≠ input − amount (fee from the vault); a second vault output; no vault output; owner lock only on an output; `u64` overflow on `input − amount`.
- Mutation testing: `cargo mutants` on `vault-core` (0 missed) + a manual table M1–M6 for the syscall layer (remove each check, the tests must go red), as in Week 6.
- (1h) Deploy: devnet with `--type-id` for iteration; testnet with `offckb deploy --network testnet --target <bin> -o ./deployment --privkey-file <file> -y` (no `--type-id`, records `data2`), after funding the deployer from faucet.nervos.org. Record code_hash and tx hash.
- (1h) Replay one rejected tx: `dump_tx` → `ckb-debugger -f <file>`; measure cycles of a committed collect with `offckb debug --tx-hash <hash> --network testnet`.
- **Exit:** green tests, mutation results, script on testnet, tx hash.

### Week 11 (report 2027-01-10) — Off-chain and integration (MVP runs by the end of this week)
- (3h) `packages/sdk`: `createVault` (with the first-period payment, Decision 9), `topUp`, `cancel`, `collect`, `listVaults`; the TypeScript codec for `VaultConfig` from the same `.mol` schema as Rust.
- (1.5h) Devnet integration test with jest (template: `week-5/src/simple-lock/jest.devnet.config.cjs`): create → collect at tip < base + N − 3 rejected with `Immature` → wait → collect committed in a block ≥ base + N → cancel; a `rescue` test with the keeper stopped; a top-up test showing the clock restarts.
- (2.5h) Keeper: a Node loop (`@ckb-ccc/shell`, `SignerCkbPrivateKey`), `findCells` by provider prefix (S2), vault input + `completeFeeBy` (S3); idempotency key = outpoint + since; error classes from 2.3 item 6; logs with explorer links; the key only in `.env`.
- (2h) Next.js (`@ckb-ccc/connector-react`): subscriber page (create / top up / cancel), provider page (due vaults, income).
- (1h) `demo-api`: `GET /premium` returns `402` + the vault to create, and `200` only within a paid period (Decision 9); `pnpm demo` runs everything on devnet.
- **Exit (scope freeze):** end-to-end on testnet with tx hashes for create / collect / cancel. No new MVP features after this.

### Week 12 (report 2027-01-17) — Gated stretch, polish, showcase
- **Go/no-go gate (start of the week):** MVP end-to-end is stable + tests green + no P0 bugs. Re-scan prior art.
- **xUDT stretch (Mon–Wed, at most ~5h, hard cut on Thursday 2027-01-14):** the vault holds xUDT. The Lock reads the u128 LE amount from the first 16 bytes. The successor must have the **same type script** and amount `== input − amount`; xUDT allows burning (inputs ≥ outputs), so the Lock checks the exact amount itself. The payout must have the same type and an amount ≥ `amount`. The successor's CKB capacity stays the same (≥ 202 CKB), and the keeper supplies the payout cell's 142 CKB, which goes to the provider. Reuse the Week 6 `checked_add` helper (`week-6/src/ckb-udt/contracts/simple-udt/src/main.rs:119`). If it is not green by the cut, drop it and do not merge.
- README: problem, architecture, **"Verify it yourself"**, **"What is real vs simplified"** (recorded output + explorer links), **"Known limits"** (code-hash scan for subscribers, the 121 CKB reserve, clock restart on late charge or top-up, block metric only), threat model, testnet script addresses, exact versions and ports; `VERIFY.md` (commands + tx hashes so an outsider can check without reading code); a 3–5 minute video; the final report + retrospective; an introduction post for Nervos Talk; send it to Neon.
- **Exit:** README + diagram + video + VERIFY.md; the Capstone runs on testnet.

**After W12 (optional):** before applying to Spark, answer the three rejection reasons seen: out of scope (CapKey), overlap with a more complete project + deprecated stack (FiberPass), lacks general reference value + "less practical than simply using CKB directly" (ServiceSeal).

## 5. Main risks

| Risk | Mitigation |
|---|---|
| ckb-testtool does not check since | The node behaviour is pinned down by S1; the W11 devnet integration test checks it again on the real Lock |
| CCC cannot build bad-flag since values | These attack tests use raw `u64` in ckb-testtool |
| Owner keeps a vault alive but never chargeable (top-up resets the clock) | Decision 9: access per paid period |
| Hostile keeper attaches type scripts to the payout or successor | Decision 4 + attack tests |
| Keeper races the owner; RBF | Keeper treats `Unknown(OutPoint)` as "vault gone" and `PoolRejectedRBF` as "already pending", then moves on |
| Local Clang 14, templates need 18+ | The workaround in memory (`CLANG=clang`, `PATH=/usr/lib/llvm-14/bin:$PATH`), checked in W9; CI runs on GitHub runners |
| Local ckb 0.208.0 vs upstream v0.210.0 | Pin what the spikes ran on; re-run the spikes before any upgrade |
| Seen as "less practical than a plain CKB transfer" or as a duplicate | "Why on-chain" in design + README; re-scan prior art at the start of W12 |
| Overlap with CadencePay (same cohort) | Decision 0 on W9 day 1; cite and credit it in the README |
| About 40h of work | Go/no-go gate + a hard-cut stretch |

## 6. Reuse from this repo (paths checked)

- `docs/capstone-spikes/`: the spike scripts, the isolated-chain config, the S6 crate and the `vault-core` prototype.
- `week-6/src/ckb-udt`: Makefile (`build test check clippy fmt`), test structure, `dump_tx` replay, `checked_add`.
- `week-6/src/ckb-molecule`: `make generate`, `schema/token.mol`.
- `week-5/src/simple-lock`: `jest.devnet.config.cjs`, `pnpm-workspace.yaml` (`allowBuilds`), `.env.example`, `tests/helper.ts` (devnet client), `deployment/system-scripts.json`.
- `week-4/src/xudt`, `week-4/src/ccc-next-app` (CCC 1.24.0).
- [Report Template](Report%20Template.md) for the weekly reports.

## 7. Sources

- since and verification: [RFC 0017](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0017-tx-valid-since/0017-tx-valid-since.md), [RFC 0028](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0028-change-since-relative-timestamp/0028-change-since-relative-timestamp.md), [ckb transaction_verifier.rs](https://github.com/nervosnetwork/ckb/blob/develop/verification/src/transaction_verifier.rs), local crates `ckb-verification-1.2.1`, `ckb-script-1.2.1/src/verify_env.rs`, `ckb-std-1.1.0/src/since.rs`, `ckb-testtool-1.1.1/src/context.rs`
- Transaction model: [RFC 0022](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0022-transaction-structure/0022-transaction-structure.md), [capacity](https://docs.nervos.org/docs/tech-explanation/capacity), [RFC 0051](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0051-ckb2023/0051-ckb2023.md), [RFC 0025](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0025-simple-udt/0025-simple-udt.md), [RFC 0052](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0052-extensible-udt/0052-extensible-udt.md), [Type ID](https://docs.nervos.org/docs/script/type-id)
- Tooling: [ckb-script-templates CI](https://github.com/nervosnetwork/ckb-script-templates/blob/main/.github/workflows/rust.yml), [OffCKB](https://docs.nervos.org/docs/sdk-and-devtool/offckb), CCC 1.24.0 source in `node_modules/@ckb-ccc/core/src`, [testnet faucet](https://faucet.nervos.org/)
- Ecosystem: [Opportunity map 2026](https://talk.nervos.org/t/ai-machine-payments-and-fiber-in-2026-an-opportunity-map-for-ckb-and-fiber-developers/10665), [Fiber PR #1301](https://github.com/nervosnetwork/fiber/pull/1301), [Show me the use case](https://talk.nervos.org/t/show-me-the-use-case-fiber-network-product-hackathon-announcement/11371), [CadencePay (post)](https://talk.nervos.org/t/11137), [CadencePay (code)](https://github.com/Linnnetteseven/ckbuilders/tree/main/experiments/time-lock-script), [CKAutomata (Spark)](https://talk.nervos.org/t/11255), [CKAutomata (repo)](https://github.com/Hallab7/ckb-automata), [QuotaCell](https://talk.nervos.org/t/11002)
- Prior art: [CapKey (post)](https://talk.nervos.org/t/spark-program-capkey-spend-capped-sub-key-covenants-for-browser-dapps-and-ai-agents/11271), [CapKey (repo)](https://github.com/TeeYml/capkey), [FiberPass (post)](https://talk.nervos.org/t/spark-program-fiberpass-spending-permission-infrastructure-for-fiber-network/10679), [FiberPass vault lock](https://github.com/buidlLabs3/fiberpassbackend/tree/main/lockscripts/fiberpass-vault-lock), [ServiceSeal (post)](https://talk.nervos.org/t/spark-program-serviceseal-prepaid-utility-passes-on-ckb/11215), [ServiceSeal (repo)](https://github.com/DegenerateAlchemist/service-seal), [Clasp](https://github.com/Enoch208/Clasp), [Gone in 60ms results](https://talk.nervos.org/t/gone-in-60ms-fiber-network-infrastructure-hackathon-results/10671), [Trickle](https://github.com/LusoCryptoLabs/trickle), [Fiber Offers](https://github.com/nervosnetwork/fiber/discussions/1833)
- Security: [iCKB contracts audit](https://talk.nervos.org/t/ickb-contracts-revisited-old-code-new-audit/10225)
