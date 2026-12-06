# Capstone Roadmap — CKB Autopay Vault (Weeks 9–12)

> Vietnamese version: [Capstone Roadmap.vi.md](Capstone%20Roadmap.vi.md) (same content, section for section).
> Written 2026-12-06. Independent of the [CKBuilder Syllabus](CKBuilder%20Syllabus.md): based on primary-source research (RFCs, docs, code of related projects), not a re-run of the Syllabus week by week.
> Assumptions: **10h+/week**, preferred stretch goal is a **vault that holds xUDT**.

**Labels:** **[verified]** = read at the primary source; **[needs spike]** = docs do not confirm it, must be tried in Week 9; **[analysis]** = my own reasoning, must be backed by a test.

## 1. What the Capstone is

**CKB Autopay Vault**: a vault cell guarded by a custom Lock Script. *Anyone* (a keeper) can charge at most `amount` per `period` to a fixed **provider**; the **owner** (subscriber) can cancel and withdraw at any time without anyone else's help.

CKB has no `approve/allowance`, so recurring charges normally mean the wallet signs every time, or the keys go to a service. The vault lets the owner pre-fund it and keeps the rules (cap, period, recipient) **inside a script on L1**, not in anyone's backend.

Report days (Sundays): W9 = 2026-12-27, W10 = 2027-01-03, W11 = 2027-01-10, W12 = 2027-01-17.

## 2. Research findings

### 2.1 Foundations

- **[verified]** `since` (RFC 0017 and 0028, both "Active"): bit 63 = relative; bits 62–61 = metric (00 block, 01 epoch, 10 timestamp); low 56 bits = value. The base of a relative since is the block that committed the transaction which created the input cell. **The node rejects a transaction whose since is not yet satisfied**; the Lock only has to reject a weak or wrong `since`.
- **[verified]** ckb-std 1.1 provides `Since` (`is_relative`, `flags_is_valid`, `PartialOrd` returning `None` for mixed kinds) and `high_level::load_input_since`.
- **[verified]** `ckb-testtool` does **not** check since at consensus level (`verify_tx` only runs scripts, with a fixed `number(0)` environment). "Charging too early is rejected by the node" must be checked with an **integration test on devnet**.
- **[verified]** The unit of the timestamp metric is unclear (RFC 0028 suggests ms, ckb-std suggests s) → **the MVP uses the block-number metric**; timestamp only if time remains.
- **[verified]** OffCKB: `offckb deploy --network devnet|testnet --target <bin> --output ./deployment [--type-id]`; writes `deployment.toml`, `migrations/*.json`, `scripts.json`.
- **[verified]** ckb-script-templates ships `.github/workflows/rust.yml` (Rust 1.95.0, `make build test check clippy`) and requires Clang ≥ 18.
- **[verified]** iCKB audit: output locks never run; test every branch; mutation-test the test suite itself (229 of 231 mutants caught); "deployed code is immutable, do not assume an upgrade path".

### 2.2 To be settled by spikes in Week 9

| # | Question | Status |
|---|---|---|
| S1 | What exactly does the node say when an early collect is submitted; does it pass after mining N blocks? | **[needs spike]** most important |
| S2 | CCC `findCells` with `scriptSearchMode: "prefix"` on args; `findCellsByLock` takes a full lock only; paging and `limit` | **[needs spike]** |
| S3 | Keeper pays the fee with `completeInputsByCapacity(keeperSigner)` + `completeFeeBy` when the vault input is added by hand; set `since` on `CellInput`; `depType` `code` vs `depGroup` for a single binary | **[needs spike]** |
| S4 | Does CCC have a devnet client (custom RPC URL)? Is `Script.hash()` available? Is there a `.since()` setter on `CellInput` in ckb-testtool? | **[needs spike]** |
| S5 | `offckb deploy` on testnet: key/funding flags, how to read `scripts.json`; pin the binary with `data1` or `data2` (FiberPass uses `data2`) | **[needs spike]** |
| S6 | Does the Molecule-generated code compile inside a `no_std` contract (Week 6 needed edition 2021 for the schema crate); if not, read args with manual slicing | **[needs spike]** |

### 2.3 Prior art (code or primary posts read)

| Project | Where the cap is enforced | Period | Fixed recipient | Third-party keeper | Verification level and status |
|---|---|---|---|---|---|
| [CapKey](https://github.com/TeeYml/capkey) | L1 lock: per-tx cap + lifetime budget (state in cell data); `spent` includes the fee | No (does not use `since`) | No (README: "recipient is not restricted") | No (the delegate must sign) | **Code read:** `main.rs` + 12 tests. Repo created 11-17, 5 commits, unaudited. Spark rejected 11-28 ("out of scope") |
| [FiberPass](https://github.com/buidlLabs3/fiberpassbackend) | Off-chain backend ("backend checks are the source of truth"). Lock `fiberpass-vault-lock` **only** checks an auth input (owner refund / operator payout) and a nonce; **it checks neither amount nor recipient**, so the operator can drain it | Off-chain schedule | Off-chain | Operator's worker | **Lock code + docs read.** Testnet deploy with `data2` on 07-11; no test directory found for the lock. Spark rejected 09-10 (overlaps Clasp, uses Lumos) |
| [ServiceSeal](https://talk.nervos.org/t/spark-program-serviceseal-prepaid-utility-passes-on-ckb/11215) | Type script on a pass cell; every debit needs terminal **and** customer signatures | No | No | No (needs a signer) | **Post read**, repo not opened. Spark rejected 11-28: "lacks general reference value", "less practical than simply using CKB directly" |
| [Clasp](https://github.com/Enoch208/Clasp) | 10-step policy engine + gateway, off-chain; **the repo has no Rust/contract files** | Unclear | Allowed recipients (off-chain) | n/a | **Repo structure + README read.** 1st in the Wallet & Payment UX category and overall winner of "Gone in 60ms" ([results](https://talk.nervos.org/t/gone-in-60ms-fiber-network-infrastructure-hackathon-results/10671)). "178 tests" is self-reported, not re-run |
| [Trickle](https://github.com/LusoCryptoLabs/trickle) | Payer-side session (Fiber keysend), "no cell, no on-chain state" | `maxRate` per second | Payee in the grant | No | README and structure read, **source not read**; 5 commits, MIT |
| [Fiber Offers](https://github.com/nervosnetwork/fiber/discussions/1833) | Merchant-signed offer, off-chain, no script | Has recurring terms (details in another repo, not read) | Merchant | Merchant node | Discussion read (12-04, no replies yet) |
| **Autopay Vault** | **L1 lock script** | `since` per period | `provider_lock_hash` in args | **Yes, permissionless** | — |

**Positioning.**
- In what I read, no project enforces **period + fixed recipient + permissionless keeper** together on L1. Closest in code: CapKey (no period, no destination) and FiberPass's lock (no amount limit, you must trust the operator).
- **Do not claim "first".** Four recent posts were seen by title only (FiberStream Pay 11430, Fiber Weir 10723, validating-fiber-signer 11426, FiberVPN 11300), and the field moves fast (5 related posts in the last 2 weeks) → **re-scan at the start of W9 and the start of W12**.
- **The README must answer:** the three on-chain "spend permission" projects (FiberPass, CapKey, ServiceSeal) were all rejected by Spark in 09–11/2026, and ServiceSeal was called "less practical than simply using CKB directly". What a plain CKB transfer cannot do: **recurring charges without re-signing, a hard on-chain cap, and the owner cancelling at any time without anyone else**, tied to one concrete user (an API/SaaS provider through the 402 demo).

**What to learn from each.**
- **CapKey:** successor at output 0; `spent > 0` guard; `assert_code` checks the exact error code in every rejection test; a Limits section; tests for another vault's input, two vaults in one tx, `u64` boundaries. *Avoid:* a lifetime budget in place of a period; counting the fee in `spent`.
- **FiberPass:** idempotency keys + failure codes; an explorer link on every receipt; a reviewer asked "how do users withdraw if the service dies" → build a **rescue** path independent of the keeper. *Avoid:* a lock that limits nothing while a backend holds the rules; Lumos.
- **Clasp (README structure):** "Verify it yourself in 30 seconds", "Real testnet proof", "Security Lab" (attack it and watch it get rejected), a "What's real vs simplified" table. This is the spirit of Spark's "how to verify".
- **Trickle:** separate on-chain and off-chain packages, a one-command mock-first demo, pinned versions, CI + Dependabot from week one.
- **2020 micro payment post** ([Talk 4979](https://talk.nervos.org/t/a-design-for-timestamp-oracle-on-ckb/4979)): no concrete lock design; it only suggests a "wait period" to protect the provider and rewards for whoever updates. Autopay's keeper gets no reward (the provider runs the keeper because the provider gets paid): say so in the README.

**Outside the roadmap.** The Fiber hackathon "Show me the use case" ([Talk 11371](https://talk.nervos.org/t/show-me-the-use-case-fiber-network-product-hackathon-announcement/11371)) closes **2026-12-18**, before the Capstone starts, accepts only new projects, excludes "infrastructure", and requires Fiber → not a fit, skipped. Opportunity map: only 3 replies after 08-22, none names a project; Fiber x402 PR #1301 is still a Draft (last push 06-04).

**Not verified:** the source of Clasp and Trickle, the ServiceSeal repo, the Fiber Offers spec; self-reported figures (178 tests, 38,085 cycles) were not re-run; a Spark rejection is not a technical review. I did not build or run the tests of any repo.

## 3. Design decisions

1. **Provider first in args:** `VaultConfig { provider_lock_hash(32), owner_lock_hash(32), amount: u64, period_since: u64 }` = 80 bytes. The indexer only searches by args *prefix*, so a keeper can scan "every vault that pays provider P". The subscriber view scans by code hash and filters client-side (state this limit in the README). **[needs spike S2]**
2. **`period_since` stores the full `since` encoding** (relative + block metric); the Lock compares `input_since >= period_since` with `Since::partial_cmp` and rejects on `None`. **[API verified in ckb-std; needs tests]**
3. **Exactly one vault input in the whole transaction** (not just in the group). Unlike CapKey (which counts only GroupInput because it has no payout check): Autopay checks the payout, so two vaults with different args paying the same provider could share one output to satisfy both checks (double-counting across groups) and the keeper pockets the difference. Consequence: a keeper charges one vault per transaction. **[analysis; test in W10]**
4. **Successor at output 0** (borrowed from CapKey), and no other output carries the vault lock: same lock + args, capacity `== input − amount` (the fee must not come from the vault), **no type script, empty data** (otherwise the provider could attach a type script that always fails and lock the owner's funds forever). Outputs paying the provider total `>= amount` in capacity. **[analysis; successor-at-output-0 read in CapKey's code]**
5. **Owner mode** = an input carrying `owner_lock_hash` is present (delegates to the wallet's own lock; CapKey and FiberPass both use this pattern). **[verified in both projects' code]**
6. **Rescue path:** `cancel` must be buildable with only an RPC endpoint and the owner's key, no keeper or backend (a standalone `rescue` CLI with an acceptance test). **[design]**
7. **Minimum amounts:** payout cell ≥ 61 CKB; vault ≈ 121 CKB (8 + 32 + 1 + 80). **[calculation]**
8. **The final deploy pins the binary by hash (`data1` or `data2`, immutable).** Type ID is for devnet iteration only (Type ID guarantees uniqueness only; whoever can unlock the code cell can replace the code, so a lock that holds funds should not carry a hidden upgrade path). **[needs spike S5]**

## 4. Roadmap

About 10h per week. Each week has **exit criteria**; if they are not met, cut scope instead of slipping into the next week.

### Week 9 (report 2026-12-27) — Design, spikes, skeleton
- (2h) `capstone/docs/design.md`: threat model (subscriber, provider, keeper, attacker), cell layout, 4 flows (create / collect / cancel / top-up) drawn in Excalidraw or mermaid, invariant list I1–I8, and the "why not a plain CKB transfer" answer.
- (4h) **Spikes S1–S6**, one entry each in `capstone/docs/spikes.md` (question → command run → result).
- (3h) Skeleton: `capstone/{contracts,schema,packages/sdk,keeper,app,demo-api}`; a cargo workspace from ckb-script-templates; a pnpm workspace; a contract stub; CI running `make build test check clippy`; Dependabot; pinned CKB/OffCKB/Node/Rust versions.
- (1h) Re-scan Talk/GitHub (the four posts seen by title only, anything after 12-06); update the prior art table.
- **Exit:** design + diagrams, spike notes answering S1–S6, green CI, the prior art table settled.

### Week 10 (report 2027-01-03) — On-chain
- (4h) Lock: split a pure `validate()` (a `no_std` lib crate, testable on the host) from a thin syscall layer; the Owner and Collect branches.
- (4h) Tests: happy paths (owner cancel, partial withdraw, collect on time, collect late) + **at least 17 attack tests**, each asserting the exact error code (CapKey's `assert_code` style): since = 0 / absolute / wrong metric / below the period; two vaults in one group; two vaults in different groups sharing an output; another vault's input; wrong provider lock; successor with a different lock/args or not at output 0; successor with a type script or data; capacity drained through the fee; owner lock only on an output; overflow and `u64` boundaries; two vault outputs; missing vault output.
- Mutation testing: a manual table M1–M6 as in Week 6 (remove each check, the tests must go red); optionally `cargo-mutants` on the lib crate (not checked that it runs).
- (1h) Deploy to devnet, then testnet with OffCKB; record the code_hash and tx hash.
- (1h) Replay a rejected tx with `ckb-debugger` and measure cycles.
- **Exit:** green tests, mutation table, script on testnet, tx hash.

### Week 11 (report 2027-01-10) — Off-chain and integration (MVP runs by the end of this week)
- (3h) `packages/sdk`: `createVault`, `topUp`, `cancel`, `collect`, `listVaults`; a TypeScript Molecule codec generated from the same schema as Rust.
- (1.5h) Devnet integration test with jest (template: `week-5/src/simple-lock/jest.devnet.config.cjs`): create → early collect rejected → mine blocks → collect OK → cancel; plus a `rescue` test with the keeper stopped.
- (2.5h) Keeper: a Node loop (`@ckb-ccc/shell`, `SignerCkbPrivateKey`), idempotency key = outpoint + since (a retry never charges one period twice), error classification (not due / cancelled / out of fee funds), tolerate races with the owner, logs with explorer links, a Dockerfile, the key only in `.env`.
- (2.5h) Next.js (`@ckb-ccc/connector-react`): a subscriber page (create / top up / cancel) and a provider page (due vaults, income); deploy on Vercel.
- (1h) `demo-api`: `GET /premium` returns `402` + the vault to create, and `200` once a live vault pays the right provider; `pnpm demo` runs everything on devnet (mock-first, no testnet needed).
- (0.5h, if time remains) `pnpm attacks`: replay the attack suite on devnet and print the rejection codes (a small version of Clasp's "Security Lab").
- **Exit (scope freeze):** an end-to-end run on testnet with tx hashes for create / collect / cancel. No new MVP features after this.

### Week 12 (report 2027-01-17) — Gated stretch, polish, showcase
- **Go/no-go gate (start of the week):** MVP end-to-end is stable + tests green + no P0 bugs. Re-scan prior art once more.
- **xUDT stretch (Mon–Wed, at most ~5h, hard cut on Thursday 2027-01-14):** the vault holds xUDT; the Lock reads a u128 LE amount (reuse the Week 6 `checked_add` helper) and requires the payout and the successor to carry the same type script; xUDT itself conserves totals. If it is not green by the cut, drop it and do not merge.
- README in the Clasp/Trickle shape: problem, architecture, **"Verify it yourself in 30 seconds"**, **"What is real vs simplified"** (recorded output + explorer links), **"Known limits"**, threat model, testnet script addresses, how to run with exact versions and ports; `VERIFY.md` (commands + tx hashes so an outsider can check without reading code); a 3–5 minute video; the final report + 3-month retrospective; an introduction post for Nervos Talk; send it to Neon.
- **Exit:** README + diagram + video + VERIFY.md; the Capstone runs on testnet.

**After W12 (optional):** if you apply to Spark, the three rejection reasons seen were out of scope, overlap with an existing project / outdated stack, and "less practical than using CKB directly"; bring an answer to all three.

## 5. Main risks

| Risk | Mitigation |
|---|---|
| Unit of the timestamp since is unclear | The MVP uses the block metric |
| testtool does not check since | Devnet integration test (W11) + S1 (W9) |
| CCC API unconfirmed | Spikes S2–S3 right in W9 |
| Local Clang 14, templates need ≥ 18 | The workaround in memory (`CLANG=clang`, `PATH=/usr/lib/llvm-14/bin:$PATH`); CI on a runner with a newer Clang |
| Keeper races the owner | Keeper ignores dead-cell errors and retries next loop |
| Seen as "less practical than a plain CKB transfer" or as a duplicate | A "why on-chain" section in design + README; re-scan prior art in W9 and W12 |
| About 40h of work | Go/no-go gate + a hard-cut stretch |

## 6. Reuse from this repo

- `week-6/src/ckb-udt`: Makefile, test structure, mutation test, `checked_add` helper.
- `week-6/src/ckb-molecule`: `make generate`, `schema/token.mol`.
- `week-5/src/simple-lock`: jest devnet (`jest.devnet.config.cjs`), `pnpm-workspace.yaml` (`allowBuilds`), `.env.example`.
- `week-4/src/xudt` and `week-4/src/ccc-next-app`: CCC + Next.js.
- [Report Template](Report%20Template.md) for the weekly reports.

## 7. Sources

- since: [RFC 0017](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0017-tx-valid-since/0017-tx-valid-since.md), [RFC 0028](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0028-change-since-relative-timestamp/0028-change-since-relative-timestamp.md), [ckb-std since.rs](https://docs.rs/crate/ckb-std/latest/source/src/since.rs)
- Tooling: [ckb-testtool Context](https://docs.rs/ckb-testtool/latest/ckb_testtool/context/struct.Context.html), [ckb-script-templates CI](https://github.com/nervosnetwork/ckb-script-templates/blob/main/.github/workflows/rust.yml), [OffCKB](https://docs.nervos.org/docs/sdk-and-devtool/offckb), [CCC docs](https://docs.ckbccc.com/en/docs/concepts/transaction)
- Ecosystem: [Opportunity map 2026](https://talk.nervos.org/t/ai-machine-payments-and-fiber-in-2026-an-opportunity-map-for-ckb-and-fiber-developers/10665), [Spark Q2 2026](https://talk.nervos.org/t/spark-program-q2-2026-what-the-ecosystem-is-building/10396), [Spark mini-grant](https://talk.nervos.org/t/spark-program-mini-grant-initiative/8752), [Fiber PR #1301](https://github.com/nervosnetwork/fiber/pull/1301), [Show me the use case](https://talk.nervos.org/t/show-me-the-use-case-fiber-network-product-hackathon-announcement/11371), [2020 micro payment post](https://talk.nervos.org/t/a-design-for-timestamp-oracle-on-ckb/4979)
- Prior art: [CapKey (post)](https://talk.nervos.org/t/spark-program-capkey-spend-capped-sub-key-covenants-for-browser-dapps-and-ai-agents/11271), [CapKey (repo)](https://github.com/TeeYml/capkey), [FiberPass (post)](https://talk.nervos.org/t/spark-program-fiberpass-spending-permission-infrastructure-for-fiber-network/10679), [FiberPass vault lock](https://github.com/buidlLabs3/fiberpassbackend/tree/main/lockscripts/fiberpass-vault-lock), [Clasp](https://github.com/Enoch208/Clasp), [Trickle](https://github.com/LusoCryptoLabs/trickle), [ServiceSeal](https://talk.nervos.org/t/spark-program-serviceseal-prepaid-utility-passes-on-ckb/11215), [Fiber Offers](https://github.com/nervosnetwork/fiber/discussions/1833)
- Security and deploy: [iCKB contracts audit](https://talk.nervos.org/t/ickb-contracts-revisited-old-code-new-audit/10225), [Type ID (Script course class 6)](https://docs.nervos.org/docs/script-course/intro-to-script-6)
