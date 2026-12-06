# Regenerate the Rust and TypeScript bindings from schema/token.mol.
# Needs: moleculec (cargo install moleculec --locked) and
#        moleculec-es (https://github.com/nervosnetwork/moleculec-es/releases) in PATH.
SCHEMA := schema/token.mol

.PHONY: generate test clean

generate:
	moleculec --language rust --schema-file $(SCHEMA) > rust/src/generated.rs
	rustfmt --edition 2021 rust/src/generated.rs
	moleculec --language - --schema-file $(SCHEMA) --format json > schema/token.json
	moleculec-es -inputFile schema/token.json -outputFile ts/token.js \
		-generateTypeScriptDefinition true -hasBigInt true

test:
	cargo test --manifest-path rust/Cargo.toml
	node --test ts/

clean:
	rm -rf rust/target
