use crate::{Loader, verify_and_dump_failed_tx};
use ckb_testtool::{
    ckb_types::{
        bytes::Bytes,
        core::{Cycle, TransactionBuilder},
        packed::{CellInput, CellOutput},
        prelude::*,
    },
    context::Context,
};

const CKB: u64 = 100_000_000;
const MAX_CYCLES: u64 = 70_000_000;
const ERR_BAD_ARGS: i8 = 1;

fn build_valid_vault_config_args() -> Bytes {
    let mut buf = Vec::with_capacity(88);
    buf.extend_from_slice(&[0x11u8; 32]); // provider_lock_hash
    buf.extend_from_slice(&[0x22u8; 32]); // owner_lock_hash
    buf.extend_from_slice(&20_000_000_000_000_000_000u128.to_le_bytes()); // amount (> u64::MAX)
    buf.extend_from_slice(&(0x8000_0000_0000_0000u64 | 100).to_le_bytes()); // period_since (100 rel blocks)
    assert_eq!(buf.len(), 88);
    Bytes::from(buf)
}

fn run_vault_lock_tx(args: Bytes, dump_on_err: bool) -> Result<Cycle, String> {
    let mut context = Context::default();
    let loader = Loader::default();
    let vault_bin = loader.load_binary("autopay-vault-lock");
    let vault_out_point = context.deploy_cell(vault_bin);

    let vault_lock = context
        .build_script(&vault_out_point, args)
        .expect("build vault lock script");

    let input_out_point = context.create_cell(
        CellOutput::new_builder()
            .capacity(200 * CKB)
            .lock(vault_lock.clone())
            .build(),
        Bytes::new(),
    );

    let tx = TransactionBuilder::default()
        .input(
            CellInput::new_builder()
                .previous_output(input_out_point)
                .build(),
        )
        .output(
            CellOutput::new_builder()
                .capacity(199 * CKB)
                .lock(vault_lock)
                .build(),
        )
        .output_data(Bytes::new().pack())
        .build();

    let tx = context.complete_tx(tx);
    let result = if dump_on_err {
        verify_and_dump_failed_tx(&context, &tx, MAX_CYCLES)
    } else {
        context.verify_tx(&tx, MAX_CYCLES)
    };
    result.map_err(|err| err.to_string())
}

fn assert_lock_error_code(res: Result<Cycle, String>, expected_code: i8) {
    let err = res.expect_err("expected transaction verification to fail");
    let expected_fragment = format!("error code {expected_code}");
    assert!(
        err.contains("Lock") && err.contains(&expected_fragment),
        "expected Lock script failure with `{expected_fragment}`, got: {err}"
    );
}

#[test]
fn autopay_vault_lock_accepts_valid_88_byte_vault_config() {
    let cycles = run_vault_lock_tx(build_valid_vault_config_args(), true)
        .expect("valid 88-byte VaultConfig args must pass");
    println!("autopay-vault-lock valid 88B args cycles: {cycles}");
    assert!(cycles > 0, "expected non-zero execution cycles");
}

#[test]
fn autopay_vault_lock_rejects_empty_0_byte_args_with_bad_args() {
    let res = run_vault_lock_tx(Bytes::new(), false);
    assert_lock_error_code(res, ERR_BAD_ARGS);
}

#[test]
fn autopay_vault_lock_rejects_short_87_byte_args_with_bad_args() {
    let short = build_valid_vault_config_args().slice(..87);
    assert_eq!(short.len(), 87);
    let res = run_vault_lock_tx(short, false);
    assert_lock_error_code(res, ERR_BAD_ARGS);
}

#[test]
fn autopay_vault_lock_rejects_long_89_byte_args_with_bad_args() {
    let mut long = build_valid_vault_config_args().to_vec();
    long.push(0x00);
    assert_eq!(long.len(), 89);
    let res = run_vault_lock_tx(Bytes::from(long), false);
    assert_lock_error_code(res, ERR_BAD_ARGS);
}
