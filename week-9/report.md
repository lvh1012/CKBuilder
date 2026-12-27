# Week 9

Capstone **CKB Autopay Vault**: a subscriber funds a cell once; a Lock Script lets anyone collect exactly `amount` for one fixed provider, at most once per `period`; the owner can take the rest back at any time.

## Completed

- Design: [System Design](https://github.com/lvh1012/CKBuilder/blob/d31971b/capstone/src/Capstone%20System%20Design.en.md), [design.md](https://github.com/lvh1012/CKBuilder/blob/9095e21/capstone/src/docs/design.md) (flows, threat model), Molecule [schema](https://github.com/lvh1012/CKBuilder/blob/d31971b/capstone/src/schema/vault.mol)
- Code: validation rules as pure `no_std` functions ([vault-core](https://github.com/lvh1012/CKBuilder/tree/d31971b/capstone/src/contracts/vault-core)), a TypeScript config codec, a `ckb-testtool` harness, CI
- **Not yet enforced on-chain:** the Lock is a stub that only validates `args`; enforcement is Week 10.

## Key learnings

1. **Autopay needs no delegated key.** With the rules in a Lock Script, anyone can send a due `collect`, so the keeper only has to stay online, and the `type` slot stays free for xUDT. Fiber does not fit: the payer's node takes part in every payment, and my payer is offline.

2. **A relative `since` is a minimum gap, not a calendar.** Each collect creates a new cell and restarts the clock, so a keeper three periods late gets one charge, not three. A top-up restarts it too: a subscriber who tops up every `period − 1` blocks prevents every later collect. Access must therefore follow a committed payment, never the mere existence of a vault.

3. **xUDT rejects minting but allows burning.** Checking what the provider receives is not enough; the Lock must also check what remains in the vault.

4. **Zero missed mutants does not prove the boundaries.** `cargo-mutants` turns `>=` into `<`, never into `>`, and leaves `saturating_sub` alone, so "balance equals amount" needs hand-written tests. A negative test can also pass for the wrong reason: with bad `since` flags on `period_since` only, the flag comparison with the input still returns `BadSince` after the check under test is deleted. Put the same bad flags on both.

## Evidence

Code links are pinned to `d31971b`, the Week 9 code; `main` has since moved on. `design.md` links point to `9095e21`, a later revision in which every diagram renders.

| Check | Where |
|-------|-------|
| CI green on `d31971b` | [Actions run](https://github.com/lvh1012/CKBuilder/actions/runs/48349134831), [ci-green.png](imgs/ci-green.png), Log A |
| Learning 1 | [design.md §2](https://github.com/lvh1012/CKBuilder/blob/9095e21/capstone/src/docs/design.md#2-why-not-a-plain-ckb-transfer-or-a-session-key) |
| Learning 2 | [Threat model: top-up clock reset](https://github.com/lvh1012/CKBuilder/blob/9095e21/capstone/src/docs/design.md?plain=1#L160) |
| Learning 3 | Log B, [spike test](https://github.com/lvh1012/CKBuilder/blob/d31971b/capstone/src/docs/spikes/xudt-vault/src/lib.rs#L73-L84) |
| Learning 4 | Balance equals amount: [CKB](https://github.com/lvh1012/CKBuilder/blob/d31971b/capstone/src/contracts/vault-core/tests/vault_core_tests.rs#L943), [xUDT](https://github.com/lvh1012/CKBuilder/blob/d31971b/capstone/src/contracts/vault-core/tests/vault_core_tests.rs#L1014); [bad `since` on both sides](https://github.com/lvh1012/CKBuilder/blob/d31971b/capstone/src/contracts/vault-core/tests/vault_core_tests.rs#L522) |
| Architecture and trust zones | [arch-diagram.png](imgs/arch-diagram.png) |
| Transaction flows | [create](imgs/flow-1-create.png), [collect](imgs/flow-2-collect.png), [cancel](imgs/flow-3-cancel.png), [top-up](imgs/flow-4-top-up.png), [close](imgs/flow-5-close.png) |

**Log A** — CI, excerpts from the [Rust](https://github.com/lvh1012/CKBuilder/actions/runs/48349134831/job/148464459311) and [TypeScript](https://github.com/lvh1012/CKBuilder/actions/runs/48349134831/job/148464458616) jobs (`#` comments added):

```text
Schema check passed: generated artifacts match schema/vault.mol
test result: ok. 4 passed; 0 failed      # ckb-testtool
test result: ok. 139 passed; 0 failed    # vault-core
86 mutants tested in 43s: 84 caught, 2 unviable
# tests 16, # pass 16, # fail 0          # TypeScript
```

**Log B** — real xUDT binary ([fixture](https://github.com/lvh1012/CKBuilder/blob/e3e893d/capstone/src/tests/fixtures/xudt), same code hash as mainnet xUDT), run with the `d31971b` spike; `Ok(n)` is cycles:

```text
$ XUDT_BIN=<fixture> cargo test --lib t:: -- --nocapture --test-threads=1
xUDT 1000 -> 900 + 50 (burn 50): Ok(21752)
xUDT 1000 -> 900 + 100: Ok(21752)
xUDT 1000 -> 900 + 200 (mint 100): Err(… error code -52 …)
```
