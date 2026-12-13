# Week 5 — 2026-11-29

## Completed

- Docs:
  - [Intro to Script](https://docs.nervos.org/docs/script/intro-to-script)
  - [Program Languages for Script](https://docs.nervos.org/docs/script/program-language-for-script)
  - [Rust Script Quick Start](https://docs.nervos.org/docs/script/rust/rust-quick-start)
- Tutorial #5: [Build a Simple Lock](https://docs.nervos.org/docs/dapp/simple-lock), the [simple-lock](src/simple-lock/) example (a JavaScript hash lock on ckb-js-vm) on **devnet**
- Code: [ckb-rust-script](src/ckb-rust-script/), a workspace from [ckb-script-templates](https://github.com/cryptape/ckb-script-templates) with two contracts: `hello-world`, and `simple-lock`, the same hash lock written in Rust, with 8 tests

## Key learnings

1. **A Script is a deterministic verifier.** A RISC-V program returns an exit code: `0` accepts, anything else rejects the whole transaction (nothing committed, no fee). Off-chain code builds the outputs; the Script only checks them. It is identified by `code_hash` + `hash_type` + `args`: `data`/`data1`/`data2` pin the binary's hash and VM version (immutable), `type` follows the code cell's Type Script (upgradable), and `args` lets many owners share one binary.

2. **A Lock runs when its cell is spent; a Type Script when its cell is spent or created. Output Locks never run.** So a Type Script must check outputs itself, or a transaction that only creates tokens skips it, and a cell can be created with a lock whose `args` make it unspendable (`test_output_lock_is_never_executed`, Evidence #5).

3. **Scripts run once per group, not once per cell.** Cells sharing a Script (code, hash type, `args`) form one group, seen through `GroupInput`/`GroupOutput` (`Input`/`Output` span the whole transaction). Cost did not grow with extra same-lock inputs, and they need no witness: 1 or 2 inputs both cost 33,572 cycles in a test; on devnet my 2-cell unlock with one witness cost 13,084,116 cycles, the same as a 1-cell unlock in a previous dry run. Different `args` form different groups, each reading its own witness (a wrong one → exit 11) (Evidence #5, #12).

4. **A hash lock proves knowledge of a secret, not ownership.** Spending publishes the preimage in `witness.lock` (I decoded `Hello World` on devnet, Evidence #12), so anyone can copy it into a competing transaction: unsafe after first use, and no substitute for a signature lock.

5. **JavaScript costs ~390× the cycles of Rust.** The same hash lock takes 33,572 cycles in Rust and 13,084,116 in JavaScript (devnet), because QuickJS is itself interpreted inside CKB-VM; the block limit is 3.5 billion cycles. JavaScript suits prototypes, Rust production. It also costs space: the lock is the interpreter, so the bytecode reference lives in `args` (67 B), and a cell's minimum capacity is its byte size, 8 + 32 + 1 + 67 = 108 CKB (61 CKB applies only to the default lock).

6. **A Rust Script has no OS.** It reads the transaction only through syscalls (`ecall`, number in `a7`), which `ckb-std` wraps; VM memory is 4 MB, so build with `--release` for `riscv64imac-unknown-none-elf`. Exit codes `1`–`9` are reserved for syscall errors (1 `INDEX_OUT_OF_BOUND`, 2 `ITEM_MISSING`), so custom codes start at 10: `simple-lock` uses 10 no preimage, 11 hash mismatch, 12 `args` not 32 bytes. A missing witness gives 1, because `?` forwards the syscall error.

## Evidence

| # | Step | Command / action | Result | Evidence |
|---|------|------------------|--------|----------|
| 1 | Tool versions | `cargo generate`, `ckb-debugger`, `offckb`, `pnpm` `--version`; `rustup target list --installed` | cargo-generate 0.26.0; ckb-debugger 1.1.2 (`offckb install ckb-debugger`); targets `x86_64-unknown-linux-gnu`, `riscv64imac-unknown-none-elf`; OffCKB 0.4.13; pnpm 12.3.4. | [tools-versions.png](imgs/tools-versions.png) |
| 2 | Build Hello World | `make build` (after `make generate CRATE=hello-world` and adding `ckb_std::debug!("Hello World!");`) | `build/release/hello-world` 21,440 bytes; `.debug` 19,784,672 bytes. | [rust-hello-build.png](imgs/rust-hello-build.png) |
| 3 | Run Hello World | `ckb-debugger --bin build/release/hello-world`; `make test CARGO_ARGS="-- tests::test_hello_world --nocapture"` | `Script log: Hello World!`, `Run result: 0`, 7,182 cycles (debugger and test). | [rust-hello-run.png](imgs/rust-hello-run.png) |
| 4 | Build Rust hash lock | `make build`, `cargo fmt --all -- --check` (after `make generate CRATE=simple-lock` and implementing `contracts/simple-lock/src/main.rs`) | `build/release/simple-lock` 51,448 bytes; `.debug` 19,937,808 bytes; `fmt-ok`. | [rust-lock-build.png](imgs/rust-lock-build.png) |
| 5 | Test Rust hash lock | `make test CARGO_ARGS="-- --nocapture --test-threads=1"` | `running 9 tests`, all `ok`. Correct preimage 33,572 cycles; wrong preimage → 11; empty `lock` → 10; no witness → 1; 31-byte `args` → 12; output lock with invalid `args` passes; 1 and 2 same-lock inputs both 33,572 cycles; different locks pass, wrong witness for group B → 11. | [rust-lock-tests.png](imgs/rust-lock-tests.png) |
| 6 | Failing-case test | `make test CARGO_ARGS="-- test_wrong_preimage_is_rejected --nocapture"` | `1 passed; 8 filtered out`; logs `HashMismatch (11)`; failing tx dumped to `tests/failed_txs/0xa59c0f36….json` (replay: `ckb-debugger -f <file> -i 0 -t input -s lock`). | [rust-lock-debugger.png](imgs/rust-lock-debugger.png) |
| 7 | JS tutorial: build | In `src/simple-lock`: `pnpm install`, `pnpm build` | `hash-lock` built; `dist/hash-lock.bc` 27,810 bytes. | [js-build.png](imgs/js-build.png) |
| 8 | JS tutorial: devnet + deploy | `offckb node`; `pnpm run deploy -- --network devnet`, answer `Y` | `tx committed.` Contract OutPoint `0x66e7d89227a1fb692c422e7b4c376b64146ed08cd9a22d563d55e56389439599:0`; ckb-js-vm OutPoint `0x1bb87da347a776a927ab6593e1e10304ca195f8e24279f039008d5e3115b1bf7:15`. | [js-deploy.png](imgs/js-deploy.png) |
| 9 | JS tutorial: frontend + address | In `src/simple-lock/frontend`: `pnpm dev`, open http://localhost:3000, preimage `Hello World` | `DEVNET` / `READY`. Code hash `0xcd262cb3…d23519`; blake2b-256 of `Hello World` `0x106911e4…59ca`; address `ckt1qzkymvxs…mczc8`. Total live capacity already 200.99999506 CKB: change left by a previous dry run (same preimage, same address). | [js-ui-ready.png](imgs/js-ui-ready.png) |
| 10 | JS tutorial: deposit | `offckb deposit --network devnet <hash-lock address> 300` | Tx hash `0x0aba3867ded11eebb2db02cdddbc0fdfb92eab12a3ff8953cd3da34b952c45d3`; UI shows 500.99999506 CKB (200.99999506 + 300). | [js-deposit.png](imgs/js-deposit.png), [js-ui-funded.png](imgs/js-ui-funded.png) |
| 11 | JS tutorial: correct preimage | Preimage `Hello World`, send 99 CKB, Transfer CKB | `committed`; tx hash `0x5440aa72b7fbf32fbd9dd69028d4b064b6f91400962c57112d51cac1f8fbb488`. | [js-ui-unlock.png](imgs/js-ui-unlock.png) |
| 12 | JS tutorial: inspect unlock tx | `curl` `get_transaction` (hash from #11) on `http://127.0.0.1:8114`; decode the witness with `python3` | `committed` in block 689; 13,084,116 cycles; fee 538 shannons. 2 inputs: `0x31c6bcee…8c04:1` (change of the dry run) and `0x0aba3867…45d3:0` (the deposit). Outputs: 99 CKB (default lock `0x9bd7e06f…cce8`) and 401.99998968 CKB back to the hash lock. 2 `cell_deps`: `0x66e7d892…9599:0` (`hash-lock.bc`) and `0x1bb87da3…1bf7:0xf` (ckb-js-vm). Witness ends `48656c6c6f20576f726c64` = `Hello World`. | [js-rpc-unlock-tx.png](imgs/js-rpc-unlock-tx.png) |
