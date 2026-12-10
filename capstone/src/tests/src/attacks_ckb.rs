use crate::harness::{
    CKB, ERR_BAD_INPUT_DATA, ERR_BAD_SINCE, ERR_BAD_SUCCESSOR, ERR_BALANCE_SUFFICIENT,
    ERR_MULTIPLE_VAULT_INPUTS, ERR_MULTIPLE_VAULT_OUTPUTS, ERR_TOO_EARLY, ERR_UNDERPAID, Env,
    PERIOD_100, REL_BAD_METRIC, REL_EPOCH, REL_TIME, RESERVED_BIT_56, assert_lock_error_code,
    cell_out,
};
use ckb_testtool::ckb_types::{bytes::Bytes, core::ScriptHashType, prelude::*};

fn run_ckb_collect_with_since(input_since: u64) -> Result<u64, String> {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, input_since), (fee_in, 0)],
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

// --- Since / Timing attacks (8) ---

#[test]
fn attack_ckb_since_zero() {
    assert_lock_error_code(run_ckb_collect_with_since(0), ERR_BAD_SINCE);
}

#[test]
fn attack_ckb_since_absolute() {
    assert_lock_error_code(run_ckb_collect_with_since(100), ERR_BAD_SINCE);
}

#[test]
fn attack_ckb_since_epoch_metric() {
    assert_lock_error_code(run_ckb_collect_with_since(REL_EPOCH | 100), ERR_BAD_SINCE);
}

#[test]
fn attack_ckb_since_timestamp_metric() {
    assert_lock_error_code(run_ckb_collect_with_since(REL_TIME | 100), ERR_BAD_SINCE);
}

#[test]
fn attack_ckb_since_reserved_bit_56() {
    assert_lock_error_code(
        run_ckb_collect_with_since(PERIOD_100 | RESERVED_BIT_56),
        ERR_BAD_SINCE,
    );
}

#[test]
fn attack_ckb_since_invalid_metric_11() {
    assert_lock_error_code(
        run_ckb_collect_with_since(REL_BAD_METRIC | 100),
        ERR_BAD_SINCE,
    );
}

#[test]
fn attack_ckb_since_below_period() {
    assert_lock_error_code(run_ckb_collect_with_since(PERIOD_100 - 1), ERR_TOO_EARLY);
}

#[test]
fn attack_ckb_mature_attacker_at_inputs_0_fresh_vault_at_inputs_1() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    // Attacker puts a mature cell at Inputs[0] and the fresh vault at Inputs[1].
    // The vault lock MUST read since from Source::GroupInput[0], not Source::Input[0].
    let attacker_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());

    let tx = e.build_tx(
        vec![(attacker_in, PERIOD_100 + 500), (vault_in, PERIOD_100 - 1)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_TOO_EARLY);
}

// --- Multi-vault / Shared-payout attacks (5) ---

#[test]
fn attack_ckb_two_vaults_same_group() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_1 = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let vault_2 = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_1, PERIOD_100), (vault_2, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB + amount, &e.keeper, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_MULTIPLE_VAULT_INPUTS);
}

#[test]
fn attack_ckb_two_vaults_different_groups_sharing_payout() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock_a = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_lock_b = e.vault_lock(&e.provider, &e.other, u128::from(amount), PERIOD_100 + 1);
    let vault_a = e.add_cell(300 * CKB, &vault_lock_a, None, Bytes::new());
    let vault_b = e.add_cell(300 * CKB, &vault_lock_b, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    let tx = e.build_tx(
        vec![
            (vault_a, PERIOD_100),
            (vault_b, PERIOD_100 + 1),
            (fee_in, 0),
        ],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock_a, None),
                Bytes::new(),
            ),
            (
                cell_out(300 * CKB - amount, &vault_lock_b, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB + amount, &e.keeper, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_MULTIPLE_VAULT_INPUTS);
}

#[test]
fn attack_ckb_cross_deployment_v1_and_v2_sharing_payout() {
    let e = Env::new();
    let v2_op = e.deploy_v2();
    let amount = 61 * CKB;

    // v1 has PREVIOUS_DEPLOY_DATA_HASHES = &[], so v1 alone sees only itself + Output[0] and passes.
    // v2 lists data_hash(v1), so v2 detects both vault inputs and rejects with MultipleVaultInputs.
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
        &e.other,
        u128::from(amount),
        PERIOD_100,
    );
    let vault_v1 = e.add_cell(300 * CKB, &v1_lock, None, Bytes::new());
    let vault_v2 = e.add_cell(300 * CKB, &v2_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_v1, PERIOD_100), (vault_v2, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(300 * CKB - amount, &v1_lock, None), Bytes::new()),
            (cell_out(300 * CKB - amount, &v2_lock, None), Bytes::new()),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB + amount, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_MULTIPLE_VAULT_INPUTS);
}

#[test]
fn attack_ckb_cross_hash_type_data1_and_data2_sharing_payout() {
    let e = Env::new();
    let amount = 61 * CKB;
    let lock_data1 = e.vault_lock_with(
        &e.vault_op,
        ScriptHashType::Data1,
        &e.provider,
        &e.owner,
        u128::from(amount),
        PERIOD_100,
    );
    let lock_data2 = e.vault_lock_with(
        &e.vault_op,
        ScriptHashType::Data2,
        &e.provider,
        &e.owner,
        u128::from(amount),
        PERIOD_100,
    );
    let vault_1 = e.add_cell(300 * CKB, &lock_data1, None, Bytes::new());
    let vault_2 = e.add_cell(300 * CKB, &lock_data2, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_1, PERIOD_100), (vault_2, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &lock_data1, None),
                Bytes::new(),
            ),
            (
                cell_out(300 * CKB - amount, &lock_data2, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB + amount, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_MULTIPLE_VAULT_INPUTS);
}

#[test]
fn attack_ckb_owner_mode_vault_a_and_collected_vault_b_in_one_tx() {
    let e = Env::new();
    let amount = 61 * CKB;
    // Vault A belongs to `e.owner` (present in inputs -> Owner mode passes for A).
    // Vault B belongs to `e.other` (NOT in inputs -> Collect mode sees 2 vault inputs -> fails).
    let vault_lock_a = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_lock_b = e.vault_lock(&e.provider, &e.other, u128::from(amount), PERIOD_100);
    let owner_a_in = e.add_cell(100 * CKB, &e.owner, None, Bytes::new());
    let vault_a = e.add_cell(300 * CKB, &vault_lock_a, None, Bytes::new());
    let vault_b = e.add_cell(300 * CKB, &vault_lock_b, None, Bytes::new());

    let tx = e.build_tx(
        vec![(owner_a_in, 0), (vault_a, 0), (vault_b, PERIOD_100)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock_b, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(399 * CKB, &e.owner, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_MULTIPLE_VAULT_INPUTS);
}

// --- Payout / Underpayment attacks (6) ---

#[test]
fn attack_ckb_wrong_provider_lock() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.attacker, None), Bytes::new()),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_UNDERPAID);
}

#[test]
fn attack_ckb_payout_with_hostile_output_only_type_script() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(200 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (
                cell_out(100 * CKB, &e.provider, Some(&e.output_only)),
                Bytes::new(),
            ),
            (cell_out(160 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_UNDERPAID);
}

#[test]
fn attack_ckb_payout_with_1b_junk_data() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (
                cell_out(amount, &e.provider, None),
                Bytes::from_static(&[0xFF]),
            ),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_UNDERPAID);
}

#[test]
fn attack_ckb_payout_below_amount() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount - 1, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB + 1, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_UNDERPAID);
}

#[test]
fn attack_ckb_provider_cell_recycled_from_inputs() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let provider_in = e.add_cell(100 * CKB, &e.provider, None, Bytes::new());

    // Provider input 100 CKB -> Provider output 100 CKB (net = 0 < 61 CKB); attacker steals 60 CKB.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (provider_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(100 * CKB, &e.provider, None), Bytes::new()),
            (cell_out(amount - CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_UNDERPAID);
}

#[test]
fn attack_ckb_fee_paid_from_provider_cell() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let provider_in = e.add_cell(100 * CKB, &e.provider, None, Bytes::new());

    // Provider input 100 CKB + vault pays 61 CKB, but 1 CKB tx fee is deducted from provider
    // -> provider output 160 CKB -> net 60 CKB < 61 CKB.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (provider_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (
                cell_out(100 * CKB + amount - CKB, &e.provider, None),
                Bytes::new(),
            ),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_UNDERPAID);
}

// --- Vault Input Data attack (1) ---

#[test]
fn attack_ckb_vault_input_with_non_empty_data() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::from_static(&[0x42]));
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
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_INPUT_DATA);
}

// --- Successor attacks (7) ---

#[test]
fn attack_ckb_successor_different_lock_args() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let tampered_lock = e.vault_lock(&e.attacker, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &tampered_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_SUCCESSOR);
}

#[test]
fn attack_ckb_successor_not_at_output_0() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.keeper, None, Bytes::new());

    // Payout placed at Output[0], successor shifted to Output[1].
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(99 * CKB, &e.keeper, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_SUCCESSOR);
}

#[test]
fn attack_ckb_successor_with_type_script() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, Some(&e.output_only)),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_SUCCESSOR);
}

#[test]
fn attack_ckb_successor_with_non_empty_data() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &vault_lock, None),
                Bytes::from_static(&[0x01]),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_SUCCESSOR);
}

#[test]
fn attack_ckb_successor_capacity_fee_taken_from_vault() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());

    // Keeper tries to pay 1 CKB fee out of vault successor capacity.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100)],
        vec![
            (
                cell_out(300 * CKB - amount - CKB, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_SUCCESSOR);
}

#[test]
fn attack_ckb_input_less_than_amount() {
    let e = Env::new();
    let amount = 200 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(150 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(300 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(129 * CKB, &vault_lock, None), Bytes::new()),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(120 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_SUCCESSOR);
}

#[test]
fn attack_ckb_input_minus_occupied_less_than_amount() {
    let e = Env::new();
    let amount = 61 * CKB;
    // Occupied = 129 CKB; vault has 189 CKB -> available = 60 CKB < 61 CKB.
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(189 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(189 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_SUCCESSOR);
}

// --- Output-count & Mode-confusion attacks (3) ---

#[test]
fn attack_ckb_second_vault_output() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(400 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(200 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(400 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(130 * CKB, &vault_lock, None), Bytes::new()),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(69 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_MULTIPLE_VAULT_OUTPUTS);
}

#[test]
fn attack_ckb_no_vault_output_when_balance_sufficient() {
    let e = Env::new();
    let amount = 61 * CKB;
    // 190 CKB - 129 CKB occupied = 61 CKB == amount -> sufficient, cannot close.
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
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

#[test]
fn attack_ckb_owner_lock_only_on_output_not_input_does_not_enter_owner_mode() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let attacker_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    // Owner lock appears ONLY on an output, never on an input.
    // Must NOT enter Owner mode; falls into Close mode (0 vault outputs) -> BalanceSufficient.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (attacker_in, 0)],
        vec![
            (cell_out(61 * CKB, &e.owner, None), Bytes::new()),
            (cell_out(338 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BALANCE_SUFFICIENT);
}

// --- Cross-hash_type & Cross-deploy Output attacks (4) ---

#[test]
fn attack_ckb_successor_hash_type_changed_data2_to_data1() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let flipped_lock = vault_lock
        .clone()
        .as_builder()
        .hash_type(ScriptHashType::Data1)
        .build();
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &flipped_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_SUCCESSOR);
}

#[test]
fn attack_ckb_successor_hash_type_changed_data2_to_type() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    // Keep exact same code_hash and args, flip only hash_type from Data2 to Type.
    let flipped_lock = vault_lock
        .clone()
        .as_builder()
        .hash_type(ScriptHashType::Type)
        .build();
    let vault_in = e.add_cell(300 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(100 * CKB, &e.attacker, None, Bytes::new());

    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(300 * CKB - amount, &flipped_lock, None),
                Bytes::new(),
            ),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(99 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_BAD_SUCCESSOR);
}

#[test]
fn attack_ckb_second_vault_output_is_v1_on_v2_vault() {
    let e = Env::new();
    let v2_op = e.deploy_v2();
    let amount = 61 * CKB;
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
    let vault_in = e.add_cell(400 * CKB, &v2_lock, None, Bytes::new());
    let fee_in = e.add_cell(200 * CKB, &e.attacker, None, Bytes::new());

    // Output[0] is a valid v2 successor, Output[1] is a v1 vault -> v2 counts 2 vault outputs -> 3.
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (cell_out(400 * CKB - amount, &v2_lock, None), Bytes::new()),
            (cell_out(130 * CKB, &v1_lock, None), Bytes::new()),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(69 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_MULTIPLE_VAULT_OUTPUTS);
}

#[test]
fn attack_ckb_second_vault_output_is_data1() {
    let e = Env::new();
    let amount = 61 * CKB;
    let vault_lock = e.vault_lock(&e.provider, &e.owner, u128::from(amount), PERIOD_100);
    let data1_lock = e.vault_lock_with(
        &e.vault_op,
        ScriptHashType::Data1,
        &e.provider,
        &e.owner,
        u128::from(amount),
        PERIOD_100,
    );
    let vault_in = e.add_cell(400 * CKB, &vault_lock, None, Bytes::new());
    let fee_in = e.add_cell(200 * CKB, &e.attacker, None, Bytes::new());

    // Output[0] is Data2 successor, Output[1] is Data1 vault -> MultipleVaultOutputs (3).
    let tx = e.build_tx(
        vec![(vault_in, PERIOD_100), (fee_in, 0)],
        vec![
            (
                cell_out(400 * CKB - amount, &vault_lock, None),
                Bytes::new(),
            ),
            (cell_out(130 * CKB, &data1_lock, None), Bytes::new()),
            (cell_out(amount, &e.provider, None), Bytes::new()),
            (cell_out(69 * CKB, &e.attacker, None), Bytes::new()),
        ],
    );
    assert_lock_error_code(e.verify_res(&tx), ERR_MULTIPLE_VAULT_OUTPUTS);
}
