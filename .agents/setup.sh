#!/usr/bin/env bash
set -euo pipefail

# Persist ~/.local/bin on PATH for non-interactive shells
touch "$HOME/.bashrc"
sed -i '/case \$- in/,/esac/d' "$HOME/.bashrc" 2>/dev/null || true
mkdir -p "$HOME/.local/bin"
grep -qxF 'export PATH="$HOME/.local/bin:$PATH"' "$HOME/.bashrc" || echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$HOME/.bashrc"
export PATH="$HOME/.local/bin:$PATH"

# 1. System / LLVM toolchain (clang, llvm-strip, llvm-objcopy, llvm-ar, lld)
if ! command -v clang >/dev/null 2>&1 \
  || ! command -v llvm-strip >/dev/null 2>&1 \
  || ! command -v llvm-objcopy >/dev/null 2>&1 \
  || ! command -v llvm-ar >/dev/null 2>&1 \
  || ! command -v lld >/dev/null 2>&1; then
  sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq clang llvm lld
fi

# 2. Rust RISC-V target and LLVM coverage tools
if ! rustup target list --installed | grep -qx 'riscv64imac-unknown-none-elf'; then
  rustup target add riscv64imac-unknown-none-elf
fi
if ! rustup component list --installed | grep -q '^llvm-tools'; then
  rustup component add llvm-tools-preview
fi

# 2b. Capstone pinned Rust toolchain (capstone/src/rust-toolchain.toml)
if [ -f "capstone/src/rust-toolchain.toml" ]; then
  CAPSTONE_RUST_CHANNEL="$(sed -n 's/^channel *= *"\([^"]*\)"/\1/p' capstone/src/rust-toolchain.toml | head -n 1)"
  if [ -n "$CAPSTONE_RUST_CHANNEL" ]; then
    if ! rustup toolchain list | grep -q "^${CAPSTONE_RUST_CHANNEL}"; then
      rustup toolchain install "$CAPSTONE_RUST_CHANNEL" \
        --component rustfmt,clippy \
        --target riscv64imac-unknown-none-elf
    else
      if ! rustup component list --toolchain "$CAPSTONE_RUST_CHANNEL" --installed | grep -q '^rustfmt'; then
        rustup component add --toolchain "$CAPSTONE_RUST_CHANNEL" rustfmt
      fi
      if ! rustup component list --toolchain "$CAPSTONE_RUST_CHANNEL" --installed | grep -q '^clippy'; then
        rustup component add --toolchain "$CAPSTONE_RUST_CHANNEL" clippy
      fi
      if ! rustup target list --toolchain "$CAPSTONE_RUST_CHANNEL" --installed | grep -qx 'riscv64imac-unknown-none-elf'; then
        rustup target add --toolchain "$CAPSTONE_RUST_CHANNEL" riscv64imac-unknown-none-elf
      fi
    fi
  fi
fi

# 3. Molecule compiler (Rust)
if ! command -v moleculec >/dev/null 2>&1; then
  cargo install moleculec --version 0.9.2 --locked
fi

# Helper to download and install a single binary from a .tar.gz release archive
install_tarball_bin() {
  local bin_name="$1"
  local url="$2"
  local tmpdir
  tmpdir="$(mktemp -d)"
  curl -fsSL "$url" | tar -xz -C "$tmpdir"
  local found
  found="$(find "$tmpdir" -name "$bin_name" -type f | head -n 1)"
  if [ -z "$found" ]; then
    rm -rf "$tmpdir"
    echo "Error: $bin_name not found in $url" >&2
    return 1
  fi
  install -m 0755 "$found" "$HOME/.local/bin/$bin_name"
  rm -rf "$tmpdir"
}

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64)
    RUST_ARCH="x86_64"
    GO_ARCH="amd64"
    ;;
  aarch64|arm64)
    RUST_ARCH="aarch64"
    GO_ARCH="arm64"
    ;;
  *)
    echo "Unsupported architecture: $ARCH" >&2
    exit 1
    ;;
esac

# 4. Prebuilt CKB, Molecule, and Cargo CLI tools
if ! command -v moleculec-es >/dev/null 2>&1; then
  install_tarball_bin moleculec-es \
    "https://github.com/nervosnetwork/moleculec-es/releases/download/0.4.6/moleculec-es_0.4.6_linux_${GO_ARCH}.tar.gz"
fi

if ! command -v ckb-debugger >/dev/null 2>&1; then
  install_tarball_bin ckb-debugger \
    "https://github.com/nervosnetwork/ckb-standalone-debugger/releases/download/v1.1.2/ckb-debugger_v1.1.2_${RUST_ARCH}-unknown-linux-gnu.tar.gz"
fi

if ! command -v cargo-generate >/dev/null 2>&1; then
  install_tarball_bin cargo-generate \
    "https://github.com/cargo-generate/cargo-generate/releases/download/v0.26.0/cargo-generate-v0.26.0-${RUST_ARCH}-unknown-linux-gnu.tar.gz"
fi

if ! command -v cargo-mutants >/dev/null 2>&1; then
  if [ "$RUST_ARCH" = "x86_64" ]; then
    install_tarball_bin cargo-mutants \
      "https://github.com/sourcefrog/cargo-mutants/releases/download/v27.1.0/cargo-mutants-x86_64-unknown-linux-gnu.tar.gz"
  else
    cargo install cargo-mutants --version 27.1.0 --locked
  fi
fi

if ! command -v ckb-cli >/dev/null 2>&1; then
  install_tarball_bin ckb-cli \
    "https://github.com/nervosnetwork/ckb-cli/releases/download/v2.0.0/ckb-cli_v2.0.0_${RUST_ARCH}-unknown-linux-gnu.tar.gz"
fi

# 5. OffCKB CLI and local devnet binary/specs (provides CKB binary & specs/xudt)
if ! command -v offckb >/dev/null 2>&1; then
  npm install -g @offckb/cli --no-audit --no-fund
fi
if [ ! -f "$HOME/.local/share/offckb-nodejs/devnet/specs/xudt" ]; then
  offckb node --daemon
  offckb node stop
fi

# 6. JavaScript / TypeScript workspace dependencies
if [ -f "capstone/src/pnpm-lock.yaml" ]; then
  pnpm --dir capstone/src install --frozen-lockfile
fi
if [ -f "week-5/src/simple-lock/pnpm-lock.yaml" ]; then
  pnpm --dir week-5/src/simple-lock install --frozen-lockfile --ignore-scripts
fi
if [ -f "week-4/src/ccc-next-app/package-lock.json" ]; then
  if [ ! -f "week-4/src/ccc-next-app/node_modules/.package-lock.json" ] \
    || [ "week-4/src/ccc-next-app/package-lock.json" -nt "week-4/src/ccc-next-app/node_modules/.package-lock.json" ]; then
    npm --prefix week-4/src/ccc-next-app ci --no-audit --no-fund
  fi
fi
