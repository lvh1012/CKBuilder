use std::env;
use std::fmt::Write as _;
use std::fs;
use std::path::PathBuf;

const ENV_VAR: &str = "AUTOPAY_PREV_DEPLOY_HASHES";

fn parse_hash_32(raw: &str) -> [u8; 32] {
    let trimmed = raw.trim();
    assert!(
        !trimmed.is_empty(),
        "{ENV_VAR} contains an empty comma-separated entry"
    );
    let hex = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    assert!(
        hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()),
        "{ENV_VAR} entry `{trimmed}` must be exactly 64 ASCII hex digits (32 bytes)"
    );
    let mut out = [0u8; 32];
    for (i, slot) in out.iter_mut().enumerate() {
        let byte_hex = &hex[i * 2..i * 2 + 2];
        *slot = u8::from_str_radix(byte_hex, 16).unwrap_or_else(|_| {
            panic!("{ENV_VAR} entry `{trimmed}` contains invalid hex byte `{byte_hex}`")
        });
    }
    out
}

fn main() {
    println!("cargo:rerun-if-env-changed={ENV_VAR}");
    println!("cargo:rerun-if-changed=build.rs");

    let raw = match env::var(ENV_VAR) {
        Ok(v) => v,
        Err(env::VarError::NotPresent) => String::new(),
        Err(env::VarError::NotUnicode(_)) => panic!("{ENV_VAR} must be valid UTF-8"),
    };
    let trimmed = raw.trim();

    let mut generated = String::from("const PREVIOUS_DEPLOY_DATA_HASHES: &[[u8; 32]] = &[");
    if !trimmed.is_empty() {
        generated.push('\n');
        for entry in trimmed.split(',') {
            let bytes = parse_hash_32(entry);
            generated.push_str("    [");
            for (idx, b) in bytes.iter().enumerate() {
                if idx > 0 {
                    generated.push_str(", ");
                }
                let _ = write!(generated, "0x{b:02x}");
            }
            generated.push_str("],\n");
        }
    }
    generated.push_str("];\n");

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR must be set by Cargo"));
    let dest = out_dir.join("prev_deploy_hashes.rs");
    fs::write(&dest, generated).expect("failed to write prev_deploy_hashes.rs");
}
