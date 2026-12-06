# Week 6 — 2026-12-06

## Completed

- Docs:
  - [Example: Simple UDT](https://docs.nervos.org/docs/script/rust/rust-example-sudt-script)
  - sUDT: [RFC 0025](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0025-simple-udt/0025-simple-udt.md), [UDT (sUDT) Operations Tutorial](https://github.com/nervosnetwork/ckb-cli/wiki/UDT-%28sudt%29-Operations-Tutorial)
  - xUDT: [xUDT Script](https://docs.nervos.org/docs/ecosystem-scripts/xudt), [RFC 0052](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0052-extensible-udt/0052-extensible-udt.md)
  - [Molecule and serialization](https://docs.nervos.org/docs/serialization/serialization-molecule-in-ckb)
- Academy: A4, the token lessons (read for concepts, redone with CCC instead of Lumos)
- Code: [ckb-udt](src/ckb-udt/), a workspace from [ckb-script-templates](https://github.com/cryptape/ckb-script-templates) with `simple-udt`, an sUDT-like Type Script in Rust (owner mode for mint, `sum(inputs) >= sum(outputs)` for everyone else), with 17 tests: valid cases and attacks (unauthorised mint, inflating supply, `u128` overflow, owner lock only on an output)
- Code: [ckb-molecule](src/ckb-molecule/), a Molecule schema ([token.mol](src/ckb-molecule/schema/token.mol)) with Rust and TypeScript code generated from it, and 8 + 8 byte-level tests that assert the same hex strings in both languages

## Key learnings

1. **A UDT is a convention, not a protocol feature.** There is no balance table and no token contract with storage. A token is a Type Script plus cells (see Week 4): the balance of an address is the sum of the amounts in its live cells with that Type Script. The Type Script only checks the rules on every transaction.

2. **sUDT layout (RFC 0025).**
   - Type `args`: first 32 bytes = the **owner lock hash**. Extra bytes are ignored.
   - Cell data: first 16 bytes = the amount, `uint128` little-endian. Extra bytes are ignored. `1000` is `0xe8030000000000000000000000000000`.
   - `simple-udt` rejects `args` < 32 bytes (exit 10) and data < 16 bytes (exit 11).

3. **Two modes.**
   - **Owner mode**: some **input** of the transaction is locked by the owner lock. The balance rule is skipped, so the owner can mint (and burn).
   - **Normal mode**: `sum(GroupInput) >= sum(GroupOutput)`. Tokens can be moved, merged, split or burned, never created. The difference is burned (a holder spends a token cell into a cell without the Type Script, test `test_holder_can_burn_everything`).

4. **Owner mode delegates authorization to the Lock Script.** The Type Script never checks a signature. It only checks that a cell with the owner lock is among the inputs, and CKB runs that Lock to spend it. So only the real owner can enter owner mode, and the Type Script holds no admin key.
   - The check uses `Source::Input` (whole transaction), not `GroupInput`: the owner's cell carries the owner lock, not this Type Script, so it is not in the Script group.
   - An owner lock on an **output** proves nothing (an output Lock never runs, Week 5): test `test_owner_lock_on_output_is_not_owner_mode`.
   - Owner mode belongs to one token: the owner of token A cannot mint token B (`test_owner_of_one_token_cannot_mint_another`).

5. **Script groups decide what "one token" means.** Cells with the same Type Script (same `args` = same owner) form one group, and the rule is checked per group. 1000 of token A cannot pay for 1000 of token B: group B has no inputs, so outputs > inputs → exit 13 (`test_cannot_swap_one_token_into_another`).

6. **A Type Script runs on creation too** (Week 5). A mint transaction has no token input at all: only `GroupOutput` is non-empty, so `0 >= 1000` fails unless owner mode is on. That is the whole "unauthorised mint" attack (`test_unauthorised_mint_is_rejected`, exit 13).

7. **Check overflow, or the rule can be bypassed.** Outputs of `u128::MAX` and `2` sum to `u128::MAX + 2`, which wraps to `1`, so one input of `1` would pass a naive `sum(in) >= sum(out)` (`1 >= 1`) while the outputs hold `u128::MAX + 1` more tokens than the input. `checked_add` returns exit 12. I replaced it with `wrapping_add` as a mutation test: `test_amount_overflow_is_rejected` fails (16 passed, 1 failed). No other test catches that bug.

8. **Exit codes and cost.** `1`–`9` are syscall errors, custom codes start at 10: `10` args too short, `11` data too short, `12` overflow, `13` outputs > inputs. Cycles (`ckb-testtool`, always-success Locks): owner mint 22,043, transfer with change 27,535; binary 41,680 bytes. The Type Script is only a loop over `load_cell_data` and a comparison. A real testnet mint costs more (the Week 4 one, `0xb489ba7a…`, 1,671,553 cycles) because it also runs the xUDT Script and the secp256k1 owner Lock.

9. **xUDT is sUDT plus extensions (RFC 0052).** `args` = owner lock hash (32) + `xUDT args`; data = 16-byte amount + optional `xUDT data`, so an xUDT cell can still be read as an sUDT cell. `xUDT args` starts with 4 bytes of flags (`flags & 0x1FFFFFFF`):
   - `0`: no extension, plain sUDT behaviour. This is what I issued in Week 4 (`args` = lock hash + `00000000`, 36 bytes, so each token cell needs 146 CKB).
   - `0x1`: the rest of `args` is a Molecule `ScriptVec` of **extension scripts**. xUDT runs all of them and passes only if **all** pass.
   - `0x2`: `args` holds only the blake160 hash of the `ScriptVec`, and the real `ScriptVec` travels in the witness (`XudtWitness` in `input_type` or `output_type`), like P2SH.
   - Owner mode is wider than sUDT: besides an input lock (unless flag `0x20000000` is set, which turns that off), the owner hash may match an output Type Script (flag `0x40000000`) or an input Type Script (flag `0x80000000`), or an `owner_script` in the witness whose hash equals the owner hash can be run as an extension and set owner mode. This is "owner mode without consuming a cell" and removes the contention on one shared owner cell. Output locks never count, because they never run (same reason as my `test_owner_lock_on_output_is_not_owner_mode`).

10. **The Week 4 token, read as a UDT.** Its type `args` are the owner lock hash `0xac89248b…` + flags `00000000`, so it is an xUDT with no extension (item 9). The issue transaction has no token input and it was committed, so xUDT must have run in **owner mode**: its only input `0xe0a222e4…:1` carries the owner lock. This is the same path as my `test_owner_can_mint`. Fields in Evidence #11.

11. **Molecule is a byte layout, not a format with a parser.** No field names or tags, only sizes and offsets. The numbers in headers (sizes, counts, offsets, union ids) are `u32` little-endian.

    | Type | Layout | Example (my schema) |
    |------|--------|---------------------|
    | `array` / `struct` | items / fields back to back, no header, no padding | `TokenCell` = 32 + 16 = 48 bytes |
    | `fixvec` (`vector` of fixed-size items) | item count + items | `Bytes("Demo")` = `04000000 44656d6f` |
    | `dynvec` (`vector` of dynamic-size items) | total size + item offsets + items | 2 × `TokenMetadata` = 12 + 36 + 36 = 84 bytes |
    | `table` | total size + field offsets + fields | `TokenMetadata` = 36 bytes (below) |
    | `option` | empty = 0 bytes, `Some(x)` = `x` | `None` = 0 bytes, `Some("hi")` = `02000000 6869` |
    | `union` | item id (declaration order) + item | `Burn(5)` = `01000000 0500…` |

    `TokenMetadata { name: "Demo", symbol: "DMO", decimals: 8, description: None }` = `24000000` (total 36) + `14000000 1c000000 23000000 24000000` (offsets 20, 28, 35, 36) + `0400000044656d6f` + `03000000444d4f` + `08`. `description` is `None`, so its offset (36) equals the total size.

12. **Why Molecule on CKB.** It is **canonical**: one value has exactly one byte string, so hashes (transaction hash, Script hash) are the same in every language, and a Script can reject padded or truncated data (test `malformed_data_is_rejected`: one byte less, one byte more, or union id 9 is an error in both Rust and TypeScript). It is **zero-copy**: `Reader` types read fields from a slice by offset, which is cheap in CKB-VM. A `table` can get new fields at the end and old readers still work in compatible mode; a `struct` cannot change.

13. **Code generation quirks (moleculec 0.9.2, moleculec-es 0.4.6).**
    - The Rust code from `moleculec` does not compile with `edition = "2024"` (`ref` patterns in generated `match`), so the schema crate uses `edition = "2021"`.
    - `moleculec-es` serializes a `byte` field with `setUint8`, so pass a `number`, but `token.d.ts` types it as `CanCastToArrayBuffer`.
    - TypeScript takes two steps: `moleculec --format json`, then `moleculec-es`. `moleculec-es` is a Go binary from GitHub releases, not an npm package.

## Evidence

| # | Step | Command / action | Result | Evidence |
|---|------|------------------|--------|----------|
| 1 | Tool versions | `moleculec --version`, `moleculec-es -h`, `ckb-debugger --version`, `cargo --version`, `node --version` | Moleculec 0.9.2 (`cargo install moleculec --locked`); moleculec-es 0.4.6 (release binary; the version comes from the download URL, `-h` only prints the usage); ckb-debugger 1.1.2; cargo 1.98.1; node v26.13.0. | [tools-versions.png](imgs/tools-versions.png) |
| 2 | Build `simple-udt` | In `src/ckb-udt`: `make build` | `build/release/simple-udt` 41,680 bytes; `.debug` 19,898,152 bytes. | [udt-build.png](imgs/udt-build.png) |
| 3 | Test `simple-udt` | `make test CARGO_ARGS="-- --nocapture --test-threads=1"` | `running 17 tests`, all `ok`. Valid cases: owner mint (22,043 cycles), owner mints extra supply, transfer with change (27,535 cycles), merge, burn, burn everything, extra data ignored, extra `args` ignored. Each rejected tx is written to `tests/failed_txs/*.json` (the `Failed tx written to` lines). | [udt-tests.png](imgs/udt-tests.png) |
| 4 | Attack tests | same run, the `[contract debug]` lines | Unauthorised mint, inflate 1000 → 1001, inflate across two outputs, owner lock only on an output, owner of token A mints token B, swap token A into token B: all `InsufficientInputAmount (13)`. `u128` overflow: `AmountOverflow (12)`. Data of 15 bytes: `InvalidCellData (11)`. `args` of 31 bytes: `InvalidArgsLength (10)`. | [udt-attacks.png](imgs/udt-attacks.png) |
| 5 | Mutation test | In `contracts/simple-udt/src/main.rs` replace `sum.checked_add(amount).ok_or(Error::AmountOverflow)?` with `sum.wrapping_add(amount)`; `make build`; `make test` | `test_amount_overflow_is_rejected ... FAILED`; `16 passed; 1 failed`; the panic is at the `unwrap_err()` line of that test, because the transaction now passes. The other 16 tests still pass, so no other test catches this bug. | [udt-mutation.png](imgs/udt-mutation.png) |
| 6 | Replay a rejected tx | `ckb-debugger -f tests/failed_txs/0x05b21b8f….json -i 0 -t output -s type` | A failing tx of the 15-byte data case (`test_cell_data_shorter_than_16_bytes_is_rejected`, the only test that exits with 11). `Script log: simple-udt rejected the transaction: InvalidCellData (11)`; `Run result: 11`; `All cycles: 26279(25.7K)`. | [udt-debugger.png](imgs/udt-debugger.png) |
| 7 | Generate Rust and TypeScript | In `src/ckb-molecule`: `make generate`, `ls -l` | `rust/src/generated.rs` (114,440 bytes), `schema/token.json` (2,026 bytes), `ts/token.d.ts` (4,131 bytes), `ts/token.js` (14,695 bytes). | [mol-generate.png](imgs/mol-generate.png) |
| 8 | Molecule tests (Rust) | `cargo test --manifest-path rust/Cargo.toml` | `running 8 tests`, all `ok`: struct, fixvec, option, table with `None` and with `Some`, dynvec, union, malformed data. | [mol-rust-tests.png](imgs/mol-rust-tests.png) |
| 9 | Molecule tests (TypeScript) | `node --test ts/` | `pass 8`, `fail 0`: the same 8 cases and hex strings as #8. | [mol-ts-tests.png](imgs/mol-ts-tests.png) |
| 10 | Layout dump | `cargo run -q --example dump --manifest-path rust/Cargo.toml` | `table TokenMetadata = 24000000140000001c00000023000000240000000400000044656d6f03000000444d4f08`; total `24000000`; offsets `14000000 1c000000 23000000 24000000`; `union Burn(0) = 01000000 000…`. | [mol-dump.png](imgs/mol-dump.png) |
| 11 | Read a real xUDT mint | Three steps in one run, with `curl` + `jq` on `https://testnet.ckb.dev/`: `get_transaction` of the Week 4 token tx `0xb489ba7a6798657e5500d049b8723fda496176829289e87f7a4e2e2a72ea10cf`; `get_transaction` of the tx that created its input (`0xe0a222e4…bdf`), keeping `outputs[1].lock`; a `python3` blake2b-256 of that lock (Molecule `Script`, personalization `ckb-default-hash`) | `committed` in block 23,147,980 (`0x16135cc`); 1,671,553 cycles (`0x198181`). One input, `0xe0a222e4…:1` (output 1 of the Week 4 Store Data tx), `since` `0x0`. Output 0 type: `code_hash` `0x25c29dc3…0975bb`, `hash_type` `type`, `args` `0xac89248b…5d762700000000` (36 bytes); `outputs_data[0]` = `0xe8030000000000000000000000000000` (1000). Lock of that input: `code_hash` `0x9bd7e06f…cce8`, `hash_type` `type`, `args` `0x547b5c1c…f937`. Its hash is `0xac89248b…5d7627`, equal to the first 32 bytes of the type `args`: `MATCH`, so xUDT ran in owner mode. | [xudt-rpc.png](imgs/xudt-rpc.png) |
