use crate::harness::{
    CKB, ERR_BAD_INPUT_DATA, ERR_BAD_SINCE, ERR_BAD_SUCCESSOR, ERR_BALANCE_SUFFICIENT,
    ERR_ZERO_AMOUNT, Env, PERIOD_100, REL_BLOCK, REL_EPOCH, REL_TIME, RESERVED_BIT_56,
    TWENTY_TOKENS_18D, assert_lock_error_code, cell_out, udt_bytes, udt_bytes_with_tail,
};
use ckb_testtool::ckb_types::bytes::Bytes;

fn run_misconfigured_period_collect(bad_period: u64) -> Result<u64, String> {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), bad_period);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    // Paired flags: input_since == period_since so only period_since validation rejects it.
    let tx = e.build_tx(
        vec![(vault_in, bad_period), (fee_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    e.verify_res(&tx)
}

fn run_misconfigured_period_close(bad_period: u64) -> Result<u64, String> {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_cap = 189 * CKB; // depleted
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), bad_period);
    let vault_in = e.add_cell(vault_cap, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, bad_period), (fee_in, 0)],
        vec![
            (cell_out(vault_cap, &e.owner, None), Bytes::new()),
            (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    e.verify_res(&tx)
}

// --- Misconfigured `period_since` (both collect and close -> BadSince = 10) ---

#[test]
fn misconfigured_period_since_absolute_collect_and_close() {
    let bad = 100u64;
    assert_lock_error_code(run_misconfigured_period_collect(bad), ERR_BAD_SINCE);
    assert_lock_error_code(run_misconfigured_period_close(bad), ERR_BAD_SINCE);
}

#[test]
fn misconfigured_period_since_reserved_bits_collect_and_close() {
    let bad = PERIOD_100 | RESERVED_BIT_56;
    assert_lock_error_code(run_misconfigured_period_collect(bad), ERR_BAD_SINCE);
    assert_lock_error_code(run_misconfigured_period_close(bad), ERR_BAD_SINCE);
}

#[test]
fn misconfigured_period_since_zero_value_collect_and_close() {
    let bad = REL_BLOCK; // relative block metric, value == 0
    assert_lock_error_code(run_misconfigured_period_collect(bad), ERR_BAD_SINCE);
    assert_lock_error_code(run_misconfigured_period_close(bad), ERR_BAD_SINCE);
}

#[test]
fn misconfigured_period_since_epoch_metric_collect_and_close() {
    let bad = REL_EPOCH | 10;
    assert_lock_error_code(run_misconfigured_period_collect(bad), ERR_BAD_SINCE);
    assert_lock_error_code(run_misconfigured_period_close(bad), ERR_BAD_SINCE);
}

#[test]
fn misconfigured_period_since_timestamp_metric_collect_and_close() {
    let bad = REL_TIME | 10;
    assert_lock_error_code(run_misconfigured_period_collect(bad), ERR_BAD_SINCE);
    assert_lock_error_code(run_misconfigured_period_close(bad), ERR_BAD_SINCE);
}

// --- Misconfigured `amount == 0` ---

#[test]
fn misconfigured_zero_amount_collect_rejected_zero_amount() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, 0, PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(300 * CKB, &vault_lock, None), Bytes::new()),
            (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_ZERO_AMOUNT);
}

#[test]
fn misconfigured_zero_amount_close_rejected_zero_amount() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, 0, PERIOD_100);
    let vault_in = e.add_cell(150 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(150 * CKB, &e.owner, None), Bytes::new()),
            (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_ZERO_AMOUNT);
}

#[test]
fn misconfigured_zero_amount_owner_cancel_passes() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, 0, PERIOD_100);
    let owner_in = e.add_cell(100 * CKB, &e.owner, None, Bytes::new());
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());

    let tx = e.build_tx(
        vec![(owner_in, 0), (vault_in, 0)],
        vec![(cell_out(399 * CKB, &e.owner, None), Bytes::new())],
    );
    e.verify_ok(&tx);
}

// --- Misconfigured `amount > u64::MAX` in CKB mode ---

#[test]
fn misconfigured_ckb_amount_above_u64_max_collect_rejected_bad_successor() {
    let e = Env::new();
    // 20 * 10^18 > u64::MAX in a CKB-mode vault (no type script).
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(500 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(300 * CKB, &vault_lock, None), Bytes::new()),
            (cell_out(200 * CKB, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_SUCCESSOR);
}

#[test]
fn misconfigured_ckb_amount_above_u64_max_close_passes() {
    let e = Env::new();
    let vault_cap = 500 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(vault_cap, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(vault_cap, &e.owner, None), Bytes::new()),
            (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    e.verify_ok(&tx);
}

// --- Non-empty data in CKB vault input (depleted vs sufficient) ---

#[test]
fn misconfigured_ckb_non_empty_data_depleted_collect_bad_input_data_and_close_passes() {
    let amount = 61 * CKB;
    let junk = Bytes::from_static(&[0xAB; 10]); // occupied = 129 + 10 = 139 CKB
    let vault_cap = 189 * CKB; // available = 50 CKB < 61 CKB (depleted)

    // Collect -> BadInputData (16)
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
        let vault_in = e.add_cell(vault_cap, &vault_lock, None, junk.clone());
        let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

        let tx = e.build_tx(
            vec![(vault_in, PERIOD_100), (fee_in, 0)],
            vec![
                (
                    cell_out(vault_cap - amount, &vault_lock, None),
                    Bytes::new(),
                ),
                (cell_out(amount, &e.provider, None), Bytes::new()),
                (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
            ],
        );
        assert_lock_error_code(e.verify_res(&tx), ERR_BAD_INPUT_DATA);
    }

    // Close -> PASS (depleted, full CKB refunded to owner in clean plain CKB)
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
        let vault_in = e.add_cell(vault_cap, &vault_lock, None, junk);
        let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

        let tx = e.build_tx(
            vec![(vault_in, PERIOD_100), (fee_in, 0)],
            vec![
                (cell_out(vault_cap, &e.owner, None), Bytes::new()),
                (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
            ],
        );
        e.verify_ok(&tx);
    }
}

#[test]
fn misconfigured_ckb_non_empty_data_sufficient_collect_close_and_owner_cancel() {
    let amount = 61 * CKB;
    let junk = Bytes::from_static(&[0xAB; 10]); // occupied = 139 CKB
    let vault_cap = 300 * CKB; // available = 161 CKB >= 61 CKB (sufficient)

    // Collect -> BadInputData (16)
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
        let vault_in = e.add_cell(vault_cap, &vault_lock, None, junk.clone());
        let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

        let tx = e.build_tx(
            vec![(vault_in, PERIOD_100), (fee_in, 0)],
            vec![
                (
                    cell_out(vault_cap - amount, &vault_lock, None),
                    Bytes::new(),
                ),
                (cell_out(amount, &e.provider, None), Bytes::new()),
                (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
            ],
        );
        assert_lock_error_code(e.verify_res(&tx), ERR_BAD_INPUT_DATA);
    }

    // Close -> BalanceSufficient (14)
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
        let vault_in = e.add_cell(vault_cap, &vault_lock, None, junk.clone());
        let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

        let tx = e.build_tx(
            vec![(vault_in, PERIOD_100), (fee_in, 0)],
            vec![
                (cell_out(vault_cap, &e.owner, None), Bytes::new()),
                (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
            ],
        );
        assert_lock_error_code(e.verify_res(&tx), ERR_BALANCE_SUFFICIENT);
    }

    // Owner cancel -> PASS
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
        let owner_in = e.add_cell(100 * CKB, &e.owner, None, Bytes::new());
        let vault_in = e.add_cell(vault_cap, &vault_lock, None, junk);

        let tx = e.build_tx(
            vec![(owner_in, 0), (vault_in, 0)],
            vec![(cell_out(399 * CKB, &e.owner, None), Bytes::new())],
        );
        e.verify_ok(&tx);
    }
}

// --- >16B data in xUDT vault input (depleted vs sufficient) ---

#[test]
fn misconfigured_udt_over_16b_data_depleted_collect_bad_input_data_and_close_passes() {
    let vault_cap = 220 * CKB;
    let leftover = 5_000_000_000_000_000_000u128; // 5e18 < 20e18 (depleted)
    let data_17b = udt_bytes_with_tail(leftover, &[0x99]);

    // Collect -> BadInputData (16)
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
        let vault_in = e.add_cell(vault_cap, &vault_lock, Some(&e.token_t), data_17b.clone());
        let fee_in = e.add_cell(500 * CKB, &e.keeper, None, Bytes::new());

        let tx = e.build_tx(
            vec![(vault_in, PERIOD_100), (fee_in, 0)],
            vec![
                (
                    cell_out(vault_cap, &vault_lock, Some(&e.token_t)),
                    udt_bytes(0),
                ),
                (
                    cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                    udt_bytes(leftover),
                ),
                (cell_out(349 * CKB, &e.keeper, None), Bytes::new()),
            ],
        );
        assert_lock_error_code(e.verify_res(&tx), ERR_BAD_INPUT_DATA);
    }

    // Close -> PASS (Position 4 reads 16B prefix; owner receives clean 16B T refund)
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
        let vault_in = e.add_cell(vault_cap, &vault_lock, Some(&e.token_t), data_17b);
        let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

        let tx = e.build_tx(
            vec![(vault_in, PERIOD_100), (fee_in, 0)],
            vec![
                (
                    cell_out(vault_cap, &e.owner, Some(&e.token_t)),
                    udt_bytes(leftover),
                ),
                (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
            ],
        );
        e.verify_ok(&tx);
    }
}

#[test]
fn misconfigured_udt_over_16b_data_sufficient_collect_close_and_owner_cancel() {
    let vault_cap = 220 * CKB;
    let tokens = 10 * TWENTY_TOKENS_18D; // >= 20e18 (sufficient)
    let data_17b = udt_bytes_with_tail(tokens, &[0x99]);

    // Collect -> BadInputData (16)
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
        let vault_in = e.add_cell(vault_cap, &vault_lock, Some(&e.token_t), data_17b.clone());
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

    // Close -> BalanceSufficient (14)
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
        let vault_in = e.add_cell(vault_cap, &vault_lock, Some(&e.token_t), data_17b.clone());
        let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

        let tx = e.build_tx(
            vec![(vault_in, PERIOD_100), (fee_in, 0)],
            vec![
                (
                    cell_out(vault_cap, &e.owner, Some(&e.token_t)),
                    udt_bytes(tokens),
                ),
                (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
            ],
        );
        assert_lock_error_code(e.verify_res(&tx), ERR_BALANCE_SUFFICIENT);
    }

    // Owner cancel -> PASS
    {
        let e = Env::new();
        let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
        let owner_in = e.add_cell(100 * CKB, &e.owner, None, Bytes::new());
        let vault_in = e.add_cell(vault_cap, &vault_lock, Some(&e.token_t), data_17b);

        let tx = e.build_tx(
            vec![(owner_in, 0), (vault_in, 0)],
            vec![
                (
                    cell_out(150 * CKB, &e.owner, Some(&e.token_t)),
                    udt_bytes(tokens),
                ),
                (cell_out(169 * CKB, &e.owner, None), Bytes::new()),
            ],
        );
        e.verify_ok(&tx);
    }
}
