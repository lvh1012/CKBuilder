use vault_core::{
    CloseCkbInput, CloseUdtInput, CollectCkbInput, CollectUdtInput, Error, UdtDataRead,
    VAULT_CONFIG_SIZE, VaultConfig, VaultMode, check_close_ckb, check_close_udt, check_collect_ckb,
    check_collect_udt, check_since_and_amount, checked_add_u128, counts_for_udt_close_ckb_refund,
    decode_vault_config, decode_vault_script_141, extract_script_code_hash,
    is_clean_plain_ckb_cell, is_clean_udt_cell, is_vault_code, parse_u128_le, resolve_mode,
};

const CKB: u64 = 100_000_000;
const TWENTY_TOKENS_18D: u128 = 20_000_000_000_000_000_000; // 20 * 10^18 > u64::MAX

const REL_BLOCK: u64 = 0x8000_0000_0000_0000;
const REL_EPOCH: u64 = 0xA000_0000_0000_0000;
const REL_TIME: u64 = 0xC000_0000_0000_0000;
const REL_BAD_METRIC: u64 = 0xE000_0000_0000_0000;
const RESERVED_BIT_56: u64 = 0x0100_0000_0000_0000;
const PERIOD_10: u64 = REL_BLOCK | 10;

fn encode_vault_config_bytes(
    provider: [u8; 32],
    owner: [u8; 32],
    amount: u128,
    period_since: u64,
) -> [u8; 88] {
    let mut buf = [0u8; 88];
    buf[0..32].copy_from_slice(&provider);
    buf[32..64].copy_from_slice(&owner);
    buf[64..80].copy_from_slice(&amount.to_le_bytes());
    buf[80..88].copy_from_slice(&period_since.to_le_bytes());
    buf
}

fn build_script_header(
    total_len: u32,
    off0: u32,
    off1: u32,
    off2: u32,
    code_hash: [u8; 32],
) -> [u8; 48] {
    let mut header = [0u8; 48];
    header[0..4].copy_from_slice(&total_len.to_le_bytes());
    header[4..8].copy_from_slice(&off0.to_le_bytes());
    header[8..12].copy_from_slice(&off1.to_le_bytes());
    header[12..16].copy_from_slice(&off2.to_le_bytes());
    header[16..48].copy_from_slice(&code_hash);
    header
}

fn valid_collect_ckb() -> CollectCkbInput {
    CollectCkbInput {
        period_since: PERIOD_10,
        input_since: PERIOD_10,
        amount: u128::from(61 * CKB),
        input_cap: 300 * CKB,
        occupied: 129 * CKB,
        input_data_empty: true,
        succ_lock_matches: true,
        succ_type_none: true,
        succ_data_empty: true,
        successor_cap: 239 * CKB,
        provider_out_ckb: u128::from(61 * CKB),
        provider_in_ckb: 0,
    }
}

fn valid_collect_udt() -> CollectUdtInput {
    CollectUdtInput {
        period_since: PERIOD_10,
        input_since: PERIOD_10,
        amount: TWENTY_TOKENS_18D,
        input_cap: 210 * CKB,
        input_data: UdtDataRead::Exact16(10 * TWENTY_TOKENS_18D),
        succ_lock_matches: true,
        succ_type_matches_t: true,
        successor_cap: 210 * CKB,
        successor_data: UdtDataRead::Exact16(9 * TWENTY_TOKENS_18D),
        provider_out_tokens: TWENTY_TOKENS_18D,
        provider_in_tokens: 0,
    }
}

fn valid_close_ckb() -> CloseCkbInput {
    let input_cap = 190 * CKB - 1;
    CloseCkbInput {
        period_since: PERIOD_10,
        input_since: PERIOD_10,
        amount: u128::from(61 * CKB),
        input_cap,
        occupied: 129 * CKB,
        owner_refund_ckb: u128::from(input_cap),
    }
}

fn valid_close_udt() -> CloseUdtInput {
    let input_cap = 210 * CKB;
    let leftover = TWENTY_TOKENS_18D - 1;
    CloseUdtInput {
        period_since: PERIOD_10,
        input_since: PERIOD_10,
        amount: TWENTY_TOKENS_18D,
        input_cap,
        input_tokens: leftover,
        owner_refund_ckb: u128::from(input_cap),
        owner_refund_tokens: leftover,
    }
}

// =============================================================================
// 1. Error i8 discriminants (Capstone System Design §4.5.4)
// =============================================================================

#[test]
fn error_discriminants_match_system_design_spec() {
    assert_eq!(Error::BadArgs as i8, 1);
    assert_eq!(Error::MultipleVaultInputs as i8, 2);
    assert_eq!(Error::MultipleVaultOutputs as i8, 3);
    assert_eq!(Error::BadScriptLayout as i8, 4);
    assert_eq!(Error::ZeroAmount as i8, 9);
    assert_eq!(Error::BadSince as i8, 10);
    assert_eq!(Error::TooEarly as i8, 11);
    assert_eq!(Error::Underpaid as i8, 12);
    assert_eq!(Error::BadSuccessor as i8, 13);
    assert_eq!(Error::BalanceSufficient as i8, 14);
    assert_eq!(Error::RefundMissing as i8, 15);
    assert_eq!(Error::BadInputData as i8, 16);
    assert_eq!(Error::SuccessorType as i8, 17);
    assert_eq!(Error::SuccessorCapacity as i8, 18);
    assert_eq!(Error::SuccessorAmount as i8, 19);
    assert_eq!(Error::SuccessorTail as i8, 20);
    assert_eq!(Error::DataShort as i8, 21);
    assert_eq!(Error::Overflow as i8, 22);
    assert_eq!(Error::SyscallError as i8, 30);
}

// =============================================================================
// 2. decode_vault_config & VAULT_CONFIG_SIZE
// =============================================================================

#[test]
fn vault_config_size_is_exact_88_bytes() {
    assert_eq!(VAULT_CONFIG_SIZE, 88);
}

#[test]
fn decode_vault_config_valid_exact_88_bytes_with_amount_above_u64_max() {
    let mut provider = [0u8; 32];
    let mut owner = [0u8; 32];
    for i in 0..32 {
        provider[i] = (i as u8) + 1;
        owner[i] = (i as u8) + 0x80;
    }
    let period_since = REL_BLOCK | 0x0102_0304_0506;
    let raw = encode_vault_config_bytes(provider, owner, TWENTY_TOKENS_18D, period_since);

    let cfg = decode_vault_config(&raw).expect("valid 88B VaultConfig");
    assert_eq!(
        cfg,
        VaultConfig {
            provider_lock_hash: provider,
            owner_lock_hash: owner,
            amount: TWENTY_TOKENS_18D,
            period_since,
        }
    );
    assert!(cfg.amount > u128::from(u64::MAX));
}

#[test]
fn decode_vault_config_rejects_empty_0_bytes() {
    assert_eq!(decode_vault_config(&[]), Err(Error::BadArgs));
}

#[test]
fn decode_vault_config_rejects_short_87_bytes() {
    let raw = encode_vault_config_bytes([0x11; 32], [0x22; 32], TWENTY_TOKENS_18D, PERIOD_10);
    assert_eq!(decode_vault_config(&raw[..87]), Err(Error::BadArgs));
}

#[test]
fn decode_vault_config_rejects_long_89_bytes() {
    let mut raw = Vec::from(encode_vault_config_bytes(
        [0x11; 32],
        [0x22; 32],
        TWENTY_TOKENS_18D,
        PERIOD_10,
    ));
    raw.push(0x00);
    assert_eq!(decode_vault_config(&raw), Err(Error::BadArgs));
}

// =============================================================================
// 3. extract_script_code_hash
// =============================================================================

#[test]
fn extract_script_code_hash_valid_exact_53_bytes() {
    let mut expected = [0u8; 32];
    for (i, b) in expected.iter_mut().enumerate() {
        *b = (i as u8) + 0x10;
    }
    let header = build_script_header(53, 16, 48, 49, expected);
    assert_eq!(extract_script_code_hash(&header, 53), Ok(expected));
}

#[test]
fn extract_script_code_hash_valid_larger_than_53_bytes() {
    let mut expected = [0u8; 32];
    for (i, b) in expected.iter_mut().enumerate() {
        *b = (i as u8) + 0x40;
    }
    let header = build_script_header(141, 16, 48, 49, expected);
    assert_eq!(extract_script_code_hash(&header, 141), Ok(expected));
}

#[test]
fn extract_script_code_hash_rejects_total_len_48() {
    let header = build_script_header(48, 16, 48, 49, [0xaa; 32]);
    assert_eq!(
        extract_script_code_hash(&header, 48),
        Err(Error::BadScriptLayout)
    );
}

#[test]
fn extract_script_code_hash_rejects_total_len_52() {
    let header = build_script_header(52, 16, 48, 49, [0xaa; 32]);
    assert_eq!(
        extract_script_code_hash(&header, 52),
        Err(Error::BadScriptLayout)
    );
}

#[test]
fn extract_script_code_hash_rejects_declared_size_48_vs_total_len_53() {
    let header = build_script_header(48, 16, 48, 49, [0xaa; 32]);
    assert_eq!(
        extract_script_code_hash(&header, 53),
        Err(Error::BadScriptLayout)
    );
}

#[test]
fn extract_script_code_hash_rejects_declared_size_52_vs_total_len_53() {
    let header = build_script_header(52, 16, 48, 49, [0xaa; 32]);
    assert_eq!(
        extract_script_code_hash(&header, 53),
        Err(Error::BadScriptLayout)
    );
}

#[test]
fn extract_script_code_hash_rejects_declared_size_54_vs_total_len_53() {
    let header = build_script_header(54, 16, 48, 49, [0xaa; 32]);
    assert_eq!(
        extract_script_code_hash(&header, 53),
        Err(Error::BadScriptLayout)
    );
}

#[test]
fn extract_script_code_hash_rejects_total_len_exceeding_u32_max() {
    if usize::BITS > 32 {
        let header = build_script_header(0, 16, 48, 49, [0xaa; 32]);
        assert_eq!(
            extract_script_code_hash(&header, (u32::MAX as usize) + 1),
            Err(Error::BadScriptLayout)
        );
    }
}

#[test]
fn extract_script_code_hash_rejects_wrong_off0() {
    let header = build_script_header(53, 17, 48, 49, [0xaa; 32]);
    assert_eq!(
        extract_script_code_hash(&header, 53),
        Err(Error::BadScriptLayout)
    );
}

#[test]
fn extract_script_code_hash_rejects_wrong_off1() {
    let header = build_script_header(53, 16, 47, 49, [0xaa; 32]);
    assert_eq!(
        extract_script_code_hash(&header, 53),
        Err(Error::BadScriptLayout)
    );
}

#[test]
fn extract_script_code_hash_rejects_wrong_off2() {
    let header = build_script_header(53, 16, 48, 50, [0xaa; 32]);
    assert_eq!(
        extract_script_code_hash(&header, 53),
        Err(Error::BadScriptLayout)
    );
}

// =============================================================================
// 4. is_vault_code
// =============================================================================

#[test]
fn is_vault_code_matches_self_with_empty_prev_deploys() {
    let self_hash = [0x11; 32];
    assert!(is_vault_code(&self_hash, &self_hash, &[]));
}

#[test]
fn is_vault_code_matches_self_with_non_empty_prev_deploys() {
    let self_hash = [0x11; 32];
    let prev = [[0x22; 32], [0x33; 32]];
    assert!(is_vault_code(&self_hash, &self_hash, &prev));
}

#[test]
fn is_vault_code_matches_prev_deploy_hash() {
    let self_hash = [0x11; 32];
    let old_hash = [0x22; 32];
    let prev = [old_hash, [0x33; 32]];
    assert!(is_vault_code(&old_hash, &self_hash, &prev));
}

#[test]
fn is_vault_code_rejects_unknown_with_non_empty_prev_deploys() {
    let self_hash = [0x11; 32];
    let other_hash = [0x99; 32];
    let prev = [[0x22; 32], [0x33; 32]];
    assert!(!is_vault_code(&other_hash, &self_hash, &prev));
}

#[test]
fn is_vault_code_rejects_unknown_with_empty_prev_deploys() {
    let self_hash = [0x11; 32];
    let other_hash = [0x99; 32];
    assert!(!is_vault_code(&other_hash, &self_hash, &[]));
}

// =============================================================================
// 5. checked_add_u128
// =============================================================================

#[test]
fn checked_add_u128_normal_sum() {
    assert_eq!(checked_add_u128(123_456, 654_321), Ok(777_777));
}

#[test]
fn checked_add_u128_exact_max_boundary() {
    assert_eq!(checked_add_u128(u128::MAX - 7, 7), Ok(u128::MAX));
}

#[test]
fn checked_add_u128_overflow() {
    assert_eq!(checked_add_u128(u128::MAX, 1), Err(Error::Overflow));
}

// =============================================================================
// 6. parse_u128_le
// =============================================================================

#[test]
fn parse_u128_le_zero() {
    assert_eq!(parse_u128_le(&[0u8; 16]), 0);
}

#[test]
fn parse_u128_le_twenty_tokens_18_decimals() {
    let bytes = TWENTY_TOKENS_18D.to_le_bytes();
    assert_eq!(parse_u128_le(&bytes), TWENTY_TOKENS_18D);
}

#[test]
fn parse_u128_le_max() {
    assert_eq!(parse_u128_le(&[0xff; 16]), u128::MAX);
}

#[test]
fn parse_u128_le_verifies_little_endian_byte_order() {
    let bytes = [
        0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f,
        0x10,
    ];
    assert_eq!(
        parse_u128_le(&bytes),
        0x100f_0e0d_0c0b_0a09_0807_0605_0403_0201u128
    );
}

// =============================================================================
// 7. resolve_mode
// =============================================================================

#[test]
fn resolve_mode_owner_zero_inputs_zero_outputs() {
    assert_eq!(resolve_mode(true, 0, 0), Ok(VaultMode::Owner));
}

#[test]
fn resolve_mode_owner_one_input_one_output() {
    assert_eq!(resolve_mode(true, 1, 1), Ok(VaultMode::Owner));
}

#[test]
fn resolve_mode_owner_batch_cancel_two_inputs_zero_outputs() {
    assert_eq!(resolve_mode(true, 2, 0), Ok(VaultMode::Owner));
}

#[test]
fn resolve_mode_owner_many_inputs_two_outputs() {
    assert_eq!(resolve_mode(true, 5, 2), Ok(VaultMode::Owner));
}

#[test]
fn resolve_mode_non_owner_zero_vault_inputs_rejected() {
    assert_eq!(resolve_mode(false, 0, 1), Err(Error::MultipleVaultInputs));
}

#[test]
fn resolve_mode_non_owner_two_vault_inputs_rejected() {
    assert_eq!(resolve_mode(false, 2, 1), Err(Error::MultipleVaultInputs));
}

#[test]
fn resolve_mode_non_owner_one_input_zero_outputs_is_close() {
    assert_eq!(resolve_mode(false, 1, 0), Ok(VaultMode::Close));
}

#[test]
fn resolve_mode_non_owner_one_input_one_output_is_collect() {
    assert_eq!(resolve_mode(false, 1, 1), Ok(VaultMode::Collect));
}

#[test]
fn resolve_mode_non_owner_one_input_two_outputs_rejected() {
    assert_eq!(resolve_mode(false, 1, 2), Err(Error::MultipleVaultOutputs));
}

// =============================================================================
// 8. check_since_and_amount (one test per condition + misconfigured args)
// =============================================================================

#[test]
fn check_since_and_amount_valid_on_time() {
    assert_eq!(check_since_and_amount(PERIOD_10, PERIOD_10, 1), Ok(()));
}

#[test]
fn check_since_and_amount_valid_late() {
    assert_eq!(check_since_and_amount(PERIOD_10, PERIOD_10 + 1, 1), Ok(()));
}

#[test]
fn check_since_and_amount_rejects_zero_amount() {
    assert_eq!(
        check_since_and_amount(PERIOD_10, PERIOD_10, 0),
        Err(Error::ZeroAmount)
    );
}

#[test]
fn check_since_and_amount_rejects_too_early() {
    assert_eq!(
        check_since_and_amount(PERIOD_10, PERIOD_10 - 1, 1),
        Err(Error::TooEarly)
    );
}

#[test]
fn check_since_and_amount_rejects_zero_input_since() {
    assert_eq!(
        check_since_and_amount(PERIOD_10, 0, 1),
        Err(Error::BadSince)
    );
}

#[test]
fn check_since_and_amount_rejects_absolute_input_since() {
    assert_eq!(
        check_since_and_amount(PERIOD_10, 10, 1),
        Err(Error::BadSince)
    );
}

#[test]
fn check_since_and_amount_rejects_epoch_input_since() {
    assert_eq!(
        check_since_and_amount(PERIOD_10, REL_EPOCH | 10, 1),
        Err(Error::BadSince)
    );
}

#[test]
fn check_since_and_amount_rejects_timestamp_input_since() {
    assert_eq!(
        check_since_and_amount(PERIOD_10, REL_TIME | 10, 1),
        Err(Error::BadSince)
    );
}

#[test]
fn check_since_and_amount_rejects_invalid_metric_input_since() {
    assert_eq!(
        check_since_and_amount(PERIOD_10, REL_BAD_METRIC | 10, 1),
        Err(Error::BadSince)
    );
}

#[test]
fn check_since_and_amount_rejects_reserved_bit_56_input_since() {
    assert_eq!(
        check_since_and_amount(PERIOD_10, PERIOD_10 | RESERVED_BIT_56, 1),
        Err(Error::BadSince)
    );
}

#[test]
fn check_since_and_amount_rejects_misconfigured_absolute_period_since() {
    assert_eq!(check_since_and_amount(10, 10, 1), Err(Error::BadSince));
}

#[test]
fn check_since_and_amount_rejects_misconfigured_reserved_bit_56_period_since() {
    let bad = PERIOD_10 | RESERVED_BIT_56;
    assert_eq!(check_since_and_amount(bad, bad, 1), Err(Error::BadSince));
}

#[test]
fn check_since_and_amount_rejects_misconfigured_zero_period_since() {
    assert_eq!(
        check_since_and_amount(REL_BLOCK, REL_BLOCK, 1),
        Err(Error::BadSince)
    );
}

#[test]
fn check_since_and_amount_rejects_misconfigured_epoch_period_since() {
    let epoch_period = REL_EPOCH | 10;
    assert_eq!(
        check_since_and_amount(epoch_period, epoch_period, 1),
        Err(Error::BadSince)
    );
}

#[test]
fn check_since_and_amount_rejects_misconfigured_timestamp_period_since() {
    let ts_period = REL_TIME | 10;
    assert_eq!(
        check_since_and_amount(ts_period, ts_period, 1),
        Err(Error::BadSince)
    );
}

#[test]
fn check_since_and_amount_rejects_misconfigured_invalid_metric_period_since() {
    let invalid_metric_period = REL_BAD_METRIC | 10;
    assert_eq!(
        check_since_and_amount(invalid_metric_period, invalid_metric_period, 1),
        Err(Error::BadSince)
    );
}

// =============================================================================
// 9. check_collect_ckb (one test per condition)
// =============================================================================

#[test]
fn collect_ckb_happy_on_time() {
    assert_eq!(check_collect_ckb(&valid_collect_ckb()), Ok(()));
}

#[test]
fn collect_ckb_happy_late() {
    let mut ctx = valid_collect_ckb();
    ctx.input_since = PERIOD_10 + 50;
    assert_eq!(check_collect_ckb(&ctx), Ok(()));
}

#[test]
fn collect_ckb_happy_exact_occupied_boundary() {
    let mut ctx = valid_collect_ckb();
    ctx.input_cap = 190 * CKB;
    ctx.occupied = 129 * CKB;
    ctx.amount = u128::from(61 * CKB);
    ctx.successor_cap = 129 * CKB;
    assert_eq!(check_collect_ckb(&ctx), Ok(()));
}

#[test]
fn collect_ckb_happy_overpaid_provider() {
    let mut ctx = valid_collect_ckb();
    ctx.provider_out_ckb += 1;
    assert_eq!(check_collect_ckb(&ctx), Ok(()));
}

#[test]
fn collect_ckb_happy_provider_netting() {
    let mut ctx = valid_collect_ckb();
    ctx.provider_in_ckb = u128::from(100 * CKB);
    ctx.provider_out_ckb = u128::from(161 * CKB);
    assert_eq!(check_collect_ckb(&ctx), Ok(()));
}

#[test]
fn collect_ckb_rejects_zero_amount() {
    let mut ctx = valid_collect_ckb();
    ctx.amount = 0;
    ctx.successor_cap = ctx.input_cap;
    assert_eq!(check_collect_ckb(&ctx), Err(Error::ZeroAmount));
}

#[test]
fn collect_ckb_rejects_bad_since() {
    let mut ctx = valid_collect_ckb();
    ctx.input_since = 0;
    assert_eq!(check_collect_ckb(&ctx), Err(Error::BadSince));
}

#[test]
fn collect_ckb_rejects_too_early() {
    let mut ctx = valid_collect_ckb();
    ctx.input_since = PERIOD_10 - 1;
    assert_eq!(check_collect_ckb(&ctx), Err(Error::TooEarly));
}

#[test]
fn collect_ckb_rejects_non_empty_input_data() {
    let mut ctx = valid_collect_ckb();
    ctx.input_data_empty = false;
    assert_eq!(check_collect_ckb(&ctx), Err(Error::BadInputData));
}

#[test]
fn collect_ckb_rejects_successor_lock_mismatch() {
    let mut ctx = valid_collect_ckb();
    ctx.succ_lock_matches = false;
    assert_eq!(check_collect_ckb(&ctx), Err(Error::BadSuccessor));
}

#[test]
fn collect_ckb_rejects_successor_type_present() {
    let mut ctx = valid_collect_ckb();
    ctx.succ_type_none = false;
    assert_eq!(check_collect_ckb(&ctx), Err(Error::BadSuccessor));
}

#[test]
fn collect_ckb_rejects_successor_data_non_empty() {
    let mut ctx = valid_collect_ckb();
    ctx.succ_data_empty = false;
    assert_eq!(check_collect_ckb(&ctx), Err(Error::BadSuccessor));
}

#[test]
fn collect_ckb_rejects_below_occupied_even_when_successor_cap_matches_difference() {
    let mut ctx = valid_collect_ckb();
    ctx.input_cap = 150 * CKB;
    ctx.occupied = 129 * CKB;
    ctx.amount = u128::from(61 * CKB);
    ctx.successor_cap = 89 * CKB;
    assert_eq!(check_collect_ckb(&ctx), Err(Error::BadSuccessor));
}

#[test]
fn collect_ckb_rejects_occupied_exceeding_input_cap() {
    let mut ctx = valid_collect_ckb();
    ctx.input_cap = 100 * CKB;
    ctx.occupied = 129 * CKB;
    ctx.amount = u128::from(61 * CKB);
    ctx.successor_cap = 39 * CKB;
    assert_eq!(check_collect_ckb(&ctx), Err(Error::BadSuccessor));
}

#[test]
fn collect_ckb_rejects_successor_cap_lower_fee_from_vault() {
    let mut ctx = valid_collect_ckb();
    ctx.successor_cap -= 1;
    assert_eq!(check_collect_ckb(&ctx), Err(Error::BadSuccessor));
}

#[test]
fn collect_ckb_rejects_successor_cap_higher() {
    let mut ctx = valid_collect_ckb();
    ctx.successor_cap += 1;
    assert_eq!(check_collect_ckb(&ctx), Err(Error::BadSuccessor));
}

#[test]
fn collect_ckb_rejects_amount_above_u64_max() {
    let mut ctx = valid_collect_ckb();
    ctx.amount = u128::from(u64::MAX) + 1;
    ctx.provider_out_ckb = ctx.amount;
    assert_eq!(check_collect_ckb(&ctx), Err(Error::BadSuccessor));
}

#[test]
fn collect_ckb_rejects_provider_net_underflow() {
    let mut ctx = valid_collect_ckb();
    ctx.provider_in_ckb = u128::from(100 * CKB);
    ctx.provider_out_ckb = u128::from(99 * CKB);
    assert_eq!(check_collect_ckb(&ctx), Err(Error::Underpaid));
}

#[test]
fn collect_ckb_rejects_provider_underpaid_by_one_shannon() {
    let mut ctx = valid_collect_ckb();
    ctx.provider_out_ckb = ctx.amount - 1;
    assert_eq!(check_collect_ckb(&ctx), Err(Error::Underpaid));
}

// =============================================================================
// 10. check_collect_udt (one test per condition)
// =============================================================================

#[test]
fn collect_udt_happy_exact_split_above_u64_max() {
    assert_eq!(check_collect_udt(&valid_collect_udt()), Ok(()));
}

#[test]
fn collect_udt_happy_exact_drain_to_zero() {
    let mut ctx = valid_collect_udt();
    ctx.input_data = UdtDataRead::Exact16(TWENTY_TOKENS_18D);
    ctx.successor_data = UdtDataRead::Exact16(0);
    assert_eq!(check_collect_udt(&ctx), Ok(()));
}

#[test]
fn collect_udt_happy_overpaid_provider() {
    let mut ctx = valid_collect_udt();
    ctx.provider_out_tokens += 1;
    assert_eq!(check_collect_udt(&ctx), Ok(()));
}

#[test]
fn collect_udt_happy_provider_netting() {
    let mut ctx = valid_collect_udt();
    ctx.provider_in_tokens = 5 * TWENTY_TOKENS_18D;
    ctx.provider_out_tokens = 6 * TWENTY_TOKENS_18D;
    assert_eq!(check_collect_udt(&ctx), Ok(()));
}

#[test]
fn collect_udt_rejects_zero_amount() {
    let mut ctx = valid_collect_udt();
    ctx.amount = 0;
    ctx.successor_data = ctx.input_data;
    assert_eq!(check_collect_udt(&ctx), Err(Error::ZeroAmount));
}

#[test]
fn collect_udt_rejects_bad_since() {
    let mut ctx = valid_collect_udt();
    ctx.input_since = 0;
    assert_eq!(check_collect_udt(&ctx), Err(Error::BadSince));
}

#[test]
fn collect_udt_rejects_too_early() {
    let mut ctx = valid_collect_udt();
    ctx.input_since = PERIOD_10 - 1;
    assert_eq!(check_collect_udt(&ctx), Err(Error::TooEarly));
}

#[test]
fn collect_udt_rejects_input_data_short() {
    let mut ctx = valid_collect_udt();
    ctx.input_data = UdtDataRead::Short;
    assert_eq!(check_collect_udt(&ctx), Err(Error::DataShort));
}

#[test]
fn collect_udt_rejects_input_data_too_long() {
    let mut ctx = valid_collect_udt();
    ctx.input_data = UdtDataRead::TooLong;
    assert_eq!(check_collect_udt(&ctx), Err(Error::BadInputData));
}

#[test]
fn collect_udt_rejects_successor_lock_mismatch() {
    let mut ctx = valid_collect_udt();
    ctx.succ_lock_matches = false;
    assert_eq!(check_collect_udt(&ctx), Err(Error::BadSuccessor));
}

#[test]
fn collect_udt_rejects_successor_type_mismatch() {
    let mut ctx = valid_collect_udt();
    ctx.succ_type_matches_t = false;
    assert_eq!(check_collect_udt(&ctx), Err(Error::SuccessorType));
}

#[test]
fn collect_udt_rejects_successor_cap_lower() {
    let mut ctx = valid_collect_udt();
    ctx.successor_cap -= 1;
    assert_eq!(check_collect_udt(&ctx), Err(Error::SuccessorCapacity));
}

#[test]
fn collect_udt_rejects_successor_cap_higher() {
    let mut ctx = valid_collect_udt();
    ctx.successor_cap += 1;
    assert_eq!(check_collect_udt(&ctx), Err(Error::SuccessorCapacity));
}

#[test]
fn collect_udt_rejects_successor_data_short() {
    let mut ctx = valid_collect_udt();
    ctx.successor_data = UdtDataRead::Short;
    assert_eq!(check_collect_udt(&ctx), Err(Error::DataShort));
}

#[test]
fn collect_udt_rejects_successor_data_too_long() {
    let mut ctx = valid_collect_udt();
    ctx.successor_data = UdtDataRead::TooLong;
    assert_eq!(check_collect_udt(&ctx), Err(Error::SuccessorTail));
}

#[test]
fn collect_udt_rejects_successor_token_burn() {
    let mut ctx = valid_collect_udt();
    ctx.successor_data = UdtDataRead::Exact16(9 * TWENTY_TOKENS_18D - 1);
    assert_eq!(check_collect_udt(&ctx), Err(Error::SuccessorAmount));
}

#[test]
fn collect_udt_rejects_successor_tokens_too_high() {
    let mut ctx = valid_collect_udt();
    ctx.successor_data = UdtDataRead::Exact16(9 * TWENTY_TOKENS_18D + 1);
    assert_eq!(check_collect_udt(&ctx), Err(Error::SuccessorAmount));
}

#[test]
fn collect_udt_rejects_input_tokens_less_than_amount() {
    let mut ctx = valid_collect_udt();
    ctx.input_data = UdtDataRead::Exact16(TWENTY_TOKENS_18D - 1);
    ctx.successor_data = UdtDataRead::Exact16(0);
    assert_eq!(check_collect_udt(&ctx), Err(Error::SuccessorAmount));
}

#[test]
fn collect_udt_rejects_provider_net_underflow() {
    let mut ctx = valid_collect_udt();
    ctx.provider_in_tokens = 2 * TWENTY_TOKENS_18D;
    ctx.provider_out_tokens = TWENTY_TOKENS_18D;
    assert_eq!(check_collect_udt(&ctx), Err(Error::Underpaid));
}

#[test]
fn collect_udt_rejects_provider_underpaid_by_one_unit() {
    let mut ctx = valid_collect_udt();
    ctx.provider_out_tokens = TWENTY_TOKENS_18D - 1;
    assert_eq!(check_collect_udt(&ctx), Err(Error::Underpaid));
}

// =============================================================================
// 11. check_close_ckb (one test per condition)
// =============================================================================

#[test]
fn close_ckb_happy_just_below_one_charge_exact_refund() {
    assert_eq!(check_close_ckb(&valid_close_ckb()), Ok(()));
}

#[test]
fn close_ckb_happy_extra_refund() {
    let mut ctx = valid_close_ckb();
    ctx.owner_refund_ckb += 1;
    assert_eq!(check_close_ckb(&ctx), Ok(()));
}

#[test]
fn close_ckb_happy_occupied_exceeding_input_cap() {
    let mut ctx = valid_close_ckb();
    ctx.input_cap = 100 * CKB;
    ctx.occupied = 129 * CKB;
    ctx.owner_refund_ckb = u128::from(ctx.input_cap);
    assert_eq!(check_close_ckb(&ctx), Ok(()));
}

#[test]
fn close_ckb_happy_amount_above_u64_max() {
    let mut ctx = valid_close_ckb();
    ctx.input_cap = 500 * CKB;
    ctx.amount = u128::from(u64::MAX) + 1;
    ctx.owner_refund_ckb = u128::from(ctx.input_cap);
    assert_eq!(check_close_ckb(&ctx), Ok(()));
}

#[test]
fn close_ckb_happy_and_collect_disjoint_when_input_has_non_empty_data_high_occupied() {
    // 200 CKB vault with 50B junk data => occupied = 179 CKB, available = 21 CKB < 61 CKB
    let close_ctx = CloseCkbInput {
        period_since: PERIOD_10,
        input_since: PERIOD_10,
        amount: u128::from(61 * CKB),
        input_cap: 200 * CKB,
        occupied: 179 * CKB,
        owner_refund_ckb: u128::from(200 * CKB),
    };
    assert_eq!(check_close_ckb(&close_ctx), Ok(()));

    let collect_ctx = CollectCkbInput {
        period_since: PERIOD_10,
        input_since: PERIOD_10,
        amount: u128::from(61 * CKB),
        input_cap: 200 * CKB,
        occupied: 179 * CKB,
        input_data_empty: false,
        succ_lock_matches: true,
        succ_type_none: true,
        succ_data_empty: true,
        successor_cap: 139 * CKB,
        provider_out_ckb: u128::from(61 * CKB),
        provider_in_ckb: 0,
    };
    assert_eq!(check_collect_ckb(&collect_ctx), Err(Error::BadInputData));
}

#[test]
fn close_ckb_rejects_zero_amount() {
    let mut ctx = valid_close_ckb();
    ctx.amount = 0;
    assert_eq!(check_close_ckb(&ctx), Err(Error::ZeroAmount));
}

#[test]
fn close_ckb_rejects_bad_since() {
    let mut ctx = valid_close_ckb();
    ctx.input_since = 0;
    assert_eq!(check_close_ckb(&ctx), Err(Error::BadSince));
}

#[test]
fn close_ckb_rejects_too_early() {
    let mut ctx = valid_close_ckb();
    ctx.input_since = PERIOD_10 - 1;
    assert_eq!(check_close_ckb(&ctx), Err(Error::TooEarly));
}

#[test]
fn close_ckb_rejects_exact_sufficient_balance() {
    let mut ctx = valid_close_ckb();
    ctx.input_cap = 190 * CKB;
    ctx.occupied = 129 * CKB;
    ctx.owner_refund_ckb = u128::from(ctx.input_cap);
    assert_eq!(check_close_ckb(&ctx), Err(Error::BalanceSufficient));
}

#[test]
fn close_ckb_rejects_surplus_balance() {
    let mut ctx = valid_close_ckb();
    ctx.input_cap = 250 * CKB;
    ctx.occupied = 129 * CKB;
    ctx.owner_refund_ckb = u128::from(ctx.input_cap);
    assert_eq!(check_close_ckb(&ctx), Err(Error::BalanceSufficient));
}

#[test]
fn close_ckb_rejects_refund_short_by_one_shannon() {
    let mut ctx = valid_close_ckb();
    ctx.owner_refund_ckb -= 1;
    assert_eq!(check_close_ckb(&ctx), Err(Error::RefundMissing));
}

// =============================================================================
// 12. check_close_udt (one test per condition)
// =============================================================================

#[test]
fn close_udt_happy_zero_tokens_plain_ckb_refund() {
    let mut ctx = valid_close_udt();
    ctx.input_tokens = 0;
    ctx.owner_refund_tokens = 0;
    assert_eq!(check_close_udt(&ctx), Ok(()));
}

#[test]
fn close_udt_happy_leftover_tokens_exact_refund() {
    assert_eq!(check_close_udt(&valid_close_udt()), Ok(()));
}

#[test]
fn close_udt_happy_extra_ckb_and_token_refund() {
    let mut ctx = valid_close_udt();
    ctx.owner_refund_ckb += CKB as u128;
    ctx.owner_refund_tokens += 1;
    assert_eq!(check_close_udt(&ctx), Ok(()));
}

#[test]
fn close_udt_rejects_zero_amount() {
    let mut ctx = valid_close_udt();
    ctx.amount = 0;
    assert_eq!(check_close_udt(&ctx), Err(Error::ZeroAmount));
}

#[test]
fn close_udt_rejects_bad_since() {
    let mut ctx = valid_close_udt();
    ctx.input_since = 0;
    assert_eq!(check_close_udt(&ctx), Err(Error::BadSince));
}

#[test]
fn close_udt_rejects_too_early() {
    let mut ctx = valid_close_udt();
    ctx.input_since = PERIOD_10 - 1;
    assert_eq!(check_close_udt(&ctx), Err(Error::TooEarly));
}

#[test]
fn close_udt_rejects_exact_sufficient_tokens() {
    let mut ctx = valid_close_udt();
    ctx.input_tokens = TWENTY_TOKENS_18D;
    ctx.owner_refund_tokens = TWENTY_TOKENS_18D;
    assert_eq!(check_close_udt(&ctx), Err(Error::BalanceSufficient));
}

#[test]
fn close_udt_rejects_surplus_tokens() {
    let mut ctx = valid_close_udt();
    ctx.input_tokens = TWENTY_TOKENS_18D + 1;
    ctx.owner_refund_tokens = TWENTY_TOKENS_18D + 1;
    assert_eq!(check_close_udt(&ctx), Err(Error::BalanceSufficient));
}

#[test]
fn close_udt_rejects_ckb_refund_short_by_one_shannon() {
    let mut ctx = valid_close_udt();
    ctx.owner_refund_ckb -= 1;
    assert_eq!(check_close_udt(&ctx), Err(Error::RefundMissing));
}

#[test]
fn close_udt_rejects_token_refund_short_by_one_unit() {
    let mut ctx = valid_close_udt();
    ctx.owner_refund_tokens -= 1;
    assert_eq!(check_close_udt(&ctx), Err(Error::RefundMissing));
}

// =============================================================================
// 13. Cell classifiers (complete truth tables)
// =============================================================================

#[test]
fn is_clean_plain_ckb_cell_no_type_empty_data_true() {
    assert!(is_clean_plain_ckb_cell(false, true));
}

#[test]
fn is_clean_plain_ckb_cell_has_type_empty_data_false() {
    assert!(!is_clean_plain_ckb_cell(true, true));
}

#[test]
fn is_clean_plain_ckb_cell_no_type_non_empty_data_false() {
    assert!(!is_clean_plain_ckb_cell(false, false));
}

#[test]
fn is_clean_plain_ckb_cell_has_type_non_empty_data_false() {
    assert!(!is_clean_plain_ckb_cell(true, false));
}

#[test]
fn is_clean_udt_cell_matching_type_and_16_bytes_true() {
    let t = [0xaa; 32];
    assert!(is_clean_udt_cell(Some(&t), &t, true));
}

#[test]
fn is_clean_udt_cell_none_type_false() {
    let t = [0xaa; 32];
    assert!(!is_clean_udt_cell(None, &t, true));
}

#[test]
fn is_clean_udt_cell_wrong_type_false() {
    let t = [0xaa; 32];
    let other = [0xbb; 32];
    assert!(!is_clean_udt_cell(Some(&other), &t, true));
}

#[test]
fn is_clean_udt_cell_matching_type_non_16_bytes_false() {
    let t = [0xaa; 32];
    assert!(!is_clean_udt_cell(Some(&t), &t, false));
}

#[test]
fn counts_for_udt_close_ckb_refund_plain_empty_true() {
    let t = [0xaa; 32];
    assert!(counts_for_udt_close_ckb_refund(None, &t, true, false));
}

#[test]
fn counts_for_udt_close_ckb_refund_plain_non_empty_false() {
    let t = [0xaa; 32];
    assert!(!counts_for_udt_close_ckb_refund(None, &t, false, false));
}

#[test]
fn counts_for_udt_close_ckb_refund_plain_16_bytes_non_empty_false() {
    let t = [0xaa; 32];
    assert!(!counts_for_udt_close_ckb_refund(None, &t, false, true));
}

#[test]
fn counts_for_udt_close_ckb_refund_matching_type_16_bytes_true() {
    let t = [0xaa; 32];
    assert!(counts_for_udt_close_ckb_refund(Some(&t), &t, false, true));
}

#[test]
fn counts_for_udt_close_ckb_refund_matching_type_non_16_bytes_false() {
    let t = [0xaa; 32];
    assert!(!counts_for_udt_close_ckb_refund(Some(&t), &t, false, false));
}

#[test]
fn counts_for_udt_close_ckb_refund_matching_type_empty_data_false() {
    let t = [0xaa; 32];
    assert!(!counts_for_udt_close_ckb_refund(Some(&t), &t, true, false));
}

#[test]
fn counts_for_udt_close_ckb_refund_wrong_type_16_bytes_false() {
    let t = [0xaa; 32];
    let other = [0xbb; 32];
    assert!(!counts_for_udt_close_ckb_refund(
        Some(&other),
        &t,
        false,
        true
    ));
}

#[test]
fn counts_for_udt_close_ckb_refund_wrong_type_empty_data_false() {
    let t = [0xaa; 32];
    let other = [0xbb; 32];
    assert!(!counts_for_udt_close_ckb_refund(
        Some(&other),
        &t,
        true,
        false
    ));
}

// =============================================================================
// 14. Additional edge cases, cross-language golden vector & blind-spot guards
// =============================================================================

#[test]
fn decode_vault_config_matches_ts_sdk_golden_vector() {
    // Exact 88-byte golden vector shared with packages/sdk/test/config.test.mjs:
    // provider [0..32]: 0x01..=0x20
    // owner    [32..64]: 0x80..=0x9f
    // amount   [64..80]: 20_000_000_000_000_000_000 (0x01158e460913d00000) LE
    // period   [80..88]: 0x8000_0000_0000_0064 (100 relative blocks) LE
    const GOLDEN: [u8; 88] = [
        0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f,
        0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e,
        0x1f, 0x20, 0x80, 0x81, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x8b, 0x8c,
        0x8d, 0x8e, 0x8f, 0x90, 0x91, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0x9b,
        0x9c, 0x9d, 0x9e, 0x9f, 0x00, 0x00, 0xd0, 0x13, 0x09, 0x46, 0x8e, 0x15, 0x01, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x64, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x80,
    ];
    let cfg = decode_vault_config(&GOLDEN).expect("golden vector must decode");
    let expected_provider: [u8; 32] = core::array::from_fn(|i| (i as u8) + 1);
    let expected_owner: [u8; 32] = core::array::from_fn(|i| (i as u8) + 0x80);
    assert_eq!(cfg.provider_lock_hash, expected_provider);
    assert_eq!(cfg.owner_lock_hash, expected_owner);
    assert_eq!(cfg.amount, TWENTY_TOKENS_18D);
    assert_eq!(cfg.period_since, REL_BLOCK | 100);
}

#[test]
fn check_since_and_amount_rejects_every_reserved_bit_56_to_60_on_both_args() {
    for bit in 56..=60 {
        let bad = PERIOD_10 | (1u64 << bit);
        assert_eq!(
            check_since_and_amount(bad, bad, 1),
            Err(Error::BadSince),
            "reserved bit {bit} on period_since/input_since must fail"
        );
    }
    assert_eq!(
        check_since_and_amount(u64::MAX, u64::MAX, 1),
        Err(Error::BadSince)
    );
}

#[test]
fn check_since_and_amount_rejects_zero_period_even_when_input_since_is_nonzero() {
    assert_eq!(
        check_since_and_amount(REL_BLOCK, REL_BLOCK | 1, 1),
        Err(Error::BadSince)
    );
}

#[test]
fn check_since_and_amount_accepts_max_valid_relative_block_since() {
    let max_valid = 0x80ff_ffff_ffff_ffff;
    assert_eq!(check_since_and_amount(max_valid, max_valid, 1), Ok(()));
}

#[test]
fn resolve_mode_non_owner_zero_inputs_zero_outputs_rejected() {
    assert_eq!(resolve_mode(false, 0, 0), Err(Error::MultipleVaultInputs));
}

#[test]
fn collect_ckb_happy_with_zero_occupied_and_u64_max_input_cap() {
    let amount = u128::from(61 * CKB);
    let ctx = CollectCkbInput {
        period_since: PERIOD_10,
        input_since: PERIOD_10,
        amount,
        input_cap: u64::MAX,
        occupied: 0,
        input_data_empty: true,
        succ_lock_matches: true,
        succ_type_none: true,
        succ_data_empty: true,
        successor_cap: u64::MAX - 61 * CKB,
        provider_out_ckb: amount,
        provider_in_ckb: 0,
    };
    assert_eq!(check_collect_ckb(&ctx), Ok(()));
}

#[test]
fn collect_udt_happy_with_u128_max_tokens_and_amount() {
    let ctx = CollectUdtInput {
        period_since: PERIOD_10,
        input_since: PERIOD_10,
        amount: u128::MAX,
        input_cap: 210 * CKB,
        input_data: UdtDataRead::Exact16(u128::MAX),
        succ_lock_matches: true,
        succ_type_matches_t: true,
        successor_cap: 210 * CKB,
        successor_data: UdtDataRead::Exact16(0),
        provider_out_tokens: u128::MAX,
        provider_in_tokens: 0,
    };
    assert_eq!(check_collect_udt(&ctx), Ok(()));
}

#[test]
fn malformed_data_ckb_vault_with_sufficient_balance_is_owner_only() {
    // Non-empty input data with input_cap - occupied >= amount:
    // neither non-owner collect (BadInputData) nor close (BalanceSufficient) passes.
    let mut collect_ctx = valid_collect_ckb();
    collect_ctx.input_data_empty = false;
    assert_eq!(check_collect_ckb(&collect_ctx), Err(Error::BadInputData));

    let close_ctx = CloseCkbInput {
        period_since: collect_ctx.period_since,
        input_since: collect_ctx.input_since,
        amount: collect_ctx.amount,
        input_cap: collect_ctx.input_cap,
        occupied: collect_ctx.occupied,
        owner_refund_ckb: u128::from(collect_ctx.input_cap),
    };
    assert_eq!(check_close_ckb(&close_ctx), Err(Error::BalanceSufficient));
}

#[test]
fn malformed_data_udt_vault_with_sufficient_balance_is_owner_only() {
    // TooLong input data with input_tokens >= amount:
    // neither non-owner collect (BadInputData) nor close (BalanceSufficient) passes.
    let mut collect_ctx = valid_collect_udt();
    collect_ctx.input_data = UdtDataRead::TooLong;
    assert_eq!(check_collect_udt(&collect_ctx), Err(Error::BadInputData));

    let close_ctx = CloseUdtInput {
        period_since: collect_ctx.period_since,
        input_since: collect_ctx.input_since,
        amount: collect_ctx.amount,
        input_cap: collect_ctx.input_cap,
        input_tokens: 10 * TWENTY_TOKENS_18D,
        owner_refund_ckb: u128::from(collect_ctx.input_cap),
        owner_refund_tokens: 10 * TWENTY_TOKENS_18D,
    };
    assert_eq!(check_close_udt(&close_ctx), Err(Error::BalanceSufficient));
}

// =============================================================================
// 15. decode_vault_script_141 (one test per condition)
// =============================================================================

#[allow(clippy::too_many_arguments)]
fn build_vault_script_141(
    total_size: u32,
    off0: u32,
    off1: u32,
    off2: u32,
    code_hash: [u8; 32],
    hash_type: u8,
    args_len: u32,
    args: [u8; 88],
) -> [u8; 141] {
    let mut buf = [0u8; 141];
    buf[0..4].copy_from_slice(&total_size.to_le_bytes());
    buf[4..8].copy_from_slice(&off0.to_le_bytes());
    buf[8..12].copy_from_slice(&off1.to_le_bytes());
    buf[12..16].copy_from_slice(&off2.to_le_bytes());
    buf[16..48].copy_from_slice(&code_hash);
    buf[48] = hash_type;
    buf[49..53].copy_from_slice(&args_len.to_le_bytes());
    buf[53..141].copy_from_slice(&args);
    buf
}

fn valid_vault_script_141_parts() -> ([u8; 32], VaultConfig, [u8; 141]) {
    let code_hash: [u8; 32] = core::array::from_fn(|i| (i as u8) + 0x30);
    let provider: [u8; 32] = core::array::from_fn(|i| (i as u8) + 0x01);
    let owner: [u8; 32] = core::array::from_fn(|i| (i as u8) + 0x80);
    let period_since = REL_BLOCK | 100;
    let args = encode_vault_config_bytes(provider, owner, TWENTY_TOKENS_18D, period_since);
    let buf = build_vault_script_141(141, 16, 48, 49, code_hash, 4, 88, args);
    let cfg = VaultConfig {
        provider_lock_hash: provider,
        owner_lock_hash: owner,
        amount: TWENTY_TOKENS_18D,
        period_since,
    };
    (code_hash, cfg, buf)
}

#[test]
fn decode_vault_script_141_valid_round_trip_with_amount_above_u64_max() {
    let (expected_code_hash, expected_cfg, buf) = valid_vault_script_141_parts();
    let (code_hash, cfg) = decode_vault_script_141(&buf).expect("valid 141B Script");
    assert_eq!(code_hash, expected_code_hash);
    assert_eq!(cfg, expected_cfg);
    assert!(cfg.amount > u128::from(u64::MAX));
}

#[test]
fn decode_vault_script_141_rejects_total_size_too_small() {
    let (_, _, mut buf) = valid_vault_script_141_parts();
    buf[0..4].copy_from_slice(&140u32.to_le_bytes());
    assert_eq!(decode_vault_script_141(&buf), Err(Error::BadScriptLayout));
}

#[test]
fn decode_vault_script_141_rejects_total_size_too_large() {
    let (_, _, mut buf) = valid_vault_script_141_parts();
    buf[0..4].copy_from_slice(&142u32.to_le_bytes());
    assert_eq!(decode_vault_script_141(&buf), Err(Error::BadScriptLayout));
}

#[test]
fn decode_vault_script_141_rejects_wrong_off0() {
    let (_, _, mut buf) = valid_vault_script_141_parts();
    buf[4..8].copy_from_slice(&17u32.to_le_bytes());
    assert_eq!(decode_vault_script_141(&buf), Err(Error::BadScriptLayout));
}

#[test]
fn decode_vault_script_141_rejects_wrong_off1() {
    let (_, _, mut buf) = valid_vault_script_141_parts();
    buf[8..12].copy_from_slice(&47u32.to_le_bytes());
    assert_eq!(decode_vault_script_141(&buf), Err(Error::BadScriptLayout));
}

#[test]
fn decode_vault_script_141_rejects_wrong_off2() {
    let (_, _, mut buf) = valid_vault_script_141_parts();
    buf[12..16].copy_from_slice(&50u32.to_le_bytes());
    assert_eq!(decode_vault_script_141(&buf), Err(Error::BadScriptLayout));
}

#[test]
fn decode_vault_script_141_rejects_args_len_87() {
    let (_, _, mut buf) = valid_vault_script_141_parts();
    buf[49..53].copy_from_slice(&87u32.to_le_bytes());
    assert_eq!(decode_vault_script_141(&buf), Err(Error::BadScriptLayout));
}

#[test]
fn decode_vault_script_141_rejects_args_len_89() {
    let (_, _, mut buf) = valid_vault_script_141_parts();
    buf[49..53].copy_from_slice(&89u32.to_le_bytes());
    assert_eq!(decode_vault_script_141(&buf), Err(Error::BadScriptLayout));
}
