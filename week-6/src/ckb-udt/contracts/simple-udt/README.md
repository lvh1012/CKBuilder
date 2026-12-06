# simple-udt

An sUDT-like Type Script (RFC 0025 rules), rewritten in Rust for Week 6.

| Item | Layout |
|------|--------|
| Type `args` | first 32 bytes = owner lock hash (extra bytes are ignored) |
| Cell data | first 16 bytes = amount, `uint128` little-endian (extra bytes are ignored) |
| Owner mode | some **input** has a Lock whose hash equals the owner lock hash → mint / burn allowed, balance rule skipped |
| Normal mode | `sum(GroupInput amounts) >= sum(GroupOutput amounts)` |

Exit codes: `1`-`9` syscall errors, `10` args shorter than 32 bytes, `11` cell data shorter than 16 bytes,
`12` amount sum overflows `u128`, `13` outputs hold more tokens than inputs.
