use crate::{Loader, verify_and_dump_failed_tx};
use ckb_testtool::{
    builtin::ALWAYS_SUCCESS,
    ckb_types::{
        bytes::Bytes,
        core::{Cycle, ScriptHashType, TransactionBuilder, TransactionView},
        packed::{CellInput, CellOutput, OutPoint, Script, ScriptOpt},
        prelude::*,
    },
    context::Context,
};
use std::cell::RefCell;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

pub const CKB: u64 = 100_000_000;
pub const MAX_CYCLES: u64 = 70_000_000;
pub const TWENTY_TOKENS_18D: u128 = 20_000_000_000_000_000_000; // 20 * 10^18 > u64::MAX

pub const REL_BLOCK: u64 = 0x8000_0000_0000_0000;
pub const REL_EPOCH: u64 = 0xA000_0000_0000_0000;
pub const REL_TIME: u64 = 0xC000_0000_0000_0000;
pub const REL_BAD_METRIC: u64 = 0xE000_0000_0000_0000;
pub const RESERVED_BIT_56: u64 = 0x0100_0000_0000_0000;
pub const PERIOD_100: u64 = REL_BLOCK | 100;

// On-chain Error discriminants (vault_core::Error, System Design §4.5.4)
pub const ERR_BAD_ARGS: i8 = 1;
pub const ERR_MULTIPLE_VAULT_INPUTS: i8 = 2;
pub const ERR_MULTIPLE_VAULT_OUTPUTS: i8 = 3;
pub const ERR_ZERO_AMOUNT: i8 = 9;
pub const ERR_BAD_SINCE: i8 = 10;
pub const ERR_TOO_EARLY: i8 = 11;
pub const ERR_UNDERPAID: i8 = 12;
pub const ERR_BAD_SUCCESSOR: i8 = 13;
pub const ERR_BALANCE_SUFFICIENT: i8 = 14;
pub const ERR_REFUND_MISSING: i8 = 15;
pub const ERR_BAD_INPUT_DATA: i8 = 16;
pub const ERR_SUCCESSOR_TYPE: i8 = 17;
pub const ERR_SUCCESSOR_CAPACITY: i8 = 18;
pub const ERR_SUCCESSOR_AMOUNT: i8 = 19;
pub const ERR_SUCCESSOR_TAIL: i8 = 20;
pub const ERR_DATA_SHORT: i8 = 21;
pub const ERR_OVERFLOW: i8 = 22;
pub const ERR_OUTPUT_ONLY_SPEND: i8 = 66;

static V2_VAULT_BIN: OnceLock<Bytes> = OnceLock::new();

fn sibling_llvm_tool(clang: &str, tool: &str) -> String {
    let path = Path::new(clang);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .expect("clang binary filename must be utf-8");
    let replaced = file_name.replacen("clang", tool, 1);
    match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir.join(replaced).to_string_lossy().into(),
        _ => replaced,
    }
}

pub fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("tests crate must reside under workspace root")
        .to_path_buf()
}

pub fn load_fixture(name: &str) -> Bytes {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("fixtures")
        .join(name);
    std::fs::read(&path)
        .unwrap_or_else(|e| panic!("fixture {path:?} missing: {e}"))
        .into()
}

pub fn v1_vault_binary() -> Bytes {
    Loader::default().load_binary("autopay-vault-lock")
}

/// Build (once per test process) a v2 `autopay-vault-lock` binary whose compiled
/// `PREVIOUS_DEPLOY_DATA_HASHES` contains `data_hash(v1)`. Uses an isolated target
/// directory (`target/prev-deploy-v2`) and never touches `build/release/autopay-vault-lock`.
pub fn v2_vault_binary() -> Bytes {
    V2_VAULT_BIN
        .get_or_init(|| {
            let root = workspace_root();
            let v1_bin = v1_vault_binary();
            let v1_hash = CellOutput::calc_data_hash(&v1_bin);
            let mut v1_hex = String::with_capacity(64);
            for b in v1_hash.as_slice() {
                let _ = write!(v1_hex, "{b:02x}");
            }

            let find_clang = root.join("scripts/find_clang");
            let clang_out = Command::new(&find_clang)
                .output()
                .unwrap_or_else(|e| panic!("failed to run {find_clang:?}: {e}"));
            assert!(
                clang_out.status.success(),
                "find_clang failed: {}",
                String::from_utf8_lossy(&clang_out.stderr)
            );
            let clang = String::from_utf8(clang_out.stdout)
                .expect("clang path must be utf-8")
                .trim()
                .to_string();
            let ar = sibling_llvm_tool(&clang, "llvm-ar");
            let objcopy = sibling_llvm_tool(&clang, "llvm-objcopy");

            let target_dir = root.join("target/prev-deploy-v2");
            let manifest = root.join("contracts/autopay-vault-lock/Cargo.toml");
            let rustflags = "-C target-feature=+zba,+zbb,+zbc,+zbs -C passes=lower-atomic";

            let status = Command::new("cargo")
                .args([
                    "build",
                    "--manifest-path",
                    manifest.to_str().expect("utf-8 manifest path"),
                    "--target",
                    "riscv64imac-unknown-none-elf",
                    "--release",
                    "--target-dir",
                    target_dir.to_str().expect("utf-8 target dir"),
                ])
                .env("RUSTFLAGS", rustflags)
                .env("TARGET_CC", &clang)
                .env("TARGET_AR", &ar)
                .env("AUTOPAY_PREV_DEPLOY_HASHES", &v1_hex)
                .status()
                .expect("failed to invoke cargo build for v2 binary");
            assert!(status.success(), "cargo build for v2 binary failed");

            let raw_bin =
                target_dir.join("riscv64imac-unknown-none-elf/release/autopay-vault-lock");
            let stripped_bin = target_dir.join("autopay-vault-lock.stripped");
            std::fs::copy(&raw_bin, &stripped_bin)
                .unwrap_or_else(|e| panic!("copy {raw_bin:?} -> {stripped_bin:?} failed: {e}"));

            let strip_status = Command::new(&objcopy)
                .args([
                    "--strip-debug",
                    "--strip-all",
                    stripped_bin.to_str().expect("utf-8 stripped path"),
                ])
                .status()
                .unwrap_or_else(|e| panic!("failed to run {objcopy}: {e}"));
            assert!(strip_status.success(), "{objcopy} failed on v2 binary");

            let v2_bytes = Bytes::from(
                std::fs::read(&stripped_bin)
                    .unwrap_or_else(|e| panic!("failed to read {stripped_bin:?}: {e}")),
            );
            let v2_hash = CellOutput::calc_data_hash(&v2_bytes);
            assert_ne!(
                v2_hash, v1_hash,
                "v2 binary must have a distinct data_hash from v1"
            );
            v2_bytes
        })
        .clone()
}

pub fn encode_vault_args(
    provider: &Script,
    owner: &Script,
    amount: u128,
    period_since: u64,
) -> Bytes {
    let mut buf = Vec::with_capacity(88);
    buf.extend_from_slice(provider.calc_script_hash().as_slice());
    buf.extend_from_slice(owner.calc_script_hash().as_slice());
    buf.extend_from_slice(&amount.to_le_bytes());
    buf.extend_from_slice(&period_since.to_le_bytes());
    assert_eq!(buf.len(), 88);
    Bytes::from(buf)
}

pub fn udt_bytes(amount: u128) -> Bytes {
    Bytes::from(amount.to_le_bytes().to_vec())
}

pub fn udt_bytes_with_tail(amount: u128, tail: &[u8]) -> Bytes {
    let mut v = amount.to_le_bytes().to_vec();
    v.extend_from_slice(tail);
    Bytes::from(v)
}

pub fn cell_out(cap: u64, lock: &Script, ty: Option<&Script>) -> CellOutput {
    CellOutput::new_builder()
        .capacity(cap)
        .lock(lock.clone())
        .type_(ScriptOpt::new_builder().set(ty.cloned()).build())
        .build()
}

pub fn cell_in(out_point: OutPoint, since: u64) -> CellInput {
    CellInput::new_builder()
        .previous_output(out_point)
        .since(since)
        .build()
}

pub fn assert_script_error_code(
    res: Result<Cycle, String>,
    expected_source: &str,
    expected_code: i8,
) {
    let err = res.expect_err("expected transaction verification to fail");
    let prefix = format!("error code {expected_code}");
    let exact_code_match = err.match_indices(&prefix).any(|(idx, _)| {
        let rest = &err[idx + prefix.len()..];
        rest.is_empty() || !rest.as_bytes()[0].is_ascii_digit()
    });
    assert!(
        err.contains(expected_source) && exact_code_match,
        "expected {expected_source} script failure with exact `{prefix}`, got: {err}"
    );
}

pub fn assert_lock_error_code(res: Result<Cycle, String>, expected_code: i8) {
    assert_script_error_code(res, "Lock", expected_code);
}

pub fn assert_type_error_code(res: Result<Cycle, String>, expected_code: i8) {
    assert_script_error_code(res, "Type", expected_code);
}

pub struct Env {
    ctx: RefCell<Context>,
    pub always_op: OutPoint,
    pub vault_op: OutPoint,
    pub owner: Script,
    pub provider: Script,
    pub keeper: Script,
    pub attacker: Script,
    pub other: Script,
    pub token_t: Script,
    pub token_t_flags: Script,
    pub token_u: Script,
    pub output_only: Script,
}

impl Env {
    pub fn new() -> Self {
        let mut ctx = Context::default();
        let always_op = ctx.deploy_cell(ALWAYS_SUCCESS.clone());
        let vault_op = ctx.deploy_cell(v1_vault_binary());
        let xudt_op = ctx.deploy_cell(load_fixture("xudt"));
        let output_only_op = ctx.deploy_cell(load_fixture("output-only"));

        let tag = |ctx: &mut Context, s: &str| {
            ctx.build_script(&always_op, Bytes::copy_from_slice(s.as_bytes()))
                .expect("build always-success lock")
        };

        let owner = tag(&mut ctx, "owner");
        let provider = tag(&mut ctx, "provider");
        let keeper = tag(&mut ctx, "keeper");
        let attacker = tag(&mut ctx, "attacker");
        let other = tag(&mut ctx, "other");
        let issuer_t = tag(&mut ctx, "issuer-t");
        let issuer_u = tag(&mut ctx, "issuer-u");

        let t_args_32 = Bytes::copy_from_slice(issuer_t.calc_script_hash().as_slice());
        let mut t_args_36 = issuer_t.calc_script_hash().as_slice().to_vec();
        t_args_36.extend_from_slice(&[0, 0, 0, 0]);
        let u_args_32 = Bytes::copy_from_slice(issuer_u.calc_script_hash().as_slice());

        let token_t = ctx
            .build_script_with_hash_type(&xudt_op, ScriptHashType::Data2, t_args_32)
            .expect("build xudt T (32B)");
        let token_t_flags = ctx
            .build_script_with_hash_type(&xudt_op, ScriptHashType::Data2, Bytes::from(t_args_36))
            .expect("build xudt T (36B)");
        let token_u = ctx
            .build_script_with_hash_type(&xudt_op, ScriptHashType::Data2, u_args_32)
            .expect("build xudt U (32B)");
        let output_only = ctx
            .build_script_with_hash_type(&output_only_op, ScriptHashType::Data2, Bytes::new())
            .expect("build output-only type");

        Self {
            ctx: RefCell::new(ctx),
            always_op,
            vault_op,
            owner,
            provider,
            keeper,
            attacker,
            other,
            token_t,
            token_t_flags,
            token_u,
            output_only,
        }
    }

    pub fn tag_lock(&self, tag: &[u8]) -> Script {
        self.ctx
            .borrow_mut()
            .build_script(&self.always_op, Bytes::copy_from_slice(tag))
            .expect("build custom always-success lock")
    }

    pub fn deploy_v2(&self) -> OutPoint {
        self.ctx.borrow_mut().deploy_cell(v2_vault_binary())
    }

    pub fn vault_lock_raw_args(&self, args: Bytes) -> Script {
        self.ctx
            .borrow_mut()
            .build_script_with_hash_type(&self.vault_op, ScriptHashType::Data2, args)
            .expect("build vault lock with custom args")
    }

    pub fn vault_lock(
        &self,
        provider: &Script,
        owner: &Script,
        amount: u128,
        period_since: u64,
    ) -> Script {
        self.vault_lock_with(
            &self.vault_op,
            ScriptHashType::Data2,
            provider,
            owner,
            amount,
            period_since,
        )
    }

    pub fn vault_lock_with(
        &self,
        code_op: &OutPoint,
        hash_type: ScriptHashType,
        provider: &Script,
        owner: &Script,
        amount: u128,
        period_since: u64,
    ) -> Script {
        let args = encode_vault_args(provider, owner, amount, period_since);
        self.ctx
            .borrow_mut()
            .build_script_with_hash_type(code_op, hash_type, args)
            .expect("build vault lock")
    }

    pub fn add_cell(&self, cap: u64, lock: &Script, ty: Option<&Script>, data: Bytes) -> OutPoint {
        self.ctx
            .borrow_mut()
            .create_cell(cell_out(cap, lock, ty), data)
    }

    pub fn build_tx(
        &self,
        inputs: Vec<(OutPoint, u64)>,
        outputs: Vec<(CellOutput, Bytes)>,
    ) -> TransactionView {
        let mut builder = TransactionBuilder::default();
        for (op, since) in inputs {
            builder = builder.input(cell_in(op, since));
        }
        for (out, data) in outputs {
            builder = builder.output(out).output_data(data.pack());
        }
        self.ctx.borrow_mut().complete_tx(builder.build())
    }

    pub fn verify_ok(&self, tx: &TransactionView) -> Cycle {
        let ctx = self.ctx.borrow();
        verify_and_dump_failed_tx(&ctx, tx, MAX_CYCLES)
            .unwrap_or_else(|e| panic!("expected tx to pass, got error: {e}"))
    }

    pub fn verify_res(&self, tx: &TransactionView) -> Result<Cycle, String> {
        self.ctx
            .borrow()
            .verify_tx(tx, MAX_CYCLES)
            .map_err(|e| e.to_string())
    }
}
