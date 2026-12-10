use crate::harness::{
    CKB, ERR_BAD_INPUT_DATA, ERR_BAD_SUCCESSOR, ERR_BALANCE_SUFFICIENT, ERR_OVERFLOW,
    ERR_REFUND_MISSING, ERR_SUCCESSOR_TAIL, ERR_TOO_EARLY, ERR_UNDERPAID, Env, PERIOD_100,
    TWENTY_TOKENS_18D, assert_lock_error_code, cell_out, udt_bytes, udt_bytes_with_tail,
};
use ckb_testtool::ckb_types::bytes::Bytes;

// =============================================================================
// 1. Arithmetic Overflow (`Error::Overflow = 22`) with mock type `T = ALWAYS_SUCCESS`
// =============================================================================

#[test]
fn attack_overflow_provider_out_tokens_returns_overflow_22() {
    let e = Env::new();
    let mock_t = e.tag_lock(b"mock-token-t");
    let vault_lock = e.vault_lock(&e.provider, &e.owner, 10, PERIOD_100);
    let vault_in = e.add_cell(210 * CKB, &vault_lock, Some(&mock_t), udt_bytes(20));
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    // Two clean 16B T outputs to provider summing u128::MAX + 1 -> checked_add_u128 -> Overflow (22).
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&mock_t)),
                udt_bytes(10),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&mock_t)),
                udt_bytes(u128::MAX),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&mock_t)),
                udt_bytes(1),
            ),
            (cell_out(199 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_OVERFLOW);
}

#[test]
fn attack_overflow_provider_in_tokens_16b_plus_17b_returns_overflow_22() {
    let e = Env::new();
    let mock_t = e.tag_lock(b"mock-token-t");
    let vault_lock = e.vault_lock(&e.provider, &e.owner, 10, PERIOD_100);
    let vault_in = e.add_cell(210 * CKB, &vault_lock, Some(&mock_t), udt_bytes(20));
    // Position 4 sums every provider T input >= 16B: 16B u128::MAX + 17B 1 -> Overflow (22).
    let prov_in_1 = e.add_cell(150 * CKB, &e.provider, Some(&mock_t), udt_bytes(u128::MAX));
    let prov_in_2 = e.add_cell(
        160 * CKB,
        &e.provider,
        Some(&mock_t),
        udt_bytes_with_tail(1, &[0xAA]),
    );

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (prov_in_1, 0), (prov_in_2, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&mock_t)),
                udt_bytes(10),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&mock_t)),
                udt_bytes(10),
            ),
            (cell_out(159 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_OVERFLOW);
}

#[test]
fn attack_overflow_owner_refund_tokens_returns_overflow_22() {
    let e = Env::new();
    let mock_t = e.tag_lock(b"mock-token-t");
    let vault_lock = e.vault_lock(&e.provider, &e.owner, 100, PERIOD_100);
    let vault_in = e.add_cell(210 * CKB, &vault_lock, Some(&mock_t), udt_bytes(50));
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    // Two clean 16B T outputs to owner summing u128::MAX + 1 -> Overflow (22).
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(150 * CKB, &e.owner, Some(&mock_t)),
                udt_bytes(u128::MAX),
            ),
            (cell_out(150 * CKB, &e.owner, Some(&mock_t)), udt_bytes(1)),
            (cell_out(409 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_OVERFLOW);
}

#[test]
fn edge_provider_out_u128_max_plus_17b_skipped_does_not_false_overflow() {
    let e = Env::new();
    let mock_t = e.tag_lock(b"mock-token-t");
    let vault_lock = e.vault_lock(&e.provider, &e.owner, 10, PERIOD_100);
    let vault_in = e.add_cell(210 * CKB, &vault_lock, Some(&mock_t), udt_bytes(20));
    let fee_in = e.add_cell(500 * CKB, &e.keeper, None, Bytes::new());

    // Position 3 skips the 17B output completely, so u128::MAX + (skipped 1) does NOT overflow.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&mock_t)),
                udt_bytes(10),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&mock_t)),
                udt_bytes(u128::MAX),
            ),
            (
                cell_out(160 * CKB, &e.provider, Some(&mock_t)),
                udt_bytes_with_tail(1, &[0xBB]),
            ),
            (cell_out(189 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    e.verify_ok(&tx);
}

// =============================================================================
// 2. Zero-Heap DoS stress tests (256 KB cell_data & 500 KB lock.args)
// =============================================================================

#[test]
fn dos_ckb_collect_500kb_foreign_args_and_256kb_foreign_data_passes_o1() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let huge_lock = e.tag_lock(&vec![0x55u8; 500 * 1024]);
    let huge_data = Bytes::from(vec![0xAAu8; 256 * 1024]);

    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let foreign_in = e.add_cell(900_000 * CKB, &huge_lock, None, huge_data.clone());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (foreign_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(899_999 * CKB, &huge_lock, None), huge_data),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] dos_ckb_collect_500kb_args_256kb_data: {cycles}");
    assert!(cycles < 50_000, "expected O(1) cycles, got {cycles}");
}

#[test]
fn dos_xudt_collect_500kb_foreign_args_and_256kb_provider_t_input_passes() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let huge_lock = e.tag_lock(&vec![0x55u8; 500 * 1024]);
    let huge_provider_data = udt_bytes_with_tail(5 * TWENTY_TOKENS_18D, &vec![0xCCu8; 256 * 1024]);

    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let provider_in = e.add_cell(
        300_000 * CKB,
        &e.provider,
        Some(&e.token_t),
        huge_provider_data,
    );
    let foreign_in = e.add_cell(600_000 * CKB, &huge_lock, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (provider_in, 0), (foreign_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(300_000 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(6 * TWENTY_TOKENS_18D),
            ),
            (cell_out(599_999 * CKB, &huge_lock, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] dos_xudt_collect_500kb_args_256kb_provider_input: {cycles}");
    assert!(cycles < 100_000, "expected O(1) cycles, got {cycles}");
}

#[test]
fn dos_xudt_close_500kb_foreign_args_and_256kb_depleted_vault_input_passes() {
    let e = Env::new();
    let vault_cap = 300_000 * CKB;
    let leftover = 5_000_000_000_000_000_000u128;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let huge_lock = e.tag_lock(&vec![0x55u8; 500 * 1024]);
    let huge_vault_data = udt_bytes_with_tail(leftover, &vec![0xDDu8; 256 * 1024]);

    let vault_in = e.add_cell(vault_cap, &vault_lock, Some(&e.token_t), huge_vault_data);
    let foreign_in = e.add_cell(600_000 * CKB, &huge_lock, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (foreign_in, 0)],
        vec![
            (
                cell_out(vault_cap, &e.owner, Some(&e.token_t)),
                udt_bytes(leftover),
            ),
            (cell_out(599_999 * CKB, &huge_lock, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] dos_xudt_close_500kb_args_256kb_vault_input: {cycles}");
    assert!(cycles < 100_000, "expected O(1) cycles, got {cycles}");
}

#[test]
fn dos_ckb_vault_input_256kb_data_rejected_bad_input_data() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(
        300_000 * CKB,
        &vault_lock,
        None,
        Bytes::from(vec![0xEEu8; 256 * 1024]),
    );
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(300_000 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_INPUT_DATA);
}

#[test]
fn dos_ckb_successor_256kb_data_rejected_bad_successor() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300_000 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(300_000 * CKB - amount, &vault_lock, None),
                Bytes::from(vec![0xFFu8; 256 * 1024]),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_SUCCESSOR);
}

#[test]
fn dos_xudt_vault_input_256kb_data_rejected_bad_input_data() {
    let e = Env::new();
    let vault_cap = 300_000 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let huge_vault_data = udt_bytes_with_tail(10 * TWENTY_TOKENS_18D, &vec![0xABu8; 256 * 1024]);
    let vault_in = e.add_cell(vault_cap, &vault_lock, Some(&e.token_t), huge_vault_data);
    let fee_in = e.add_cell(500 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(vault_cap, &vault_lock, Some(&e.token_t)),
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

// =============================================================================
// 3. Self-paying negative cases, Pre-check precedence, and 0B args boundary
// =============================================================================

#[test]
fn attack_self_paying_ckb_negative_cases() {
    let amount = 61 * CKB;

    // 1) Underpaid -> 12
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.owner, &e.owner, u128::from(amount), PERIOD_100);
        let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
        let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());
        let tx = e.build_tx(
            vec![(vault_in, PERIOD_100), (fee_in, 0)],
            vec![
                (
                    cell_out(300 * CKB - amount, &vault_lock, None),
                    Bytes::new(),
                ),
                (cell_out(amount - 1, &e.owner, None), Bytes::new()),
                (cell_out(99 * CKB + 1, &e.attacker, None), Bytes::new()),
            ],
        );
        assert_lock_error_code(e.verify_res(&tx), ERR_UNDERPAID);
    }

    // 2) Too early -> 11
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.owner, &e.owner, u128::from(amount), PERIOD_100);
        let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
        let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());
        let tx = e.build_tx(
            vec![(vault_in, PERIOD_100 - 1), (fee_in, 0)],
            vec![
                (
                    cell_out(300 * CKB - amount, &vault_lock, None),
                    Bytes::new(),
                ),
                (cell_out(amount, &e.owner, None), Bytes::new()),
                (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
            ],
        );
        assert_lock_error_code(e.verify_res(&tx), ERR_TOO_EARLY);
    }

    // 3) Close while sufficient -> 14
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.owner, &e.owner, u128::from(amount), PERIOD_100);
        let vault_in = e.add_cell(190 * CKB, &vault_lock, None, Bytes::new());
        let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());
        let tx = e.build_tx(
            vec![(vault_in, PERIOD_100), (fee_in, 0)],
            vec![
                (cell_out(190 * CKB, &e.owner, None), Bytes::new()),
                (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
            ],
        );
        assert_lock_error_code(e.verify_res(&tx), ERR_BALANCE_SUFFICIENT);
    }

    // 4) Close missing refund -> 15
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.owner, &e.owner, u128::from(amount), PERIOD_100);
        let vault_in = e.add_cell(189 * CKB, &vault_lock, None, Bytes::new());
        let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());
        let tx = e.build_tx(
            vec![(vault_in, PERIOD_100), (fee_in, 0)],
            vec![
                (cell_out(189 * CKB - 1, &e.owner, None), Bytes::new()),
                (cell_out(99 * CKB + 1, &e.attacker, None), Bytes::new()),
            ],
        );
        assert_lock_error_code(e.verify_res(&tx), ERR_REFUND_MISSING);
    }
}

#[test]
fn attack_self_paying_udt_negative_cases_and_valid_collect() {
    // 0) Valid self-paying xUDT collect (owner == provider, no owner input) -> PASS
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.owner, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
        let vault_in = e.add_cell(
            210 * CKB,
            &vault_lock,
            Some(&e.token_t),
            udt_bytes(10 * TWENTY_TOKENS_18D),
        );
        let fee_in = e.add_cell(500 * CKB, &e.keeper, None, Bytes::new());
        let tx = e.build_tx(
            vec![(vault_in, PERIOD_100), (fee_in, 0)],
            vec![
                (
                    cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                    udt_bytes(9 * TWENTY_TOKENS_18D),
                ),
                (
                    cell_out(150 * CKB, &e.owner, Some(&e.token_t)),
                    udt_bytes(TWENTY_TOKENS_18D),
                ),
                (cell_out(349 * CKB, &e.keeper, None), Bytes::new()),
            ],
        );
        e.verify_ok(&tx);
    }

    // 1) Underpaid -> 12
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.owner, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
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
                    udt_bytes(9 * TWENTY_TOKENS_18D),
                ),
                (
                    cell_out(150 * CKB, &e.owner, Some(&e.token_t)),
                    udt_bytes(TWENTY_TOKENS_18D - 1),
                ),
                (cell_out(349 * CKB, &e.attacker, None), Bytes::new()),
            ],
        );
        assert_lock_error_code(e.verify_res(&tx), ERR_UNDERPAID);
    }

    // 2) Too early -> 11
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.owner, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
        let vault_in = e.add_cell(
            210 * CKB,
            &vault_lock,
            Some(&e.token_t),
            udt_bytes(10 * TWENTY_TOKENS_18D),
        );
        let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());
        let tx = e.build_tx(
            vec![(vault_in, PERIOD_100 - 1), (fee_in, 0)],
            vec![
                (
                    cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                    udt_bytes(9 * TWENTY_TOKENS_18D),
                ),
                (
                    cell_out(150 * CKB, &e.owner, Some(&e.token_t)),
                    udt_bytes(TWENTY_TOKENS_18D),
                ),
                (cell_out(349 * CKB, &e.attacker, None), Bytes::new()),
            ],
        );
        assert_lock_error_code(e.verify_res(&tx), ERR_TOO_EARLY);
    }

    // 3) Close while sufficient -> 14
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.owner, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
        let vault_in = e.add_cell(
            210 * CKB,
            &vault_lock,
            Some(&e.token_t),
            udt_bytes(TWENTY_TOKENS_18D),
        );
        let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());
        let tx = e.build_tx(
            vec![(vault_in, PERIOD_100), (fee_in, 0)],
            vec![
                (
                    cell_out(210 * CKB, &e.owner, Some(&e.token_t)),
                    udt_bytes(TWENTY_TOKENS_18D),
                ),
                (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
            ],
        );
        assert_lock_error_code(e.verify_res(&tx), ERR_BALANCE_SUFFICIENT);
    }

    // 4) Close missing refund -> 15
    {
        let e = Env::new();
        let leftover = 50u128;
        let vault_lock = e.vault_lock(&e.owner, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
        let vault_in = e.add_cell(
            210 * CKB,
            &vault_lock,
            Some(&e.token_t),
            udt_bytes(leftover),
        );
        let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());
        let tx = e.build_tx(
            vec![(vault_in, PERIOD_100), (fee_in, 0)],
            vec![
                (
                    cell_out(210 * CKB, &e.owner, Some(&e.token_t)),
                    udt_bytes(leftover - 1),
                ),
                (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
            ],
        );
        assert_lock_error_code(e.verify_res(&tx), ERR_REFUND_MISSING);
    }
}

#[test]
fn precedence_successor_tail_reported_before_provider_input_data_short() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        220 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    // Provider has a <16B T input (would trigger DataShort=21 if scanned before successor check).
    let short_provider_in = e.add_cell(
        150 * CKB,
        &e.provider,
        Some(&e.token_t),
        Bytes::from_static(&[1, 2, 3, 4]),
    );
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    // Successor has 17B tail (SuccessorTail=20). Pre-check MUST report SuccessorTail before DataShort.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (short_provider_in, 0), (fee_in, 0)],
        vec![
            (
                cell_out(220 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes_with_tail(9 * TWENTY_TOKENS_18D, &[0xAA]),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(499 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_SUCCESSOR_TAIL);
}

#[test]
fn precedence_balance_sufficient_reported_before_owner_refund_overflow() {
    let e = Env::new();
    let mock_t = e.tag_lock(b"mock-token-t");
    let vault_lock = e.vault_lock(&e.provider, &e.owner, 100, PERIOD_100);
    // Vault is NOT depleted (input_tokens == 100 == amount).
    let vault_in = e.add_cell(210 * CKB, &vault_lock, Some(&mock_t), udt_bytes(100));
    let fee_in = e.add_cell(500 * CKB, &e.attacker, None, Bytes::new());

    // Outputs would overflow owner_refund_tokens (u128::MAX + 1), but pre-check MUST reject
    // with BalanceSufficient (14) before scanning outputs.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(150 * CKB, &e.owner, Some(&mock_t)),
                udt_bytes(u128::MAX),
            ),
            (cell_out(150 * CKB, &e.owner, Some(&mock_t)), udt_bytes(1)),
            (cell_out(409 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BALANCE_SUFFICIENT);
}

#[test]
fn edge_foreign_cell_0_byte_lock_args_exact_53b_script_passes() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    // 0-byte lock args produces an exact 53-byte Molecule Script (minimum valid length boundary).
    let zero_args_lock = e.tag_lock(&[]);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let foreign_in = e.add_cell(100 * CKB, &zero_args_lock, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (foreign_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB, &zero_args_lock, None), Bytes::new()),
        ],
    );
    e.verify_ok(&tx);
}
