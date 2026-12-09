cur_dir = $(dir $(abspath $(firstword $(MAKEFILE_LIST))))

TOP := $(cur_dir)
CARGO_ARGS :=
MODE := release
CLANG := $(shell $(TOP)/scripts/find_clang)
CONTRACT :=
CLEAN_BUILD_DIR_FIRST := true
BUILD_DIR := build/$(MODE)

SCHEMA := schema/vault.mol
SCHEMA_JSON := schema/vault.json
RUST_GEN := contracts/vault-core/src/generated.rs
TS_GEN_JS := packages/sdk/src/generated/vault.js
TS_GEN_DTS := packages/sdk/src/generated/vault.d.ts

ifeq (debug,$(MODE))
	CUSTOM_RUSTFLAGS ?= -C debug-assertions
	MODE_ARGS :=
else
	CUSTOM_RUSTFLAGS ?=
	MODE_ARGS := --release
endif

export CUSTOM_RUSTFLAGS
export TOP
export CARGO_ARGS
export MODE
export CLANG
export BUILD_DIR

default: build test

generate:
	mkdir -p $(dir $(RUST_GEN)) $(dir $(TS_GEN_JS))
	moleculec --language rust --schema-file $(SCHEMA) > $(RUST_GEN)
	rustfmt --edition 2024 $(RUST_GEN)
	moleculec --language - --schema-file $(SCHEMA) --format json > $(SCHEMA_JSON)
	moleculec-es -inputFile $(SCHEMA_JSON) -outputFile $(TS_GEN_JS) \
		-generateTypeScriptDefinition true -hasBigInt true

check-schema:
	@set -eu; \
	command -v moleculec >/dev/null 2>&1 || { echo "Error: moleculec not found in PATH" >&2; exit 1; }; \
	command -v moleculec-es >/dev/null 2>&1 || { echo "Error: moleculec-es not found in PATH" >&2; exit 1; }; \
	TMPDIR=$$(mktemp -d); \
	trap 'rm -rf "$$TMPDIR"' EXIT; \
	moleculec --language rust --schema-file $(SCHEMA) > "$$TMPDIR/generated.rs"; \
	rustfmt --edition 2024 "$$TMPDIR/generated.rs"; \
	diff -u $(RUST_GEN) "$$TMPDIR/generated.rs"; \
	moleculec --language - --schema-file $(SCHEMA) --format json > "$$TMPDIR/vault.json"; \
	diff -u $(SCHEMA_JSON) "$$TMPDIR/vault.json"; \
	moleculec-es -inputFile "$$TMPDIR/vault.json" -outputFile "$$TMPDIR/vault.js" \
		-generateTypeScriptDefinition true -hasBigInt true; \
	diff -u $(TS_GEN_JS) "$$TMPDIR/vault.js"; \
	diff -u $(TS_GEN_DTS) "$$TMPDIR/vault.d.ts"; \
	echo "Schema check passed: generated artifacts match $(SCHEMA)"

build:
	@if [ "x$(CLEAN_BUILD_DIR_FIRST)" = "xtrue" ]; then \
		echo "Cleaning $(BUILD_DIR) directory..."; \
		rm -rf $(BUILD_DIR); \
	fi
	mkdir -p $(BUILD_DIR)
	@set -eu; \
	if [ "x$(CONTRACT)" = "x" ]; then \
		for contract in $(wildcard contracts/*); do \
			if [ -f "$$contract/Makefile" ]; then \
				$(MAKE) -e -C $$contract build; \
			fi; \
		done; \
	else \
		$(MAKE) -e -C contracts/$(CONTRACT) build; \
	fi

test:
	cargo test --workspace $(CARGO_ARGS)

check:
	cargo check --workspace --all-targets $(CARGO_ARGS)

clippy:
	cargo clippy --workspace --all-targets $(CARGO_ARGS) -- -D warnings

fmt:
	cargo fmt --all $(CARGO_ARGS)

fmt-check:
	cargo fmt --all -- --check $(CARGO_ARGS)

mutants:
	cargo mutants -p vault-core $(CARGO_ARGS)

clean:
	rm -rf build
	cargo clean

.PHONY: default generate check-schema build test check clippy fmt fmt-check mutants clean
