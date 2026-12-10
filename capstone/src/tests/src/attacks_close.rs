use crate::harness::{
    CKB, ERR_BAD_SUCCESSOR, ERR_BALANCE_SUFFICIENT, ERR_DATA_SHORT, ERR_MULTIPLE_VAULT_INPUTS,
    ERR_REFUND_MISSING, ERR_TOO_EARLY, Env, PERIOD_100, TWENTY_TOKENS_18D, assert_lock_error_code,
    cell_out, udt_bytes, udt_bytes_with_tail,
};
use ckb_testtool::ckb_types::{bytes::Bytes, core::ScriptHashType};

// =============================================================================
// Permissionless `close` attacks (17 cases, CKB + xUDT + cross-deploy)
// =============================================================================

#[test]
fn attack_close_ckb_before_grace_over() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_cap = 189 * CKB; // depleted (189 - 129 = 60 < 61)
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(vault_cap, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100 - 1), (fee_in, 0)],
        vec![
            (cell_out(vault_cap, &e.owner, None), Bytes::new()),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_TOO_EARLY);
}

#[test]
fn attack_close_udt_before_grace_over() {
    let e = Env::new();
    let vault_cap = 210 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(vault_cap, &vault_lock, Some(&e.token_t), udt_bytes(0));
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100 - 1), (fee_in, 0)],
        vec![
            (cell_out(vault_cap, &e.owner, None), Bytes::new()),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_TOO_EARLY);
}

#[test]
fn attack_close_ckb_while_balance_sufficient() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_cap = 190 * CKB; // exact boundary: 190 - 129 = 61 == amount -> sufficient
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(vault_cap, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(vault_cap, &e.owner, None), Bytes::new()),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BALANCE_SUFFICIENT);
}

#[test]
fn attack_close_udt_while_balance_sufficient() {
    let e = Env::new();
    let vault_cap = 210 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    // Exact boundary: tokens == amount -> sufficient.
    let vault_in = e.add_cell(
        vault_cap,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(vault_cap, &e.owner, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BALANCE_SUFFICIENT);
}

#[test]
fn attack_close_ckb_refund_to_wrong_lock() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_cap = 189 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(vault_cap, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(vault_cap, &e.attacker, None), Bytes::new()),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_REFUND_MISSING);
}

#[test]
fn attack_close_ckb_refund_with_hostile_output_only_type_script() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_cap = 189 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(vault_cap, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(vault_cap, &e.owner, Some(&e.output_only)),
                Bytes::new(),
            ),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_REFUND_MISSING);
}

#[test]
fn attack_close_udt_ckb_refund_with_hostile_output_only_type_script() {
    let e = Env::new();
    let vault_cap = 210 * CKB;
    let leftover = 5_000_000_000_000_000_000u128;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        vault_cap,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(leftover),
    );
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    // Owner gets tokens in a 150 CKB T cell, but the remaining 60 CKB refund is poisoned with
    // `output-only` type script -> does not count toward owner_refund_ckb -> RefundMissing.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(150 * CKB, &e.owner, Some(&e.token_t)),
                udt_bytes(leftover),
            ),
            (
                cell_out(60 * CKB, &e.owner, Some(&e.output_only)),
                Bytes::new(),
            ),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_REFUND_MISSING);
}

#[test]
fn attack_close_ckb_plain_refund_with_non_empty_data() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_cap = 189 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(vault_cap, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(vault_cap, &e.owner, None),
                Bytes::from_static(&[0xEE]),
            ),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_REFUND_MISSING);
}

#[test]
fn attack_close_udt_zero_token_plain_refund_with_non_empty_data() {
    let e = Env::new();
    let vault_cap = 210 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(vault_cap, &vault_lock, Some(&e.token_t), udt_bytes(0));
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(vault_cap, &e.owner, None),
                Bytes::from_static(&[0x01]),
            ),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_REFUND_MISSING);
}

#[test]
fn attack_close_udt_t_refund_with_17b_data() {
    let e = Env::new();
    let vault_cap = 210 * CKB;
    let leftover = 5_000_000_000_000_000_000u128;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        vault_cap,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(leftover),
    );
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    // Position 3 skips T outputs != 16B: counts neither for CKB nor for tokens -> RefundMissing.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(vault_cap, &e.owner, Some(&e.token_t)),
                udt_bytes_with_tail(leftover, &[0xAA]),
            ),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_REFUND_MISSING);
}

#[test]
fn attack_close_ckb_partial_ckb_refund() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_cap = 189 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(vault_cap, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(vault_cap - 1, &e.owner, None), Bytes::new()),
            (cell_out(99 * CKB + 1, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_REFUND_MISSING);
}

#[test]
fn attack_close_udt_partial_ckb_refund() {
    let e = Env::new();
    let vault_cap = 210 * CKB;
    let leftover = 5_000_000_000_000_000_000u128;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        vault_cap,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(leftover),
    );
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    // Full tokens refunded, but CKB refund is 1 shannon short.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(vault_cap - 1, &e.owner, Some(&e.token_t)),
                udt_bytes(leftover),
            ),
            (cell_out(99 * CKB + 1, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_REFUND_MISSING);
}

#[test]
fn attack_close_udt_partial_token_refund() {
    let e = Env::new();
    let vault_cap = 210 * CKB;
    let leftover = 5_000_000_000_000_000_000u128;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        vault_cap,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(leftover),
    );
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    // Full CKB refunded, but 1 unit of leftover token is burned/withheld.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(vault_cap, &e.owner, Some(&e.token_t)),
                udt_bytes(leftover - 1),
            ),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_REFUND_MISSING);
}

#[test]
fn attack_close_ckb_leaving_vault_output() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_cap = 189 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(vault_cap, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(200 * CKB, &e.attacker, None, Bytes::new());

    // Leaving a vault output causes resolve_mode to pick Collect; depleted vault fails BadSuccessor.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(vault_cap, &e.owner, None), Bytes::new()),
            (cell_out(130 * CKB, &vault_lock, None), Bytes::new()),
            (cell_out(69 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_SUCCESSOR);
}

#[test]
fn attack_close_two_vaults_of_one_owner_with_one_shared_refund() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_cap = 189 * CKB;
    let vault_lock_a = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_lock_b = e.vault_lock(&e.other, &e.owner, u128::from(amount), PERIOD_100);
    let vault_a = e.add_cell(vault_cap, &vault_lock_a, None, Bytes::new());
    let vault_b = e.add_cell(vault_cap, &vault_lock_b, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    // Both depleted vaults of the same owner closed in 1 tx with only 189 CKB refunded (attacker steals 189 CKB).
    let tx = e.build_tx(
        vec![(vault_a, PERIOD_100), (vault_b, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(vault_cap, &e.owner, None), Bytes::new()),
            (
                cell_out(99 * CKB + vault_cap, &e.attacker, None),
                Bytes::new(),
            ),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_MULTIPLE_VAULT_INPUTS);
}

#[test]
fn attack_close_v1_and_v2_vaults_of_one_owner_with_one_shared_refund() {
    let e = Env::new();
    let v2_op = e.deploy_v2();
    let amount = 61 * CKB;
    let vault_cap = 189 * CKB;

    let v1_lock = e.vault_lock_with(
        &e.vault_op,
        ScriptHashType::Data2,
        &e.provider,
        &e.owner,
        u128::from(amount),
        PERIOD_100,
    );
    let v2_lock = e.vault_lock_with(
        &v2_op,
        ScriptHashType::Data2,
        &e.provider,
        &e.owner,
        u128::from(amount),
        PERIOD_100,
    );
    let vault_v1 = e.add_cell(vault_cap, &v1_lock, None, Bytes::new());
    let vault_v2 = e.add_cell(vault_cap, &v2_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    // v1 sees only itself + full 189 CKB refund and passes; v2 sees v1 + v2 -> MultipleVaultInputs.
    let tx = e.build_tx(
        vec![(vault_v1, PERIOD_100), (vault_v2, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(vault_cap, &e.owner, None), Bytes::new()),
            (
                cell_out(99 * CKB + vault_cap, &e.attacker, None),
                Bytes::new(),
            ),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_MULTIPLE_VAULT_INPUTS);
}

#[test]
fn attack_close_udt_input_data_under_16b() {
    let e = Env::new();
    let vault_cap = 210 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        vault_cap,
        &vault_lock,
        Some(&e.token_t),
        Bytes::from(vec![0x00u8; 15]),
    );
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(vault_cap, &e.owner, None), Bytes::new()),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_DATA_SHORT);
}

#[test]
fn attack_close_v2_vault_leaving_v1_vault_at_output_0() {
    let e = Env::new();
    let v2_op = e.deploy_v2();
    let amount = 61 * CKB;
    let vault_cap = 189 * CKB;

    let v2_lock = e.vault_lock_with(
        &v2_op,
        ScriptHashType::Data2,
        &e.provider,
        &e.owner,
        u128::from(amount),
        PERIOD_100,
    );
    let v1_lock = e.vault_lock_with(
        &e.vault_op,
        ScriptHashType::Data2,
        &e.provider,
        &e.owner,
        u128::from(amount),
        PERIOD_100,
    );
    let vault_v2 = e.add_cell(vault_cap, &v2_lock, None, Bytes::new());
    let fee_in = e.add_cell(200 * CKB, &e.attacker, None, Bytes::new());

    // v2 counts v1 at Output[0] as a guarded vault output (count == 1 -> Collect mode),
    // then rejects Output[0] because lock_hash(v1) != self_script_hash(v2) -> BadSuccessor (13).
    let tx = e.build_tx(
        vec![(vault_v2, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(vault_cap, &v1_lock, None), Bytes::new()),
            (cell_out(199 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_SUCCESSOR);
}

#[test]
fn attack_close_ckb_split_clean_short_plus_dirty_output_only() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_cap = 189 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(vault_cap, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    // 100 CKB clean + 89 CKB with hostile `output-only` type = 189 CKB nominal, only 100 CKB counts.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(100 * CKB, &e.owner, None), Bytes::new()),
            (
                cell_out(89 * CKB, &e.owner, Some(&e.output_only)),
                Bytes::new(),
            ),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_REFUND_MISSING);
}

#[test]
fn attack_close_ckb_split_clean_short_plus_dirty_1b_data() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_cap = 189 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(vault_cap, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    // 100 CKB clean + 89 CKB with 1B junk data = 189 CKB nominal, only 100 CKB counts.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(100 * CKB, &e.owner, None), Bytes::new()),
            (
                cell_out(89 * CKB, &e.owner, None),
                Bytes::from_static(&[0x77]),
            ),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_REFUND_MISSING);
}

#[test]
fn attack_close_udt_leftover_plain_ckb_owner_plus_17b_t_owner() {
    let e = Env::new();
    let vault_cap = 210 * CKB;
    let leftover = 50u128;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        vault_cap,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(leftover),
    );
    let fee_in = e.add_cell(300 * CKB, &e.attacker, None, Bytes::new());

    // Owner gets full 210 CKB plain, plus 50 tokens in a dirty 17B T cell (skipped -> 0 tokens).
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(vault_cap, &e.owner, None), Bytes::new()),
            (
                cell_out(160 * CKB, &e.owner, Some(&e.token_t)),
                udt_bytes_with_tail(leftover, &[0xAA]),
            ),
            (cell_out(139 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_REFUND_MISSING);
}

#[test]
fn attack_close_udt_leftover_plain_ckb_owner_plus_16b_t_attacker() {
    let e = Env::new();
    let vault_cap = 210 * CKB;
    let leftover = 50u128;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        vault_cap,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(leftover),
    );
    let fee_in = e.add_cell(300 * CKB, &e.attacker, None, Bytes::new());

    // Owner gets full 210 CKB plain, but attacker steals the 50 leftover tokens in a 16B T cell.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(vault_cap, &e.owner, None), Bytes::new()),
            (
                cell_out(150 * CKB, &e.attacker, Some(&e.token_t)),
                udt_bytes(leftover),
            ),
            (cell_out(149 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_REFUND_MISSING);
}

#[test]
fn attack_close_udt_zero_tokens_refund_with_wrong_token_u() {
    let e = Env::new();
    let vault_cap = 210 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(vault_cap, &vault_lock, Some(&e.token_t), udt_bytes(0));
    let attacker_u_in = e.add_cell(150 * CKB, &e.attacker, Some(&e.token_u), udt_bytes(0));
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    // 0-token vault refunded with wrong token U cell -> counts neither for CKB nor T -> RefundMissing.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (attacker_u_in, 0), (fee_in, 0)],
        vec![
            (
                cell_out(vault_cap, &e.owner, Some(&e.token_u)),
                udt_bytes(0),
            ),
            (cell_out(249 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_REFUND_MISSING);
}

#[test]
fn attack_close_udt_zero_tokens_refund_with_token_t_17b() {
    let e = Env::new();
    let vault_cap = 210 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(vault_cap, &vault_lock, Some(&e.token_t), udt_bytes(0));
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    // 0-token vault refunded with 17B token T cell -> Position 3 skips != 16B -> RefundMissing.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(vault_cap, &e.owner, Some(&e.token_t)),
                udt_bytes_with_tail(0, &[0xBB]),
            ),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_REFUND_MISSING);
}
