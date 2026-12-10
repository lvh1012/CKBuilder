#![cfg_attr(not(any(feature = "library", test)), no_std)]
#![cfg_attr(not(test), no_main)]

#[cfg(any(feature = "library", test))]
extern crate alloc;

#[cfg(not(any(feature = "library", test)))]
ckb_std::entry!(program_entry);
#[cfg(not(any(feature = "library", test)))]
ckb_std::default_alloc!(16384, 1258306, 64);

use ckb_std::ckb_constants::{CellField, Source};
use ckb_std::error::SysError;
use ckb_std::high_level::{
    load_cell_capacity, load_cell_lock_hash, load_cell_occupied_capacity, load_cell_type_hash,
    load_input_since, load_script_hash,
};
use ckb_std::syscalls;
use vault_core::{
    CloseCkbInput, CloseUdtInput, CollectCkbInput, CollectUdtInput, Error, UdtDataRead,
    VaultConfig, VaultMode, check_close_ckb, check_close_udt, check_collect_ckb, check_collect_udt,
    check_since_and_amount, checked_add_u128, counts_for_udt_close_ckb_refund,
    decode_vault_script_141, extract_script_code_hash, is_clean_plain_ckb_cell, is_clean_udt_cell,
    is_vault_code, parse_u128_le, resolve_mode,
};

include!(concat!(env!("OUT_DIR"), "/prev_deploy_hashes.rs"));

/// Entry point for the CKB Autopay Vault Lock Script (System Design §4.5).
///
/// Enforces zero-heap on-chain validation across Owner Mode, CKB/xUDT `collect`,
/// and CKB/xUDT permissionless `close`.
pub fn program_entry() -> i8 {
    match verify() {
        Ok(()) => 0,
        Err(err) => {
            ckb_std::debug!(
                "autopay-vault-lock rejected transaction: {:?} ({})",
                err,
                err as i8
            );
            err as i8
        }
    }
}

/// Step 1: Zero-heap decode of the executing script's `code_hash` and 88-byte `VaultConfig`.
fn load_self_script() -> Result<([u8; 32], VaultConfig), Error> {
    let mut buf = [0u8; 141];
    match syscalls::load_script(&mut buf, 0) {
        Ok(141) => decode_vault_script_141(&buf),
        Ok(n) if n < 53 => Err(Error::BadScriptLayout),
        Ok(_) | Err(SysError::LengthNotEnough(_)) => Err(Error::BadArgs),
        Err(_) => Err(Error::SyscallError),
    }
}

/// Step 2: Check whether any transaction input carries `owner_lock_hash` (Decision 5).
fn has_owner_input(owner_lock_hash: &[u8; 32]) -> Result<bool, Error> {
    for i in 0.. {
        match load_cell_lock_hash(i, Source::Input) {
            Ok(lock_hash) => {
                if &lock_hash == owner_lock_hash {
                    return Ok(true);
                }
            }
            Err(SysError::IndexOutOfBound) => break,
            Err(_) => return Err(Error::SyscallError),
        }
    }
    Ok(false)
}

/// Step 3: Count cells in `source` whose lock `code_hash` is in
/// `{ self_code_hash } ∪ PREVIOUS_DEPLOY_DATA_HASHES` using a 48-byte stack read (Decision 3).
fn count_vault_cells(source: Source, self_code_hash: &[u8; 32]) -> Result<usize, Error> {
    let mut count = 0usize;
    let mut header = [0u8; 48];
    for i in 0.. {
        match syscalls::load_cell_by_field(&mut header, 0, i, source, CellField::Lock) {
            Err(SysError::IndexOutOfBound) => break,
            Err(SysError::LengthNotEnough(total_len)) => {
                let code_hash = extract_script_code_hash(&header, total_len)?;
                if is_vault_code(&code_hash, self_code_hash, PREVIOUS_DEPLOY_DATA_HASHES) {
                    count += 1;
                }
            }
            Ok(_) => return Err(Error::BadScriptLayout),
            Err(_) => return Err(Error::SyscallError),
        }
    }
    Ok(count)
}

/// Zero-heap 1-byte check for empty cell data (§4.5.3).
fn is_data_empty(index: usize, source: Source) -> Result<bool, Error> {
    let mut buf = [0u8; 1];
    match syscalls::load_cell_data(&mut buf, 0, index, source) {
        Ok(0) => Ok(true),
        Ok(_) | Err(SysError::LengthNotEnough(_)) => Ok(false),
        Err(_) => Err(Error::SyscallError),
    }
}

/// Zero-heap 16-byte stack read distinguishing `Exact16`, `Short`, and `TooLong`
/// (Positions 1, 2, 3 of §4.5.3).
fn load_udt_data_exact_16(index: usize, source: Source) -> Result<UdtDataRead, Error> {
    let mut buf = [0u8; 16];
    match syscalls::load_cell_data(&mut buf, 0, index, source) {
        Ok(16) => Ok(UdtDataRead::Exact16(parse_u128_le(&buf))),
        Ok(_) => Ok(UdtDataRead::Short),
        Err(SysError::LengthNotEnough(_)) => Ok(UdtDataRead::TooLong),
        Err(_) => Err(Error::SyscallError),
    }
}

/// Zero-heap 16-byte prefix read accepting `>= 16` bytes and rejecting `< 16` bytes
/// with `Error::DataShort` (Position 4 of §4.5.3: provider input netting & vault close).
fn load_udt_amount_prefix_16(index: usize, source: Source) -> Result<u128, Error> {
    let mut buf = [0u8; 16];
    match syscalls::load_cell_data(&mut buf, 0, index, source) {
        Ok(16) | Err(SysError::LengthNotEnough(_)) => Ok(parse_u128_le(&buf)),
        Ok(_) => Err(Error::DataShort),
        Err(_) => Err(Error::SyscallError),
    }
}

fn verify() -> Result<(), Error> {
    // Step 1: Decode self code_hash and 88-byte VaultConfig without heap allocation.
    let (self_code_hash, config) = load_self_script()?;

    // Step 2: Owner Mode has highest priority (Decision 5).
    if has_owner_input(&config.owner_lock_hash)? {
        return Ok(());
    }

    // Step 3: Guard against multi-vault transactions across groups, hash_types, and deployments.
    let vault_input_count = count_vault_cells(Source::Input, &self_code_hash)?;
    if vault_input_count != 1 {
        return Err(Error::MultipleVaultInputs);
    }
    let vault_output_count = count_vault_cells(Source::Output, &self_code_hash)?;
    let mode = resolve_mode(false, vault_input_count, vault_output_count)?;

    // Step 4: Read vault metadata from Source::GroupInput[0] (never Source::Input)
    // and validate since/amount up front for deterministic error precedence and fast rejection.
    let input_since = load_input_since(0, Source::GroupInput).map_err(|_| Error::SyscallError)?;
    check_since_and_amount(config.period_since, input_since, config.amount)?;

    let vault_type_hash =
        load_cell_type_hash(0, Source::GroupInput).map_err(|_| Error::SyscallError)?;
    let input_cap = load_cell_capacity(0, Source::GroupInput).map_err(|_| Error::SyscallError)?;

    match (mode, vault_type_hash) {
        (VaultMode::Owner, _) => Ok(()),
        (VaultMode::Collect, None) => verify_collect_ckb(&config, input_since, input_cap),
        (VaultMode::Collect, Some(t_hash)) => {
            verify_collect_udt(&config, input_since, input_cap, t_hash)
        }
        (VaultMode::Close, None) => verify_close_ckb(&config, input_since, input_cap),
        (VaultMode::Close, Some(t_hash)) => {
            verify_close_udt(&config, input_since, input_cap, t_hash)
        }
    }
}

/// CKB-mode `collect` verification (Decision 4, §4.5.2 step 2).
fn verify_collect_ckb(config: &VaultConfig, input_since: u64, input_cap: u64) -> Result<(), Error> {
    let occupied =
        load_cell_occupied_capacity(0, Source::GroupInput).map_err(|_| Error::SyscallError)?;
    let input_data_empty = is_data_empty(0, Source::GroupInput)?;

    let self_script_hash = load_script_hash().map_err(|_| Error::SyscallError)?;
    let succ_lock_matches = load_cell_lock_hash(0, Source::Output)
        .map_err(|_| Error::SyscallError)?
        == self_script_hash;
    let succ_type_none = load_cell_type_hash(0, Source::Output)
        .map_err(|_| Error::SyscallError)?
        .is_none();
    let succ_data_empty = is_data_empty(0, Source::Output)?;
    let successor_cap = load_cell_capacity(0, Source::Output).map_err(|_| Error::SyscallError)?;

    // Validate vault input and successor Output[0] before scanning all transaction cells.
    check_collect_ckb(&CollectCkbInput {
        period_since: config.period_since,
        input_since,
        amount: config.amount,
        input_cap,
        occupied,
        input_data_empty,
        succ_lock_matches,
        succ_type_none,
        succ_data_empty,
        successor_cap,
        provider_out_ckb: config.amount,
        provider_in_ckb: 0,
    })?;

    // Sum only clean plain-CKB outputs (no type script, empty data) paid to provider.
    let mut provider_out_ckb = 0u128;
    for i in 0.. {
        let lock_hash = match load_cell_lock_hash(i, Source::Output) {
            Ok(h) => h,
            Err(SysError::IndexOutOfBound) => break,
            Err(_) => return Err(Error::SyscallError),
        };
        if lock_hash != config.provider_lock_hash {
            continue;
        }
        let has_type = load_cell_type_hash(i, Source::Output)
            .map_err(|_| Error::SyscallError)?
            .is_some();
        if has_type {
            continue;
        }
        let data_empty = is_data_empty(i, Source::Output)?;
        if is_clean_plain_ckb_cell(has_type, data_empty) {
            let cap = load_cell_capacity(i, Source::Output).map_err(|_| Error::SyscallError)?;
            provider_out_ckb = checked_add_u128(provider_out_ckb, u128::from(cap))?;
        }
    }

    // Sum every input carrying provider_lock_hash (netting prevents fee theft / self-spend).
    let mut provider_in_ckb = 0u128;
    for i in 0.. {
        let lock_hash = match load_cell_lock_hash(i, Source::Input) {
            Ok(h) => h,
            Err(SysError::IndexOutOfBound) => break,
            Err(_) => return Err(Error::SyscallError),
        };
        if lock_hash == config.provider_lock_hash {
            let cap = load_cell_capacity(i, Source::Input).map_err(|_| Error::SyscallError)?;
            provider_in_ckb = checked_add_u128(provider_in_ckb, u128::from(cap))?;
        }
    }

    check_collect_ckb(&CollectCkbInput {
        period_since: config.period_since,
        input_since,
        amount: config.amount,
        input_cap,
        occupied,
        input_data_empty,
        succ_lock_matches,
        succ_type_none,
        succ_data_empty,
        successor_cap,
        provider_out_ckb,
        provider_in_ckb,
    })
}

/// Plain 16-byte xUDT-mode `collect` verification (Decision 10, §4.5.2 step 3 & §4.5.3).
fn verify_collect_udt(
    config: &VaultConfig,
    input_since: u64,
    input_cap: u64,
    t_hash: [u8; 32],
) -> Result<(), Error> {
    // Position 1: vault input must carry exact 16-byte xUDT amount.
    let input_data = load_udt_data_exact_16(0, Source::GroupInput)?;

    // Position 2: successor Output[0] must preserve lock, type T, CKB capacity, and exact 16B data.
    let self_script_hash = load_script_hash().map_err(|_| Error::SyscallError)?;
    let succ_lock_matches = load_cell_lock_hash(0, Source::Output)
        .map_err(|_| Error::SyscallError)?
        == self_script_hash;
    let succ_type_matches_t =
        load_cell_type_hash(0, Source::Output).map_err(|_| Error::SyscallError)? == Some(t_hash);
    let successor_cap = load_cell_capacity(0, Source::Output).map_err(|_| Error::SyscallError)?;
    let successor_data = load_udt_data_exact_16(0, Source::Output)?;

    // Validate vault input and successor Output[0] before scanning provider inputs/outputs
    // so vault/successor errors (e.g. BadInputData, SuccessorTail) are never masked by a short
    // provider input cell.
    check_collect_udt(&CollectUdtInput {
        period_since: config.period_since,
        input_since,
        amount: config.amount,
        input_cap,
        input_data,
        succ_lock_matches,
        succ_type_matches_t,
        successor_cap,
        successor_data,
        provider_out_tokens: config.amount,
        provider_in_tokens: 0,
    })?;

    // Position 3: provider outputs — count only clean 16-byte T cells; skip Short/TooLong (add 0).
    let mut provider_out_tokens = 0u128;
    for i in 0.. {
        let lock_hash = match load_cell_lock_hash(i, Source::Output) {
            Ok(h) => h,
            Err(SysError::IndexOutOfBound) => break,
            Err(_) => return Err(Error::SyscallError),
        };
        if lock_hash != config.provider_lock_hash {
            continue;
        }
        let type_hash = load_cell_type_hash(i, Source::Output).map_err(|_| Error::SyscallError)?;
        if type_hash != Some(t_hash) {
            continue;
        }
        if let UdtDataRead::Exact16(tokens) = load_udt_data_exact_16(i, Source::Output)?
            && is_clean_udt_cell(type_hash.as_ref(), &t_hash, true)
        {
            provider_out_tokens = checked_add_u128(provider_out_tokens, tokens)?;
        }
    }

    // Position 4: provider input netting — count every T input >= 16B; <16B fails with DataShort.
    let mut provider_in_tokens = 0u128;
    for i in 0.. {
        let lock_hash = match load_cell_lock_hash(i, Source::Input) {
            Ok(h) => h,
            Err(SysError::IndexOutOfBound) => break,
            Err(_) => return Err(Error::SyscallError),
        };
        if lock_hash != config.provider_lock_hash {
            continue;
        }
        let type_hash = load_cell_type_hash(i, Source::Input).map_err(|_| Error::SyscallError)?;
        if type_hash != Some(t_hash) {
            continue;
        }
        let tokens = load_udt_amount_prefix_16(i, Source::Input)?;
        provider_in_tokens = checked_add_u128(provider_in_tokens, tokens)?;
    }

    check_collect_udt(&CollectUdtInput {
        period_since: config.period_since,
        input_since,
        amount: config.amount,
        input_cap,
        input_data,
        succ_lock_matches,
        succ_type_matches_t,
        successor_cap,
        successor_data,
        provider_out_tokens,
        provider_in_tokens,
    })
}

/// CKB-mode permissionless `close` verification (Decision 11, §4.5.2 step 4).
fn verify_close_ckb(config: &VaultConfig, input_since: u64, input_cap: u64) -> Result<(), Error> {
    let occupied =
        load_cell_occupied_capacity(0, Source::GroupInput).map_err(|_| Error::SyscallError)?;

    // Reject non-depleted vault early before scanning outputs.
    check_close_ckb(&CloseCkbInput {
        period_since: config.period_since,
        input_since,
        amount: config.amount,
        input_cap,
        occupied,
        owner_refund_ckb: u128::from(input_cap),
    })?;

    // Sum only clean plain-CKB outputs (no type script, empty data) refunded to owner.
    let mut owner_refund_ckb = 0u128;
    for i in 0.. {
        let lock_hash = match load_cell_lock_hash(i, Source::Output) {
            Ok(h) => h,
            Err(SysError::IndexOutOfBound) => break,
            Err(_) => return Err(Error::SyscallError),
        };
        if lock_hash != config.owner_lock_hash {
            continue;
        }
        let has_type = load_cell_type_hash(i, Source::Output)
            .map_err(|_| Error::SyscallError)?
            .is_some();
        if has_type {
            continue;
        }
        let data_empty = is_data_empty(i, Source::Output)?;
        if is_clean_plain_ckb_cell(has_type, data_empty) {
            let cap = load_cell_capacity(i, Source::Output).map_err(|_| Error::SyscallError)?;
            owner_refund_ckb = checked_add_u128(owner_refund_ckb, u128::from(cap))?;
        }
    }

    check_close_ckb(&CloseCkbInput {
        period_since: config.period_since,
        input_since,
        amount: config.amount,
        input_cap,
        occupied,
        owner_refund_ckb,
    })
}

/// xUDT-mode permissionless `close` verification (Decision 11, §4.5.2 step 5 & §4.5.3).
fn verify_close_udt(
    config: &VaultConfig,
    input_since: u64,
    input_cap: u64,
    t_hash: [u8; 32],
) -> Result<(), Error> {
    // Position 4: vault input may be >= 16B on close; < 16B fails with DataShort.
    let input_tokens = load_udt_amount_prefix_16(0, Source::GroupInput)?;

    // Reject non-depleted vault early before scanning outputs.
    check_close_udt(&CloseUdtInput {
        period_since: config.period_since,
        input_since,
        amount: config.amount,
        input_cap,
        input_tokens,
        owner_refund_ckb: u128::from(input_cap),
        owner_refund_tokens: input_tokens,
    })?;

    // Single pass over outputs for owner CKB + token T refund (Position 3: skip T outputs != 16B).
    let mut owner_refund_ckb = 0u128;
    let mut owner_refund_tokens = 0u128;
    for i in 0.. {
        let lock_hash = match load_cell_lock_hash(i, Source::Output) {
            Ok(h) => h,
            Err(SysError::IndexOutOfBound) => break,
            Err(_) => return Err(Error::SyscallError),
        };
        if lock_hash != config.owner_lock_hash {
            continue;
        }
        let type_hash = load_cell_type_hash(i, Source::Output).map_err(|_| Error::SyscallError)?;
        match type_hash {
            None => {
                let data_empty = is_data_empty(i, Source::Output)?;
                if counts_for_udt_close_ckb_refund(None, &t_hash, data_empty, false) {
                    let cap =
                        load_cell_capacity(i, Source::Output).map_err(|_| Error::SyscallError)?;
                    owner_refund_ckb = checked_add_u128(owner_refund_ckb, u128::from(cap))?;
                }
            }
            Some(ref th) if th == &t_hash => {
                if let UdtDataRead::Exact16(tokens) = load_udt_data_exact_16(i, Source::Output)? {
                    if counts_for_udt_close_ckb_refund(Some(th), &t_hash, false, true) {
                        let cap = load_cell_capacity(i, Source::Output)
                            .map_err(|_| Error::SyscallError)?;
                        owner_refund_ckb = checked_add_u128(owner_refund_ckb, u128::from(cap))?;
                    }
                    if is_clean_udt_cell(Some(th), &t_hash, true) {
                        owner_refund_tokens = checked_add_u128(owner_refund_tokens, tokens)?;
                    }
                }
            }
            Some(_) => {}
        }
    }

    check_close_udt(&CloseUdtInput {
        period_since: config.period_since,
        input_since,
        amount: config.amount,
        input_cap,
        input_tokens,
        owner_refund_ckb,
        owner_refund_tokens,
    })
}
