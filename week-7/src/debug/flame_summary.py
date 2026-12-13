#!/usr/bin/env python3
"""Summarise a ckb-debugger --flamegraph-output file (folded stacks: "a;b;c <cycles>").

Usage: flame_summary.py <folded-file> [top-n]
Prints inclusive cycles (function + everything it calls) and self cycles, as a percentage of
the instruction cycles in the file. To draw an SVG instead: `cargo install inferno`, then
`inferno-flamegraph < file > flame.svg`.
"""
import collections
import sys


def short(frame: str) -> str:
    # "/path/to/file.rs:function" -> "file.rs:function"
    return frame.split("/")[-1] if "/" in frame else frame


def main() -> None:
    path = sys.argv[1]
    top = int(sys.argv[2]) if len(sys.argv) > 2 else 12
    total = 0
    inclusive = collections.Counter()
    own = collections.Counter()
    with open(path) as f:
        for line in f:
            line = line.rstrip("\n")
            if not line.strip():
                continue
            stack, cycles = line.rsplit(" ", 1)
            cycles = int(cycles)
            frames = [short(x.strip()) for x in stack.split(";")]
            total += cycles
            own[frames[-1]] += cycles
            for fn in set(frames):
                inclusive[fn] += cycles
    print(f"total instruction cycles in {path}: {total}")
    print(f"\ninclusive (top {top}):")
    for fn, c in inclusive.most_common(top):
        print(f"  {c:>7} {100 * c / total:5.1f}%  {fn}")
    print(f"\nself (top {top}):")
    for fn, c in own.most_common(top):
        print(f"  {c:>7} {100 * c / total:5.1f}%  {fn}")


if __name__ == "__main__":
    main()
