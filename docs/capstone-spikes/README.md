# Capstone spikes (run 2026-12-06)

Evidence behind every **[run]** label in [Capstone Roadmap.en.md](../Capstone%20Roadmap.en.md) / [.vi.md](../Capstone%20Roadmap.vi.md).
Each spike: question → command → recorded output.

## Isolated chain (does not touch the offckb devnet)

The node scripts run against a **separate** dev chain on `127.0.0.1:38114`, built from offckb's devnet config but with an empty data dir, so the persistent devnet in `~/.local/share/offckb-nodejs/devnet` is never touched.

```bash
X=/tmp/s1chain; mkdir -p $X
B=~/.local/share/offckb-nodejs
cp -r $B/devnet/specs $B/devnet/default.db-options $X/
cp chain/ckb.toml chain/ckb-miner.toml $X/          # ports 38114/38115/38116, miner 1 block/s
setsid nohup $B/bins/0.208.0/ckb run   -C $X > $X/run.log   2>&1 &
setsid nohup $B/bins/0.208.0/ckb miner -C $X > $X/miner.log 2>&1 &
```

Versions: ckb 0.208.0, offckb 0.4.13 (0.5.0 checked for the deploy code path), CCC `@ckb-ccc/core` 1.24.0 (from `week-4/src/ccc-next-app/node_modules`), Node v26.13.0, Rust 1.98.1. Keys are offckb's public devnet keys (not secrets). Stop with `kill` on the two PIDs.

## S1: an early collect against a real node (`s1.cjs`, `s1c.cjs`)

`node s1.cjs`: create a cell, then spend it with input `since = 0x800000000000000a` (relative, block metric, 10), retrying at every new tip.

```
tx1 0x68e4…b784 committed in block 249
since = 0x800000000000000a
tip 249 (tip-base=0) rejected: Client request error TransactionFailedToVerify: Verification failed Transaction(Immature(Inputs[0]): the transaction is immature because of the since requirement)
… (same for tip-base 1..6)
ACCEPTED at tip 256 (tip-base=7); committed in block 259 (commit-base=10)
```

The pool checks a submitted tx against the block it expects to commit in, `tip + 1 + proposal_window.closest()` = tip + 3 (`ckb-script` 1.2.1 `src/verify_env.rs`, `TxVerifyEnv::block_number`; `TX_PROPOSAL_WINDOW = ProposalWindow(2, 10)` in `ckb-chain-spec`). So a relative-block since of N lets the spending tx **commit in block ≥ base + N**, and the pool accepts it from tip = base + N − 3.

`node s1c.cjs`: invalid flags, sent with raw `send_transaction` on an `always_success` cell, 15 blocks after creation (CCC cannot build these: `Since.from(...).toNum()` re-encodes the value, which drops bit 56, and it throws on metric `0b11`):

```
reserved-bit-56 0x810000000000000a at tip-base=15: TransactionFailedToVerify: Verification failed Transaction(InvalidSince(Inputs[0]): the since field is invalid)
metric-0b11 0xe00000000000000a at tip-base=15: TransactionFailedToVerify: Verification failed Transaction(InvalidSince(Inputs[0]): the since field is invalid)
relative-block-10 (valid) 0x800000000000000a at tip-base=15: ACCEPTED 0xac85…6f
```

Matches `ckb-verification` 1.2.1 `SinceVerifier::verify`: a non-zero since with bad flags gives `InvalidSince` before any time check. In the same file, the timestamp value is multiplied by 1000 (`value.checked_mul(1000)`), so **the timestamp metric is in seconds** and the headers are in ms.

## S2 + S3: indexer prefix search, keeper pays the fee (`s23.cjs`)

Three `always_success` cells with 80-byte `VaultConfig` args (two pay provider P, one pays someone else), then a keeper collect.

```
args length bytes: 80
S2 prefix(provider) -> [ '0xd69d3621:0', '0xd69d3621:1' ] (limit=2 paging)
S2 findCellsByLock(prefix-only args) -> 0 cells (exact mode)
S2 prefix(code hash only, args 0x) -> [ 0n, 1n, 2n ]
S3 keeper inputs added: 0+1, change=true; inputs=2, outputs=3
S3 output caps: [ '239', '61', '41999999.99999278' ] since[0]=0x8000000000000005
S3 collect ACCEPTED 0x5dc2…c056, committed block 402 (commit-base=6)
```

CCC source (1.24.0): `findCellsByLock` passes `scriptSearchMode: "exact"` (`client/client.ts`); `completeInputsByCapacity` counts the inputs already in the tx (`getInputsCapacity`) before adding the signer's cells; `CellInput.since` is a field set from `CellInputLike.since`; `Script.hash()` comes from `Entity.Base` (`codec/entity.ts`). By default `sendTransaction` refuses a fee rate above 10,000,000 shannons/KB ("Max fee rate exceeded limit 10000000").

## Keeper races (`race.cjs`)

```
dead outpoint: TransactionFailedToResolve: Resolve failed Unknown(OutPoint(0x5af4…00000000))
first spend: 0x7591…6a09
second spend (same fee, pending conflict): PoolRejectedRBF: RBF rejected: Tx's current fee is 1000000, expect it to >= 1000364 to replace old txs
third spend (higher fee): ACCEPTED (replaced the pending one) 0xd0f2…48f9
```

The node replaces a pending tx with a conflicting one that pays a higher fee (RBF).

## S6: Molecule code in a `no_std` RISC-V crate (`s6-molecule-nostd/`)

Updated 2026-12-08: `amount` changed from `Uint64` to `Uint128` (88 bytes total) to match RFC 0052 `u128` token amounts.

```bash
cd s6-molecule-nostd
moleculec --language rust --schema-file vault.mol > src/generated.rs   # moleculec 0.9.2
cargo build --release --target riscv64imac-unknown-none-elf            # Finished (edition 2024, molecule default-features = false)
cargo test                                                              # test t::layout ... ok
```

`VaultConfigReader::TOTAL_SIZE = 88`; fields at `[0..32]`, `[32..64]`, `[64..80]` (`amount: Uint128`, tested with `20 × 10^18 > u64::MAX`), `[80..88]` (`period_since: Uint64`). `from_slice` rejects any other length.

## Pure `validate()` + mutation testing (`vault-core-mutants/`)

A `no_std` lib built on `ckb-std` 1.1 (`default-features = false`), tested on the host:

```
cargo test        -> test result: ok. 10 passed
cargo mutants     -> 12 mutants tested in 6s: 2 missed, 10 caught     (cargo-mutants 27.1.0)
MISSED src/lib.rs:11:28: replace || with && in check_collect
MISSED src/lib.rs:11:48: replace || with && in check_collect
```

The two misses are real gaps: each bad-since test breaks more than one condition at once. W10 needs one test per condition.

**Follow-up (2026-12-06 and 2026-12-08).** The misses have a precise cause. When `period_since` in the args is a valid relative since, the check `s.flags() != p.flags()` already implies (a) `flags_is_valid` and (b) `is_relative`. So (a) and (b) only matter when the **args themselves are malformed**, which a lock cannot reject at creation. In the 2026-12-08 update, `check_since` also enforces block metric (`LockValue::BlockNumber(v)`) and `v > 0` on `period_since`, `amount` is `u128` across both modes (cleanly rejecting `amount > u64::MAX` in CKB collect and allowing CKB close), and `check_close_udt` was added for xUDT close:

```
cargo test        -> test result: ok. 37 passed
cargo mutants     -> 29 mutants tested in 17s: 29 caught
```

Review 5 follow-up (2026-12-08): added `input_data_empty: bool` (`Error::BadInputData = 16`) to `check_collect` so CKB `collect` and `close` remain strictly disjoint when a misconfigured CKB vault carries non-empty data:

```
cargo test        -> test result: ok. 39 passed; 0 failed
```

(Re-run under `cargo-mutants` in W9.)

In the same crate, `Since::partial_cmp` returned `Some(Equal)` for a since with reserved bit 56 set (`flags_is_valid() == false`), so the Lock must call `flags_is_valid()` itself.

Occupied capacity (CCC `CellOutput.occupiedSize`, re-run 2026-12-08): vault with 88-byte args = **129 bytes**; secp256k1 payout = **61**; xUDT vault = **210** (32-byte xUDT args) / **214** (36-byte args); xUDT payout to a secp256k1 lock = **142** / **146**.

## CadencePay payout probe (`cadencepay-probe/`)

Question: does CadencePay v3 accept a claim whose payout to the recipient carries a type script the keeper chose? Its `net_received` counts outputs by lock hash only (`contracts/cadencepay/src/main.rs`, commit `8cd6705`, 2026-11-07).

```bash
git clone --depth 1 https://github.com/Linnnetteseven/ckbuilders && cd ckbuilders/experiments/time-lock-script
# add contracts/output-only (output-only.rs + output-only.Cargo.toml, Makefile copied from contracts/cadencepay),
# add it to the workspace members, append probe_test.rs to tests/src/cadencepay_v3.rs
export CLANG=clang PATH=/usr/lib/llvm-14/bin:$PATH
make build
cargo test -p tests --release probe_ -- --nocapture
cargo test -p tests --release cadencepay_v3
```

```
PROBE claim with trapped payout: Ok("ACCEPTED")
PROBE creator spends payout: Err("Script(TransactionScriptError { source: Inputs[0].Type, cause: ValidationFailure: see error code 66 … })")
test result: ok. 47 passed; 0 failed   (the 46 upstream tests + the probe)
```

`output-only` accepts the cell when it is created and returns 66 when it is spent. A keeper can attach it to the payout, so the claim passes and the recipient can never spend what it was paid. Autopay's Decision 4 (payout must have no type script) closes this. Nothing was posted upstream.

## xUDT in a vault collect (`xudt-vault/`)

Question: which collect transactions does the real xUDT binary accept? The binary is offckb's devnet `specs/xudt` (sha256 `e9b92e57…8239349`, 33,696 bytes, the code behind devnet `xudt` in `week-5/.../system-scripts.json`). The vault lock is `always_success`, so these tests show only xUDT's own rules.

```bash
cd xudt-vault && cargo test --release -- --nocapture     # ckb-testtool 1.1.1
```

```
xUDT 1000 -> 900 + 100: Ok(21752)
xUDT 1000 -> 900 + 50 (burn 50): Ok(21752)
xUDT 1000 -> 900 + 200 (mint 100): Err(… Inputs[0].Type … error code -52 …)
xUDT (36-byte args) split: Ok(21763); burn: Ok(21763); mint is_err: true
xUDT 0-token close -> plain CKB refund: Ok(20648)
test result: ok. 5 passed
```

xUDT accepts an exact split **and a burn**, rejects only inflation, both with 32-byte args and with the 36-byte args (issuer lock hash + flags `00000000`) that `week-4/src/xudt/lib.ts` `issueToken` uses, and accepts closing a 0-token vault cell into a plain CKB output (no type script). So the Autopay lock must check the successor's token amount exactly (Decision 10), and xUDT close can return plain CKB cleanly when 0 tokens remain (Decision 11).

Occupied capacity (CCC `CellOutput.occupiedSize`, vault args 88 bytes): xUDT vault **210 CKB** with 32-byte xUDT args, **214 CKB** with 36-byte args; xUDT payout to a secp256k1 lock 142 / **146 CKB**. The successor keeps the vault's CKB capacity; the payout's capacity comes from the keeper.

The same session also ran CadencePay's 46 upstream tests, all green, including `close_refunds_subscriber_when_balance_below_amount` and `close_rejects_while_balance_sufficient` (see the CadencePay probe above). Decision 11 copies that close rule.

## Risk checks for xUDT in the core and close (2026-12-06; updated 2026-12-08)

### Risk 1: the lock cannot tell whether a vault's token is real xUDT (`r1-token-filter.cjs`)

One tx (isolated chain) makes four cells with an `always_success` lock whose 80-byte args start with provider `P`: A = xUDT `T` (args = issuer hash, 32 B), B = xUDT `T36` (issuer hash + flags `00000000`, 36 B), C = a fake token (`always_success` as the type, same 16-byte data), D = no type. Then the keeper's searches:

```
prefix(P), no filter          -> [ 'A(T)', 'B(T36)', 'C(fake)', 'D(none)' ]
filter.script = T             -> [ 'A(T)', 'B(T36)' ]
filter.script = T36           -> [ 'B(T36)' ]
filter.script = xUDT code, 0x -> [ 'A(T)', 'B(T36)' ]
filter T + scriptLenRange[65,66) -> [ 'A(T)' ]
filter T, then type.eq(T) client-side -> [ 'A(T)' ]
```

`filter.script` matches by **prefix** ("if search script type is lock, filter cells by type script prefix", `ckb-jsonrpc-types` 1.2.1 `src/indexer.rs`), so a token whose args extend another token's args is returned too. The keeper must compare the whole type script itself.

### Risk 2: xUDT allows burning (`xudt-vault/lock/`)

`vault-udt-proto` is a lock that holds only the Decision 10 checks (updated 2026-12-08: args = provider lock hash ‖ `amount` u128 LE = 48 bytes; zero-heap `load_cell_type_hash` + 16-byte stack `syscalls::load_cell_data` in `sum_for` + zero-alloc `load_data_len` pre-check on `Output[0]`; no owner mode, since or close). Build it first, then run it beside the real xUDT binary:

```bash
cd xudt-vault/lock && RUSTFLAGS="-C target-feature=+zba,+zbb,+zbc,+zbs -C passes=lower-atomic" \
  TARGET_CC=clang TARGET_AR=llvm-ar PATH=/usr/lib/llvm-14/bin:$PATH \
  cargo build --target=riscv64imac-unknown-none-elf --release
cd .. && cargo test --release lock_proto -- --nocapture
```

```
exact split 200e18 -> 180e18 + 20e18 (u128 > u64::MAX): ACCEPTED (58636 cycles)
exact split with vault at Inputs[1]: ACCEPTED (58636 cycles)
successor burn 200e18 -> 170e18 + 20e18: REJECTED by Inputs[0].Lock, code 6
payout burn 200e18 -> 180e18 + 10e18: REJECTED by Inputs[0].Lock, code 8
payout in another token U (keeper's own U): REJECTED by Inputs[0].Lock, code 8
successor without type: REJECTED by Inputs[0].Lock, code 4
successor CKB capacity 210 -> 209: REJECTED by Inputs[0].Lock, code 5
provider's own T cell recycled as payout: REJECTED by Inputs[0].Lock, code 8
charge merged into provider's T cell 100e18 -> 120e18: ACCEPTED (66345 cycles)
successor extra tail data rejected before alloc: REJECTED by Inputs[0].Lock, code 7
successor data shorter than 16 bytes: REJECTED by Inputs[0].Lock, code 10
```

xUDT alone accepts both burns (section above); the lock rejects them. Switching to `load_cell_type_hash` + stack 16-byte `load_amount_16` + zero-alloc `load_data_len` cut cycles from 72,083 → 70,858 → **58,636** (and 85,291 → 83,042 → **66,345** on merge).

### Risk 3: anyone can close a low vault (`vault-core-mutants/` `check_close` & `check_close_udt`)

The proposal: a close needs the same since as a collect, so it is possible only when a charge is due and cannot be paid. 22 close tests (grace not over, each bad since, misconfigured args including zero period and non-block metrics, `amount > u64::MAX`, non-empty data on CKB vault input keeping collect & close disjoint, balance exactly one charge, partial CKB/token refund, 0-token xUDT plain-CKB refund, refund with extra). Results are in the follow-up above: 39 tests pass (`cargo mutants` 29 of 29 caught on the 37-test base; re-run in W9). The node side of the since rule is S1.

### Review 5 off-chain checks (`r5-offchain-checks.cjs`)

Standalone Node check against the installed `@ckb-ccc/core` 1.24.0 (no chain required):

```bash
node docs/capstone-spikes/r5-offchain-checks.cjs
```

```
PASS cache: markTransactions marks inputs unusable + outputs usable; clear() recovers
PASS blockRange: numToHex(-1n) throws; clamped half-open [start, tip+1) verified
PASS decision9: Sybil cancel+create rejected for both A and B; legit create passes; junk-data payout rejected
PASS rpc/hmac: ClientPublicTestnet.getIndexerTip is undefined (use raw get_indexer_tip); timingSafeEqual throws on mismatched length
PASS two-signer merge: adding provider witness raises min fee (531 -> 616 shannons); adding cellDep changes tx.hash()
PASS close preimage: collect tx lacks owner_lock; earliest createVault tx with owner_lock input recovers preimage
```
