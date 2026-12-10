use crate::harness::{
    CKB, ERR_BAD_ARGS, ERR_OUTPUT_ONLY_SPEND, Env, PERIOD_100, TWENTY_TOKENS_18D,
    assert_lock_error_code, assert_type_error_code, cell_out, encode_vault_args, load_fixture,
    udt_bytes,
};
use ckb_testtool::ckb_types::bytes::Bytes;

// =============================================================================
// 1. Fixtures verification (`xudt` and hostile `output-only`)
// =============================================================================

#[test]
fn fixture_xudt_binary_is_exact_33696_bytes() {
    let xudt = load_fixture("xudt");
    assert_eq!(xudt.len(), 33_696, "tests/fixtures/xudt must be 33,696B");
}

#[test]
fn fixture_output_only_accepts_output_creation_and_rejects_input_spend_with_66() {
    let e = Env::new();

    // Creating an output carrying `output-only` type script must succeed.
    let funding = e.add_cell(200 * CKB, &e.keeper, None, Bytes::new());
    let create_tx = e.build_tx(
        vec![(funding, 0)],
        vec![(
            cell_out(199 * CKB, &e.provider, Some(&e.output_only)),
            Bytes::new(),
        )],
    );
    let create_cycles = e.verify_ok(&create_tx);
    assert!(create_cycles > 0);

    // Spending an input carrying `output-only` type script must fail with Type error code 66.
    let trapped = e.add_cell(199 * CKB, &e.provider, Some(&e.output_only), Bytes::new());
    let spend_tx = e.build_tx(
        vec![(trapped, 0)],
        vec![(cell_out(198 * CKB, &e.provider, None), Bytes::new())],
    );
    assert_type_error_code(e.verify_res(&spend_tx), ERR_OUTPUT_ONLY_SPEND);
}

// =============================================================================
// 2. Lock args validation (0B / 87B / 89B / 500KB garbage -> BadArgs = 1)
// =============================================================================

fn run_raw_args_tx(args: Bytes) -> Result<u64, String> {
    let e = Env::new();
    let bad_lock = e.vault_lock_raw_args(args);
    let vault = e.add_cell(200 * CKB, &bad_lock, None, Bytes::new());
    let tx = e.build_tx(
        vec![(vault, PERIOD_100)],
        vec![(cell_out(199 * CKB, &bad_lock, None), Bytes::new())],
    );
    e.verify_res(&tx)
}

#[test]
fn args_0_bytes_rejected_bad_args() {
    assert_lock_error_code(run_raw_args_tx(Bytes::new()), ERR_BAD_ARGS);
}

#[test]
fn args_87_bytes_rejected_bad_args() {
    let e = Env::new();
    let valid = encode_vault_args(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    assert_lock_error_code(run_raw_args_tx(valid.slice(..87)), ERR_BAD_ARGS);
}

#[test]
fn args_89_bytes_rejected_bad_args() {
    let e = Env::new();
    let mut long = encode_vault_args(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100).to_vec();
    long.push(0x00);
    assert_eq!(long.len(), 89);
    assert_lock_error_code(run_raw_args_tx(Bytes::from(long)), ERR_BAD_ARGS);
}

#[test]
fn args_500kb_garbage_rejected_bad_args_without_oom() {
    let garbage = Bytes::from(vec![0xABu8; 500 * 1024]);
    assert_lock_error_code(run_raw_args_tx(garbage), ERR_BAD_ARGS);
}

// =============================================================================
// 3. Happy Paths (with cycle logging)
// =============================================================================

#[test]
fn happy_owner_cancel_single_ckb_vault() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(61 * CKB), PERIOD_100);
    let owner_in = e.add_cell(100 * CKB, &e.owner, None, Bytes::new());
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());

    let tx = e.build_tx(
        vec![(owner_in, 0), (vault_in, 0)],
        vec![(cell_out(399 * CKB, &e.owner, None), Bytes::new())],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] owner_cancel_single_ckb: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_owner_cancel_two_ckb_vaults_in_one_tx() {
    let e = Env::new();
    let vault_lock_a = e.vault_lock(&e.provider, &e.owner, u128::from(61 * CKB), PERIOD_100);
    let vault_lock_b = e.vault_lock(&e.other, &e.owner, u128::from(80 * CKB), PERIOD_100 + 50);
    let owner_in = e.add_cell(100 * CKB, &e.owner, None, Bytes::new());
    let vault_a = e.add_cell(300 * CKB, &vault_lock_a, None, Bytes::new());
    let vault_b = e.add_cell(250 * CKB, &vault_lock_b, None, Bytes::new());

    let tx = e.build_tx(
        vec![(owner_in, 0), (vault_a, 0), (vault_b, 0)],
        vec![(cell_out(649 * CKB, &e.owner, None), Bytes::new())],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] owner_cancel_two_ckb_vaults: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_owner_cancel_xudt_vault() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let owner_in = e.add_cell(100 * CKB, &e.owner, None, Bytes::new());
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );

    let tx = e.build_tx(
        vec![(owner_in, 0), (vault_in, 0)],
        vec![
            (
                cell_out(150 * CKB, &e.owner, Some(&e.token_t)),
                udt_bytes(10 * TWENTY_TOKENS_18D),
            ),
            (cell_out(159 * CKB, &e.owner, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] owner_cancel_xudt: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_owner_batch_cancel_ckb_and_xudt_in_one_tx() {
    let e = Env::new();
    let ckb_lock = e.vault_lock(&e.provider, &e.owner, u128::from(61 * CKB), PERIOD_100);
    let udt_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let owner_in = e.add_cell(100 * CKB, &e.owner, None, Bytes::new());
    let ckb_vault = e.add_cell(300 * CKB, &ckb_lock, None, Bytes::new());
    let udt_vault = e.add_cell(
        210 * CKB,
        &udt_lock,
        Some(&e.token_t),
        udt_bytes(5 * TWENTY_TOKENS_18D),
    );

    let tx = e.build_tx(
        vec![(owner_in, 0), (ckb_vault, 0), (udt_vault, 0)],
        vec![
            (
                cell_out(150 * CKB, &e.owner, Some(&e.token_t)),
                udt_bytes(5 * TWENTY_TOKENS_18D),
            ),
            (cell_out(459 * CKB, &e.owner, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] owner_batch_cancel_ckb_and_xudt: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_owner_partial_withdraw_ckb() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(61 * CKB), PERIOD_100);
    let owner_in = e.add_cell(100 * CKB, &e.owner, None, Bytes::new());
    let vault_in = e.add_cell(500 * CKB, &vault_lock, None, Bytes::new());

    let tx = e.build_tx(
        vec![(owner_in, 0), (vault_in, 0)],
        vec![
            (cell_out(300 * CKB, &vault_lock, None), Bytes::new()),
            (cell_out(299 * CKB, &e.owner, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] owner_partial_withdraw_ckb: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_owner_partial_withdraw_xudt() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let owner_in = e.add_cell(200 * CKB, &e.owner, None, Bytes::new());
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );

    let tx = e.build_tx(
        vec![(owner_in, 0), (vault_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(6 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.owner, Some(&e.token_t)),
                udt_bytes(4 * TWENTY_TOKENS_18D),
            ),
            (cell_out(49 * CKB, &e.owner, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] owner_partial_withdraw_xudt: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_ckb_collect_on_time() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] ckb_collect_on_time: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_ckb_collect_late() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100 + 250), (fee_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] ckb_collect_late: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_ckb_collect_vault_at_inputs_1() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());

    let tx = e.build_tx(
        vec![(fee_in, 0), (vault_in, PERIOD_100)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] ckb_collect_vault_at_inputs_1: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_ckb_collect_self_paying_vault() {
    let e = Env::new();
    let amount = 61 * CKB;
    // Self-paying: owner_lock_hash == provider_lock_hash (no owner input in tx -> Collect mode).
    let vault_lock = e.vault_lock(&e.owner, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.owner, None), Bytes::new()),
            (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] ckb_collect_self_paying: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_xudt_collect_new_payout_cell_32b_args() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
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
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(349 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] xudt_collect_32b_new_payout: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_xudt_collect_36b_args_with_flags() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        214 * CKB,
        &vault_lock,
        Some(&e.token_t_flags),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(500 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(214 * CKB, &vault_lock, Some(&e.token_t_flags)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t_flags)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(349 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] xudt_collect_36b_flags: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_xudt_collect_vault_at_inputs_1() {
    let e = Env::new();
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let fee_in = e.add_cell(500 * CKB, &e.keeper, None, Bytes::new());
    let vault_in = e.add_cell(
        210 * CKB,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(10 * TWENTY_TOKENS_18D),
    );

    let tx = e.build_tx(
        vec![(fee_in, 0), (vault_in, PERIOD_100)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(TWENTY_TOKENS_18D),
            ),
            (cell_out(349 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] xudt_collect_vault_at_inputs_1: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_xudt_collect_merge_into_existing_provider_t_cell() {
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
        udt_bytes(5 * TWENTY_TOKENS_18D),
    );
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (provider_t_in, 0), (fee_in, 0)],
        vec![
            (
                cell_out(210 * CKB, &vault_lock, Some(&e.token_t)),
                udt_bytes(9 * TWENTY_TOKENS_18D),
            ),
            (
                cell_out(150 * CKB, &e.provider, Some(&e.token_t)),
                udt_bytes(6 * TWENTY_TOKENS_18D),
            ),
            (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] xudt_collect_merge_provider_cell: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_ckb_close_depleted_vault_refunds_full_to_owner() {
    let e = Env::new();
    let amount = 61 * CKB;
    // Occupied = 129 CKB; 189 CKB has 60 CKB available < 61 CKB -> depleted.
    let vault_cap = 189 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(vault_cap, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(vault_cap, &e.owner, None), Bytes::new()),
            (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] ckb_close_depleted: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_xudt_close_zero_tokens_refund_plain_ckb() {
    let e = Env::new();
    let vault_cap = 210 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(vault_cap, &vault_lock, Some(&e.token_t), udt_bytes(0));
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(vault_cap, &e.owner, None), Bytes::new()),
            (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] xudt_close_zero_tokens_plain_ckb: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_xudt_close_zero_tokens_refund_16b_t_cell() {
    let e = Env::new();
    let vault_cap = 210 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(vault_cap, &vault_lock, Some(&e.token_t), udt_bytes(0));
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(vault_cap, &e.owner, Some(&e.token_t)),
                udt_bytes(0),
            ),
            (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] xudt_close_zero_tokens_16b_t: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_xudt_close_leftover_tokens_refund_16b_t_cell() {
    let e = Env::new();
    let vault_cap = 210 * CKB;
    let leftover = TWENTY_TOKENS_18D - 1;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        vault_cap,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(leftover),
    );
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
    let cycles = e.verify_ok(&tx);
    println!("[cycles] xudt_close_leftover_16b_t: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_xudt_close_leftover_tokens_split_16b_t_and_plain_ckb() {
    let e = Env::new();
    let vault_cap = 210 * CKB;
    let leftover = 5_000_000_000_000_000_000u128; // 5 * 10^18 < 20 * 10^18
    let vault_lock = e.vault_lock(&e.provider, &e.owner, TWENTY_TOKENS_18D, PERIOD_100);
    let vault_in = e.add_cell(
        vault_cap,
        &vault_lock,
        Some(&e.token_t),
        udt_bytes(leftover),
    );
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(150 * CKB, &e.owner, Some(&e.token_t)),
                udt_bytes(leftover),
            ),
            (cell_out(60 * CKB, &e.owner, None), Bytes::new()),
            (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] xudt_close_leftover_split: {cycles}");
    assert!(cycles > 0);
}

#[test]
fn happy_foreign_cell_with_64kb_lock_args_passes() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let huge_lock = e.tag_lock(&vec![0x55u8; 64 * 1024]);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let foreign_in = e.add_cell(70_000 * CKB, &huge_lock, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (foreign_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(69_999 * CKB, &huge_lock, None), Bytes::new()),
        ],
    );
    let cycles = e.verify_ok(&tx);
    println!("[cycles] ckb_collect_with_64kb_foreign_lock_args: {cycles}");
    assert!(cycles > 0);
}
