# Week 6 — 2026-12-06

## Completed

- Docs:
  - [Example: Simple UDT](https://docs.nervos.org/docs/script/rust/rust-example-sudt-script)
  - sUDT: [RFC 0025](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0025-simple-udt/0025-simple-udt.md), [UDT (sUDT) Operations Tutorial](https://github.com/nervosnetwork/ckb-cli/wiki/UDT-%28sudt%29-Operations-Tutorial)
  - xUDT: [xUDT Script](https://docs.nervos.org/docs/ecosystem-scripts/xudt), [RFC 0052](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0052-extensible-udt/0052-extensible-udt.md)
  - [Molecule and serialization](https://docs.nervos.org/docs/serialization/serialization-molecule-in-ckb)
- Code:
  - [ckb-udt](src/ckb-udt/)
  - [ckb-molecule](src/ckb-molecule/)

## Key learnings

1. **A UDT is a convention, not a protocol feature.** There is no balance table and no contract storage. A token is a Type Script plus cells (Week 4): the balance of an address is the sum of the amounts in its live cells with that Type Script, and the Script only validates each transaction. sUDT (RFC 0025) fixes the encoding: type `args` start with the 32-byte **owner lock hash**; cell data starts with the amount as `uint128` little-endian (`1000` = `0xe8030000000000000000000000000000`). Extra bytes are ignored; shorter `args` or data are rejected (exit 10, 11).

2. **Two modes, and owner mode delegates authorization to the Lock.**
   - **Normal mode**: `sum(GroupInput) >= sum(GroupOutput)`. Tokens can be moved, merged, split or burned, never created.
   - **Owner mode**: some **input** of the transaction is locked by the owner lock, and the balance rule is skipped, so the owner can mint.
   - The Type Script never checks a signature and holds no admin key. It only checks that a cell with the owner lock is among the inputs; CKB must run that Lock to spend the cell, so only the real owner can enter owner mode.
   - The check uses `Source::Input` (whole transaction), not `GroupInput`: the owner's cell carries the owner lock, not this Type Script, so it is not in the group.
   - An owner lock on an **output** proves nothing, because an output Lock never runs (Week 5): `test_owner_lock_on_output_is_not_owner_mode`.

3. **Script groups define "one token", and a Type Script also runs on creation.** The rule is checked per group (same Type Script, so same `args` = same owner). 1000 of token A cannot pay for 1000 of token B: group B has no inputs, so outputs > inputs → exit 13 (`test_cannot_swap_one_token_into_another`). A mint has no token input, only `GroupOutput`, so `0 >= 1000` fails unless owner mode is on. That is the whole unauthorised-mint attack (`test_unauthorised_mint_is_rejected`). The owner of token A cannot mint token B either (`test_owner_of_one_token_cannot_mint_another`).

4. **A conservation rule is only as strong as its arithmetic.** Outputs of `u128::MAX` and `2` sum to `u128::MAX + 2`, which wraps to `1`, so one input of `1` would pass a naive `sum(in) >= sum(out)` (`1 >= 1`) while the outputs hold `u128::MAX + 1` more tokens than the input. `checked_add` returns exit 12 instead. Mutation test: replacing it with `wrapping_add` makes `test_amount_overflow_is_rejected` fail (16 passed, 1 failed). The other 16 tests, including all the valid and attack cases, still pass, so only that one test guards this bug.

5. **xUDT is sUDT plus extensions, with a wider owner mode (RFC 0052).** `args` = owner lock hash (32 bytes) + `xUDT args`; data = 16-byte amount + optional `xUDT data`, so an xUDT cell can still be read as an sUDT cell. `xUDT args` starts with 4 bytes of flags (`flags & 0x1FFFFFFF`):
   - `0`: no extension, plain sUDT behaviour.
   - `0x1`: the rest of `args` is a Molecule `ScriptVec` of extension scripts; xUDT runs all of them and passes only if **all** pass.
   - `0x2`: `args` holds only the blake160 hash of the `ScriptVec`, and the real `ScriptVec` travels in the witness, like P2SH.
   - Owner mode can also come from an input Type Script (flag `0x80000000`), an output Type Script (flag `0x40000000`) or an `owner_script` in the witness whose hash equals the owner hash. This is "owner mode without consuming a cell": it removes the contention on one shared owner cell. Flag `0x20000000` turns the input-lock path off. Output locks still never count.
   - Check on a real token: my Week 4 token has type `args` = owner lock hash `0xac89248b…` + `00000000`, so it is an xUDT with no extension. Its issue transaction has no token input and was committed, so xUDT must have run in owner mode. The only input carries the owner lock whose hash equals the first 32 bytes of `args` (Evidence #11). The same path as `test_owner_can_mint`. The Type Script's own logic is cheap (owner mint: 22,043 cycles in `ckb-testtool` with always-success Locks); the testnet mint costs 1,671,553 because it also runs the xUDT Script and the secp256k1 owner Lock.

6. **Molecule is a byte layout, not a format with a parser.** No field names or tags, only sizes and offsets; all header numbers (sizes, counts, offsets, union ids) are `u32` little-endian.

   | Type | Layout | Example (my schema) |
   |------|--------|---------------------|
   | `array` / `struct` | items / fields back to back, no header, no padding | `TokenCell` = 32 + 16 = 48 bytes |
   | `fixvec` | item count + items | `Bytes("Demo")` = `04000000 44656d6f` |
   | `dynvec` | total size + item offsets + items | 2 × `TokenMetadata` = 12 + 36 + 36 = 84 bytes |
   | `table` | total size + field offsets + fields | `TokenMetadata` = 36 bytes |
   | `option` | `None` = 0 bytes, `Some(x)` = `x` | `Some("hi")` = `02000000 6869` |
   | `union` | item id (declaration order) + item | `Burn(5)` = `01000000 0500…` |

   In `TokenMetadata { name: "Demo", symbol: "DMO", decimals: 8, description: None }` the offsets are 20, 28, 35, 36; `description` is `None`, so its offset (36) equals the total size.

7. **Why CKB uses Molecule.**
   - **Canonical**: one value has exactly one byte string, so hashes (transaction hash, Script hash) are the same in every language, and a Script can reject padded or truncated data. Test `malformed_data_is_rejected`: one byte less, one byte more, or union id 9 is an error in both Rust and TypeScript.
   - **Zero-copy**: `Reader` types read fields from a slice by offset, which is cheap in CKB-VM.
   - **Evolvable only where intended**: a `table` can get new fields at the end and old readers still work in compatible mode; a `struct` cannot change.

## Evidence

| # | Step | Command / action | Result | Evidence |
|---|------|------------------|--------|----------|
| 1 | Tool versions | `moleculec --version`, `moleculec-es -h`, `ckb-debugger --version`, `cargo --version`, `node --version` | Moleculec 0.9.2 (`cargo install moleculec --locked`); moleculec-es 0.4.6 (release binary; the version comes from the download URL, `-h` only prints the usage); ckb-debugger 1.1.2; cargo 1.98.1; node v26.13.0. | [tools-versions.png](imgs/tools-versions.png) |
| 2 | Build `simple-udt` | In `src/ckb-udt`: `make build` | `build/release/simple-udt` 41,680 bytes; `.debug` 19,898,152 bytes. | [udt-build.png](imgs/udt-build.png) |
| 3 | Test `simple-udt` | `make test CARGO_ARGS="-- --nocapture --test-threads=1"` | `running 17 tests`, all `ok`. Valid cases: owner mint (22,043 cycles), extra supply, transfer with change (27,535 cycles), merge, burn, burn everything, extra data and extra `args` ignored. Each rejected tx is written to `tests/failed_txs/*.json`. | [udt-tests.png](imgs/udt-tests.png) |
| 4 | Attack tests | same run, the `[contract debug]` lines | Unauthorised mint, inflate 1000 → 1001, inflate across two outputs, owner lock only on an output, owner of token A mints token B, swap token A into token B: all `InsufficientInputAmount (13)`. `u128` overflow: `AmountOverflow (12)`. Data of 15 bytes: `InvalidCellData (11)`. `args` of 31 bytes: `InvalidArgsLength (10)`. | [udt-attacks.png](imgs/udt-attacks.png) |
| 5 | Mutation test | In `contracts/simple-udt/src/main.rs` replace `sum.checked_add(amount).ok_or(Error::AmountOverflow)?` with `sum.wrapping_add(amount)`; `make build`; `make test` | `test_amount_overflow_is_rejected ... FAILED`; `16 passed; 1 failed`; the panic is at the `unwrap_err()` line of that test, because the transaction now passes. | [udt-mutation.png](imgs/udt-mutation.png) |
| 6 | Replay a rejected tx | `ckb-debugger -f tests/failed_txs/0x05b21b8f….json -i 0 -t output -s type` | A failing tx of the 15-byte data case (`test_cell_data_shorter_than_16_bytes_is_rejected`, the only test that exits with 11). `Script log: simple-udt rejected the transaction: InvalidCellData (11)`; `Run result: 11`; `All cycles: 26279(25.7K)`. | [udt-debugger.png](imgs/udt-debugger.png) |
| 7 | Generate Rust and TypeScript | In `src/ckb-molecule`: `make generate`, `ls -l` | `rust/src/generated.rs` (114,440 bytes), `schema/token.json` (2,026 bytes), `ts/token.d.ts` (4,131 bytes), `ts/token.js` (14,695 bytes). | [mol-generate.png](imgs/mol-generate.png) |
| 8 | Molecule tests (Rust) | `cargo test --manifest-path rust/Cargo.toml` | `running 8 tests`, all `ok`: struct, fixvec, option, table with `None` and with `Some`, dynvec, union, malformed data. | [mol-rust-tests.png](imgs/mol-rust-tests.png) |
| 9 | Molecule tests (TypeScript) | `node --test ts/` | `pass 8`, `fail 0`: the same 8 cases and hex strings as #8. | [mol-ts-tests.png](imgs/mol-ts-tests.png) |
| 10 | Layout dump | `cargo run -q --example dump --manifest-path rust/Cargo.toml` | `table TokenMetadata = 24000000140000001c00000023000000240000000400000044656d6f03000000444d4f08`; total `24000000`; offsets `14000000 1c000000 23000000 24000000`; `union Burn(0) = 01000000 000…`. | [mol-dump.png](imgs/mol-dump.png) |
| 11 | Read a real xUDT mint | `curl` + `jq` on `https://testnet.ckb.dev/`: `get_transaction` of the Week 4 token tx `0xb489ba7a6798657e5500d049b8723fda496176829289e87f7a4e2e2a72ea10cf`; `get_transaction` of the tx that created its input (`0xe0a222e4…bdf`), keeping `outputs[1].lock`; a `python3` blake2b-256 of that lock (Molecule `Script`, personalization `ckb-default-hash`) | `committed` in block 23,147,980; 1,671,553 cycles. One input, `0xe0a222e4…:1`. Output 0 type: `code_hash` `0x25c29dc3…0975bb`, `hash_type` `type`, `args` `0xac89248b…5d762700000000` (36 bytes); `outputs_data[0]` = `0xe8030000000000000000000000000000` (1000). The input's lock hash is `0xac89248b…5d7627`, equal to the first 32 bytes of the type `args`: `MATCH`, so xUDT ran in owner mode. | [xudt-rpc.png](imgs/xudt-rpc.png) |
