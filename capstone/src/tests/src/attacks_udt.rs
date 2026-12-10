use crate::harness::{
    CKB, ERR_BAD_INPUT_DATA, ERR_BAD_SUCCESSOR, ERR_DATA_SHORT, ERR_SUCCESSOR_AMOUNT,
    ERR_SUCCESSOR_CAPACITY, ERR_SUCCESSOR_TAIL, ERR_SUCCESSOR_TYPE, ERR_UNDERPAID, Env, PERIOD_100,
    TWENTY_TOKENS_18D, assert_lock_error_code, cell_out, udt_bytes, udt_bytes_with_tail,
};
use ckb_testtool::ckb_types::{bytes::Bytes, core::ScriptHashType, prelude::*};

// =============================================================================
// xUDT-mode attacks with real `tests/fixtures/xudt` binary (16 cases)
// =============================================================================

#[test]
fn attack_udt_successor_without_type() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, None),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(349 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_SUCCESSOR_TYPE);
}

#[test]
fn attack_udt_successor_with_token_u() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let attacker_u_in = e.add_cell(
        150 * CKB,
        &e.attacker,
        Some(&e.token_u),
        udt_bytes(9 * TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (attacker_u_in, 0), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_u)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.attacker, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (cell_out(349 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_SUCCESSOR_TYPE);
}

#[test]
fn attack_udt_successor_token_burn() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    // 200e18 -> 170e18 successor + 20e18 payout (10e18 burned; xUDT allows burn, vault lock must reject).
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(8 * TWENTY_TOKENS_18D + TWENTY_TOKENS_18D / 2),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(349 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_SUCCESSOR_AMOUNT);
}

#[test]
fn attack_udt_successor_ckb_capacity_decreased_210_to_209() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(209 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(350 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_SUCCESSOR_CAPACITY);
}

#[test]
fn attack_udt_successor_ckb_capacity_increased_210_to_211() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(211 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(348 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_SUCCESSOR_CAPACITY);
}

#[test]
fn attack_udt_successor_extra_tail_over_16b() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        220 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(220 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes_with_tail(9 * TWENTY_TOKENS_18D, &[0xAA]),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(349 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_SUCCESSOR_TAIL);
}

#[test]
fn attack_udt_successor_data_short_under_16b() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                Bytes::from_static(&[1, 2, 3, 4]),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(349 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_DATA_SHORT);
}

#[test]
fn attack_udt_vault_input_over_16b_on_collect() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        220 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes_with_tail(10 * TWENTY_TOKENS_18D, &[0xBB]),
    );
    let fee_in = e.add_cell(500 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(220 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(349 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_INPUT_DATA);
}

#[test]
fn attack_udt_vault_input_under_16b_on_collect() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        Bytes::from(vec![0x11u8; 15]),
    );
    let fee_in = e.add_cell(500 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(0),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(349 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_DATA_SHORT);
}

#[test]
fn attack_udt_payout_burn() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    // 200e18 -> 180e18 successor + 10e18 payout (10e18 burned; xUDT allows burn, lock must reject).
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D / 2),
            ),
            (cell_out(349 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_UNDERPAID);
}

#[test]
fn attack_udt_payout_in_token_u() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let attacker_u_in = e.add_cell(
        150 * CKB,
        &e.attacker,
        Some(&e.token_u),
        udt_bytes(TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (attacker_u_in, 0), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_u)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.attacker, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(349 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_UNDERPAID);
}

#[test]
fn attack_udt_payout_type_t_with_17b_data() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    // Position 3 skips T outputs != 16B -> provider counted as 0 -> Underpaid.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(160 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes_with_tail(TWENTY_TOKENS_18D, &[0xCC]),
            ),
            (cell_out(339 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_UNDERPAID);
}

#[test]
fn attack_udt_payout_type_t_with_short_data() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    // Position 3 skips T outputs < 16B -> provider counted as 0 -> Underpaid.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                Bytes::from(vec![0xFFu8; 15]),
            ),
            (cell_out(349 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_UNDERPAID);
}

#[test]
fn attack_udt_provider_own_16b_t_cell_recycled() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let provider_t_in = e.add_cell(
        150 * CKB,
        &e.provider,
        Some(&e.token_t),
        udt_bytes(TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    // Provider input 16B (amount) recycled as output (amount) => net 0; attacker steals amount.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (provider_t_in, 0), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.attacker, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(349 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_UNDERPAID);
}

#[test]
fn attack_udt_provider_own_17b_t_cell_recycled_netting() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    // Provider's existing T input has 17B data (extra tail byte): Position 4 MUST still net its
    // 16B LE prefix so the attacker cannot bypass input netting with a >16B provider cell.
    let provider_t_in = e.add_cell(
        160 * CKB,
        &e.provider,
        Some(&e.token_t),
        udt_bytes_with_tail(TWENTY_TOKENS_18D, &[0xDD]),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (provider_t_in, 0), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.attacker, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(359 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_UNDERPAID);
}

#[test]
fn attack_udt_provider_t_input_under_16b() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    // Malformed provider T input < 16B: Position 4 rejects with DataShort (21).
    let provider_t_in = e.add_cell(
        150 * CKB,
        &e.provider,
        Some(&e.token_t),
        Bytes::from_static(&[1, 2, 3, 4, 5, 6, 7, 8]),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (provider_t_in, 0), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(499 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_DATA_SHORT);
}

#[test]
fn attack_udt_successor_hash_type_changed_data2_to_data1() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let flipped_lock = vault_lock
        .clone()
        .as_builder()
        .hash_type(ScriptHashType::Data1)
        .build();
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &flipped_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(349 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_SUCCESSOR);
}

#[test]
fn attack_udt_successor_hash_type_changed_data2_to_type() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let flipped_lock = vault_lock
        .clone()
        .as_builder()
        .hash_type(ScriptHashType::Type)
        .build();
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &flipped_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(349 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_SUCCESSOR);
}

#[test]
fn attack_udt_successor_different_lock_args() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let tampered_lock = e.vault_lock(&e.attacker, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &tampered_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(349 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_SUCCESSOR);
}

#[test]
fn attack_udt_successor_not_at_output_0() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    // Payout at Output[0], vault successor shifted to Output[1].
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (cell_out(349 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_SUCCESSOR);
}

#[test]
fn attack_udt_depleted_input_tokens_less_than_amount() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let depleted_tokens = TWENTY_TOKENS_18D - 1;
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(depleted_tokens),
    );
    let keeper_t_in = e.add_cell(150 * CKB, &e.attacker, Some(&e.token_t), udt_bytes(1));
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    // Even if keeper tops up payout to `amount`, vault `input_tokens.checked_sub(amount)` is None -> 19.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (keeper_t_in, 0), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(0),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(499 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_SUCCESSOR_AMOUNT);
}

#[test]
fn attack_udt_provider_multi_input_16b_plus_17b_netting_underpaid() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    // Provider has two T inputs: 16B (50) + 17B (50) -> Position 4 nets total 100.
    let prov_in_16b = e.add_cell(150 * CKB, &e.provider, Some(&e.token_t), udt_bytes(50));
    let prov_in_17b = e.add_cell(
        160 * CKB,
        &e.provider,
        Some(&e.token_t),
        udt_bytes_with_tail(50, &[0xEE]),
    );
    let fee_in = e.add_cell(200 * CKB, &e.attacker, None, Bytes::new());

    // Provider output = 100 + amount - 1 -> net = amount - 1 -> Underpaid (12).
    let tx = e.build_tx(
        vec![
            (vault_in, PERIOD_100),
            (prov_in_16b, 0),
            (prov_in_17b, 0),
            (fee_in, 0),
        ],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(100 + TWENTY_TOKENS_18D - 1),
            ),
            (cell_out(359 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_UNDERPAID);
}

#[test]
fn happy_udt_provider_multi_input_16b_plus_17b_netting_exact_passes() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let prov_in_16b = e.add_cell(150 * CKB, &e.provider, Some(&e.token_t), udt_bytes(50));
    let prov_in_17b = e.add_cell(
        160 * CKB,
        &e.provider,
        Some(&e.token_t),
        udt_bytes_with_tail(50, &[0xEE]),
    );
    let fee_in = e.add_cell(200 * CKB, &e.keeper, None, Bytes::new());

    // Exact netting: 100 (in) + amount -> output 100 + amount -> PASS.
    let tx = e.build_tx(
        vec![
            (vault_in, PERIOD_100),
            (prov_in_16b, 0),
            (prov_in_17b, 0),
            (fee_in, 0),
        ],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(100 + TWENTY_TOKENS_18D),
            ),
            (cell_out(359 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    e.verify_ok(&tx);
}
