# ckb-udt

Week 6: an sUDT-like Type Script in Rust ([contracts/simple-udt](contracts/simple-udt/)), tested with
`ckb-testtool`. Workspace from [ckb-script-templates](https://github.com/cryptape/ckb-script-templates).

```bash
make build                                     # build/release/simple-udt (+ .debug)
make test CARGO_ARGS="-- --nocapture --test-threads=1"   # 17 tests
```

Rules (RFC 0025): Type `args[0..32]` = owner lock hash, cell data `[0..16]` = amount (`uint128` LE).
Owner mode (an input locked by the owner lock) skips the balance rule; otherwise
`sum(GroupInput) >= sum(GroupOutput)`. See [tests/src/test_simple_udt.rs](tests/src/test_simple_udt.rs)
for the valid cases and the attacks.

`scripts/find_clang` accepts clang 14+ (the template default is 16+; clang 14 builds this Script). To force one:
`CLANG=/usr/lib/llvm-14/bin/clang make build`.
