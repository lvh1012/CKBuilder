#!/usr/bin/env bash
# Week 7: debug the Week 6 simple-udt Script with ckb-debugger. Run from week-7/src/debug/.
# Needs: week-6 `make build` (build/release/simple-udt + .debug) and `make test` (tests/failed_txs/*.json),
#        week-7 ckb-udt-v2 `make build`.
set -euo pipefail

W6=../../../week-6/src/ckb-udt
V2=../ckb-udt-v2/build/release/simple-udt
UNAUTH=$W6/tests/failed_txs/0x067280c724281c7c46739fa395e42f39c92869f674354257fd6fc142fcc5525b.json   # mint without owner
INFLATE=$W6/tests/failed_txs/0x05d58d1e061514937d9d0ae846c27284cc223d9983bf16b5aad268a73209f183.json  # 1000 in, 1001 out
OVERFLOW=$W6/tests/failed_txs/0x258ef6145d28938b838dbb7b898f72576e79521a740781f552dc08867e2dfa19.json # u128 overflow
mkdir -p out

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

# ckb-debugger exits non-zero when the Script rejects the tx (that is what we replay), so never let
# that stop this script.
ckb-debugger() { command ckb-debugger "$@" || true; }

step "1. replay a rejected tx with the binary it was built with (v1)"
ckb-debugger -f "$INFLATE" --script output.0.type

step "2. same tx, Script replaced with v2 via --bin: v2 logs the sums"
ckb-debugger -f "$INFLATE" --script output.0.type --bin "$V2"

step "3. unauthorised mint with v2: in = 0x0, out = 0x3e8"
ckb-debugger -f "$UNAUTH" --script output.0.type --bin "$V2"

step "4. cycles: v1 vs v2 on the same tx (the cost of two debug! lines)"
ckb-debugger -f "$INFLATE" --script output.0.type 2>&1 | grep 'All cycles'
ckb-debugger -f "$INFLATE" --script output.0.type --bin "$V2" 2>&1 | grep 'All cycles'

step "5. flamegraph data (folded stacks) with symbols from the .debug build, then summarise"
ckb-debugger -f "$OVERFLOW" --script output.0.type --mode full --vm-symbols "$W6/build/release/simple-udt.debug" \
  --enable-flamegraph --flamegraph-output out/overflow.folded >/dev/null
python3 flame_summary.py out/overflow.folded 10

step "6. line coverage (lcov) of the same run: which lines of main.rs ran (approximate: inlined code is attributed to the inlining line)"
ckb-debugger -f "$OVERFLOW" --script output.0.type --mode full --vm-symbols "$W6/build/release/simple-udt.debug" \
  --enable-coverage --coverage-output out/overflow.lcov >/dev/null
python3 - <<'PY'
cur = None
hit = []
for line in open("out/overflow.lcov"):
    if line.startswith("SF:"):
        cur = line[3:].strip()
    elif line.startswith("DA:") and cur and cur.endswith("contracts/simple-udt/src/main.rs"):
        n, c = line[3:].split(",")[:2]
        if int(c) > 0:
            hit.append(int(n))
ranges, start = [], None
for i, n in enumerate(hit):
    if start is None:
        start = prev = n
    elif n == prev + 1:
        prev = n
    else:
        ranges.append((start, prev)); start = prev = n
if start is not None:
    ranges.append((start, prev))
print("lines of contracts/simple-udt/src/main.rs executed by the overflow tx:")
print("  " + ", ".join(f"{a}" if a == b else f"{a}-{b}" for a, b in ranges))
PY
