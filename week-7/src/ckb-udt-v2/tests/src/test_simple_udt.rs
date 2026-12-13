//! Tests for the `simple-udt` Type Script (sUDT-like, RFC 0025 rules).
//!
//! Each test builds a whole transaction in memory (`ckb-testtool`) and runs the
//! real RISC-V binary from `build/release/simple-udt` in CKB-VM.
//!
//! Cell layout under test:
//!   * Type `args`  = owner lock hash (32 bytes)
//!   * Cell data    = amount as `uint128` little-endian (16 bytes)
//!
//! Owner and holder Locks are `always_success` with different `args`, so the
//! tests isolate the Type Script: the Lock only decides *who* owns a cell, and
//! the owner lock hash is what puts a transaction in owner mode.

use super::*;
use ckb_testtool::{
    builtin::ALWAYS_SUCCESS,
    ckb_types::{
        bytes::Bytes,
        core::{ScriptHashType, TransactionBuilder, TransactionView},
        packed::*,
        prelude::*,
    },
    context::Context,
};

const MAX_CYCLES: u64 = 10_000_000;

// Exit codes of contracts/simple-udt (enum `Error`).
const ERR_INVALID_ARGS_LENGTH: i8 = 10;
const ERR_INVALID_CELL_DATA: i8 = 11;
const ERR_AMOUNT_OVERFLOW: i8 = 12;
const ERR_INSUFFICIENT_INPUT_AMOUNT: i8 = 13;

struct Env {
    context: Context,
    udt_out_point: OutPoint,
    always_success_out_point: OutPoint,
}

impl Env {
    fn new() -> Self {
        let mut context = Context::default();
        let udt_out_point = context.deploy_cell(Loader::default().load_binary("simple-udt"));
        let always_success_out_point = context.deploy_cell(ALWAYS_SUCCESS.clone());
        Env {
            context,
            udt_out_point,
            always_success_out_point,
        }
    }

    /// A Lock Script that always passes; `tag` makes each owner/holder unique.
    fn lock(&mut self, tag: u8) -> Script {
        self.context
            .build_script(&self.always_success_out_point, Bytes::from(vec![tag]))
            .expect("lock script")
    }

    /// The token type Script for the given owner lock.
    fn udt_type(&mut self, owner_lock: &Script) -> Script {
        let args = Bytes::copy_from_slice(owner_lock.calc_script_hash().as_slice());
        self.udt_type_with_args(args)
    }

    fn udt_type_with_args(&mut self, args: Bytes) -> Script {
        self.context
            .build_script_with_hash_type(&self.udt_out_point, ScriptHashType::Data2, args)
            .expect("udt script")
    }

    /// A live cell as a transaction input.
    fn input(&mut self, lock: &Script, udt: Option<&Script>, data: Bytes) -> CellInput {
        let output = CellOutput::new_builder()
            .capacity(1000)
            .lock(lock.clone())
            .type_(udt.cloned().pack())
            .build();
        let out_point = self.context.create_cell(output, data);
        CellInput::new_builder().previous_output(out_point).build()
    }

    fn verify(&self, tx: &TransactionView) -> Result<u64, ckb_testtool::ckb_error::Error> {
        // Dumps the failing tx to tests/failed_txs/*.json so it can be replayed
        // with `ckb-debugger -f <file>`.
        verify_and_dump_failed_tx(&self.context, tx, MAX_CYCLES)
    }
}

fn amount(value: u128) -> Bytes {
    Bytes::copy_from_slice(&value.to_le_bytes())
}

fn cell(lock: &Script, udt: Option<&Script>) -> CellOutput {
    CellOutput::new_builder()
        .capacity(900)
        .lock(lock.clone())
        .type_(udt.cloned().pack())
        .build()
}

fn assert_script_error(err: ckb_testtool::ckb_error::Error, code: i8) {
    let message = err.to_string();
    assert!(
        message.contains(&format!("error code {code} ")),
        "expected exit code {code}, got: {message}"
    );
}

/// Inputs `(lock, udt, data)` -> outputs `(lock, udt, data)`, no witnesses needed
/// (the Locks are always_success and the Type Script reads no witness).
fn build_tx(
    env: &mut Env,
    inputs: Vec<(&Script, Option<&Script>, Bytes)>,
    outputs: Vec<(&Script, Option<&Script>, Bytes)>,
) -> TransactionView {
    let mut builder = TransactionBuilder::default();
    for (lock, udt, data) in inputs {
        builder = builder.input(env.input(lock, udt, data));
    }
    for (lock, udt, data) in outputs {
        builder = builder.output(cell(lock, udt)).output_data(data.pack());
    }
    env.context.complete_tx(builder.build())
}

// ---------------------------------------------------------------------------
// Valid cases
// ---------------------------------------------------------------------------

/// Owner mode: the owner spends a plain CKB cell (no tokens) and creates 1000
/// tokens for Alice.
#[test]
fn test_owner_can_mint() {
    let mut env = Env::new();
    let owner = env.lock(0);
    let alice = env.lock(1);
    let udt = env.udt_type(&owner);

    let tx = build_tx(
        &mut env,
        vec![(&owner, None, Bytes::new())],
        vec![(&alice, Some(&udt), amount(1000))],
    );
    let cycles = env.verify(&tx).expect("owner mint passes");
    println!("mint cycles: {cycles}");
}

/// Owner mode also lets the owner mint on top of tokens already in the inputs.
#[test]
fn test_owner_can_mint_more_supply() {
    let mut env = Env::new();
    let owner = env.lock(0);
    let alice = env.lock(1);
    let udt = env.udt_type(&owner);

    let tx = build_tx(
        &mut env,
        vec![
            (&alice, Some(&udt), amount(1000)),
            (&owner, None, Bytes::new()),
        ],
        vec![(&alice, Some(&udt), amount(5000))],
    );
    env.verify(&tx).expect("owner may mint extra supply");
}

/// Normal mode: split 1000 into 300 (Bob) + 700 (change to Alice).
#[test]
fn test_transfer_with_change() {
    let mut env = Env::new();
    let owner = env.lock(0);
    let alice = env.lock(1);
    let bob = env.lock(2);
    let udt = env.udt_type(&owner);

    let tx = build_tx(
        &mut env,
        vec![(&alice, Some(&udt), amount(1000))],
        vec![
            (&bob, Some(&udt), amount(300)),
            (&alice, Some(&udt), amount(700)),
        ],
    );
    let cycles = env.verify(&tx).expect("balanced transfer passes");
    println!("transfer cycles: {cycles}");
}

/// Normal mode: merging two cells keeps `sum(in) == sum(out)`.
#[test]
fn test_merge_cells() {
    let mut env = Env::new();
    let owner = env.lock(0);
    let alice = env.lock(1);
    let udt = env.udt_type(&owner);

    let tx = build_tx(
        &mut env,
        vec![
            (&alice, Some(&udt), amount(400)),
            (&alice, Some(&udt), amount(600)),
        ],
        vec![(&alice, Some(&udt), amount(1000))],
    );
    env.verify(&tx).expect("merge passes");
}

/// `sum(inputs) >= sum(outputs)`: the difference (400) is burned by a holder.
#[test]
fn test_holder_can_burn() {
    let mut env = Env::new();
    let owner = env.lock(0);
    let alice = env.lock(1);
    let udt = env.udt_type(&owner);

    let tx = build_tx(
        &mut env,
        vec![(&alice, Some(&udt), amount(1000))],
        vec![(&alice, Some(&udt), amount(600))],
    );
    env.verify(&tx).expect("burn passes");
}

/// Spending a token cell into a cell with no Type Script destroys all of it.
#[test]
fn test_holder_can_burn_everything() {
    let mut env = Env::new();
    let owner = env.lock(0);
    let alice = env.lock(1);
    let udt = env.udt_type(&owner);

    let tx = build_tx(
        &mut env,
        vec![(&alice, Some(&udt), amount(1000))],
        vec![(&alice, None, Bytes::new())],
    );
    env.verify(&tx).expect("burning everything passes");
}

/// RFC 0025: only the first 16 bytes are the amount; extra data is ignored.
#[test]
fn test_extra_data_after_amount_is_ignored() {
    let mut env = Env::new();
    let owner = env.lock(0);
    let alice = env.lock(1);
    let udt = env.udt_type(&owner);

    let mut with_extra = amount(1000).to_vec();
    with_extra.extend_from_slice(b"metadata");
    let tx = build_tx(
        &mut env,
        vec![(&alice, Some(&udt), Bytes::from(with_extra))],
        vec![(&alice, Some(&udt), amount(1000))],
    );
    env.verify(&tx).expect("extra data is ignored");
}

/// RFC 0025 / xUDT compatibility: bytes after the 32-byte owner hash (for
/// example xUDT flags) do not change the owner.
#[test]
fn test_extra_args_after_owner_hash_are_ignored() {
    let mut env = Env::new();
    let owner = env.lock(0);
    let alice = env.lock(1);
    let mut args = owner.calc_script_hash().as_slice().to_vec();
    args.extend_from_slice(&[0, 0, 0, 0]);
    let udt = env.udt_type_with_args(Bytes::from(args));

    let tx = build_tx(
        &mut env,
        vec![(&owner, None, Bytes::new())],
        vec![(&alice, Some(&udt), amount(1000))],
    );
    env.verify(&tx).expect("owner mode with extra args");
}

// ---------------------------------------------------------------------------
// Attacks
// ---------------------------------------------------------------------------

/// Nobody owned the token before and the transaction has no input of the owner:
/// creating tokens out of nothing must fail.
#[test]
fn test_unauthorised_mint_is_rejected() {
    let mut env = Env::new();
    let owner = env.lock(0);
    let mallory = env.lock(66);
    let udt = env.udt_type(&owner);

    // Mallory spends only a plain CKB cell.
    let tx = build_tx(
        &mut env,
        vec![(&mallory, None, Bytes::new())],
        vec![(&mallory, Some(&udt), amount(1_000_000))],
    );
    let err = env.verify(&tx).unwrap_err();
    assert_script_error(err, ERR_INSUFFICIENT_INPUT_AMOUNT);
}

/// A holder tries to turn 1000 tokens into 1001.
#[test]
fn test_inflating_supply_is_rejected() {
    let mut env = Env::new();
    let owner = env.lock(0);
    let alice = env.lock(1);
    let udt = env.udt_type(&owner);

    let tx = build_tx(
        &mut env,
        vec![(&alice, Some(&udt), amount(1000))],
        vec![(&alice, Some(&udt), amount(1001))],
    );
    let err = env.verify(&tx).unwrap_err();
    assert_script_error(err, ERR_INSUFFICIENT_INPUT_AMOUNT);
}

/// Splitting the inflation across outputs does not help: the *sum* is checked.
#[test]
fn test_inflating_supply_across_outputs_is_rejected() {
    let mut env = Env::new();
    let owner = env.lock(0);
    let alice = env.lock(1);
    let udt = env.udt_type(&owner);

    let tx = build_tx(
        &mut env,
        vec![(&alice, Some(&udt), amount(1000))],
        vec![
            (&alice, Some(&udt), amount(600)),
            (&alice, Some(&udt), amount(600)),
        ],
    );
    let err = env.verify(&tx).unwrap_err();
    assert_script_error(err, ERR_INSUFFICIENT_INPUT_AMOUNT);
}

/// `u128` wrap-around: the outputs `u128::MAX + 2` wrap to 1, so an input of 1
/// would pass a naive `>=` check. `checked_add` rejects it.
#[test]
fn test_amount_overflow_is_rejected() {
    let mut env = Env::new();
    let owner = env.lock(0);
    let alice = env.lock(1);
    let udt = env.udt_type(&owner);

    let tx = build_tx(
        &mut env,
        vec![(&alice, Some(&udt), amount(1))],
        vec![
            (&alice, Some(&udt), amount(u128::MAX)),
            (&alice, Some(&udt), amount(2)),
        ],
    );
    let err = env.verify(&tx).unwrap_err();
    assert_script_error(err, ERR_AMOUNT_OVERFLOW);
}

/// The owner lock hash only counts when it is on an *input*. Putting the owner
/// cell in `outputs` does not enter owner mode (an output lock is never run, so
/// it proves nothing).
#[test]
fn test_owner_lock_on_output_is_not_owner_mode() {
    let mut env = Env::new();
    let owner = env.lock(0);
    let mallory = env.lock(66);
    let udt = env.udt_type(&owner);

    let tx = build_tx(
        &mut env,
        vec![(&mallory, None, Bytes::new())],
        vec![
            (&owner, None, Bytes::new()),
            (&mallory, Some(&udt), amount(1000)),
        ],
    );
    let err = env.verify(&tx).unwrap_err();
    assert_script_error(err, ERR_INSUFFICIENT_INPUT_AMOUNT);
}

/// Owner mode belongs to one token. The owner of token A cannot mint token B,
/// because B's `args` name a different owner.
#[test]
fn test_owner_of_one_token_cannot_mint_another() {
    let mut env = Env::new();
    let owner_a = env.lock(0);
    let owner_b = env.lock(10);
    let alice = env.lock(1);
    let udt_b = env.udt_type(&owner_b);

    let tx = build_tx(
        &mut env,
        vec![(&owner_a, None, Bytes::new())],
        vec![(&alice, Some(&udt_b), amount(1000))],
    );
    let err = env.verify(&tx).unwrap_err();
    assert_script_error(err, ERR_INSUFFICIENT_INPUT_AMOUNT);
}

/// Tokens with different `args` are different tokens and different Script
/// groups: 1000 of token A cannot pay for 1000 of token B.
#[test]
fn test_cannot_swap_one_token_into_another() {
    let mut env = Env::new();
    let owner_a = env.lock(0);
    let owner_b = env.lock(10);
    let alice = env.lock(1);
    let udt_a = env.udt_type(&owner_a);
    let udt_b = env.udt_type(&owner_b);

    let tx = build_tx(
        &mut env,
        vec![(&alice, Some(&udt_a), amount(1000))],
        vec![(&alice, Some(&udt_b), amount(1000))],
    );
    let err = env.verify(&tx).unwrap_err();
    assert_script_error(err, ERR_INSUFFICIENT_INPUT_AMOUNT);
}

/// Cell data shorter than 16 bytes has no amount.
#[test]
fn test_cell_data_shorter_than_16_bytes_is_rejected() {
    let mut env = Env::new();
    let owner = env.lock(0);
    let alice = env.lock(1);
    let udt = env.udt_type(&owner);

    let tx = build_tx(
        &mut env,
        vec![(&alice, Some(&udt), amount(1000))],
        vec![(&alice, Some(&udt), Bytes::from(vec![0u8; 15]))],
    );
    let err = env.verify(&tx).unwrap_err();
    assert_script_error(err, ERR_INVALID_CELL_DATA);
}

/// `args` shorter than 32 bytes cannot name an owner.
#[test]
fn test_args_shorter_than_32_bytes_is_rejected() {
    let mut env = Env::new();
    let alice = env.lock(1);
    let udt = env.udt_type_with_args(Bytes::from(vec![0u8; 31]));

    let tx = build_tx(
        &mut env,
        vec![(&alice, Some(&udt), amount(1000))],
        vec![(&alice, Some(&udt), amount(1000))],
    );
    let err = env.verify(&tx).unwrap_err();
    assert_script_error(err, ERR_INVALID_ARGS_LENGTH);
}
