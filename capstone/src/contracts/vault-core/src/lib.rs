#![no_std]

extern crate alloc;

#[allow(clippy::all, dead_code, unused_imports)]
mod generated;

use ckb_std::since::{LockValue, Since};
use generated::VaultConfigReader;
use molecule::prelude::*;

/// Exact byte length of a Molecule-encoded `VaultConfig` struct (Decision 1).
pub const VAULT_CONFIG_SIZE: usize = VaultConfigReader::TOTAL_SIZE;

/// On-chain exit codes returned by the Autopay Vault Lock Script (System Design §4.5.4).
#[repr(i8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    /// `lock.args` is not exactly 88 bytes or fails Molecule decoding.
    BadArgs = 1,
    /// Non-owner mode has `!= 1` inputs carrying a guarded vault `code_hash` (Decision 3).
    MultipleVaultInputs = 2,
    /// Non-owner mode has `> 1` outputs carrying a guarded vault `code_hash` (Decisions 3, 4, 11).
    MultipleVaultOutputs = 3,
    /// A cell's lock has a non-standard Molecule `Script` header (Decision 3).
    BadScriptLayout = 4,
    /// `VaultConfig.amount == 0` in non-owner `collect` or `close` (Decisions 2, 7).
    ZeroAmount = 9,
    /// Invalid `period_since` or mismatched `input_since` flags (Decision 2).
    BadSince = 10,
    /// `input_since < period_since` (period or close grace not yet elapsed, Decision 2).
    TooEarly = 11,
    /// Provider net receipt is below `amount` (Decisions 4, 10).
    Underpaid = 12,
    /// Invalid successor `Output[0]` lock, type, data, or CKB capacity (Decisions 4, 10).
    BadSuccessor = 13,
    /// `close` attempted while the vault balance can still pay one charge (Decision 11).
    BalanceSufficient = 14,
    /// `close` attempted without returning full CKB/token refund to the owner (Decision 11).
    RefundMissing = 15,
    /// `collect` called on a CKB vault with non-empty data or an xUDT vault with >16B data.
    BadInputData = 16,
    /// xUDT `collect`: successor `Output[0]` does not carry the vault's exact type hash.
    SuccessorType = 17,
    /// xUDT `collect`: successor `Output[0]` changed the vault's CKB capacity.
    SuccessorCapacity = 18,
    /// xUDT `collect`: successor token amount != `input_tokens - amount`.
    SuccessorAmount = 19,
    /// xUDT `collect`: successor `Output[0]` carries >16 bytes of data.
    SuccessorTail = 20,
    /// Required xUDT cell data is shorter than 16 bytes.
    DataShort = 21,
    /// `u128::checked_add` overflow while summing capacities or token amounts.
    Overflow = 22,
    /// Unexpected `ckb_std::error::SysError`.
    SyscallError = 30,
}

/// Decoded 88-byte `VaultConfig` stored in `lock.args` (Decision 1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VaultConfig {
    pub provider_lock_hash: [u8; 32],
    pub owner_lock_hash: [u8; 32],
    pub amount: u128,
    pub period_since: u64,
}

/// Execution mode resolved deterministically by the 4-step dispatch flow (§4.5.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultMode {
    Owner,
    Collect,
    Close,
}

/// Result of a zero-heap 16-byte stack read of xUDT cell data (§4.5.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UdtDataRead {
    Exact16(u128),
    Short,
    TooLong,
}

/// Pure input context for CKB-mode `collect` validation (Decision 4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CollectCkbInput {
    pub period_since: u64,
    pub input_since: u64,
    pub amount: u128,
    pub input_cap: u64,
    pub occupied: u64,
    pub input_data_empty: bool,
    pub succ_lock_matches: bool,
    pub succ_type_none: bool,
    pub succ_data_empty: bool,
    pub successor_cap: u64,
    pub provider_out_ckb: u128,
    pub provider_in_ckb: u128,
}

/// Pure input context for plain 16-byte xUDT-mode `collect` validation (Decision 10).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CollectUdtInput {
    pub period_since: u64,
    pub input_since: u64,
    pub amount: u128,
    pub input_cap: u64,
    pub input_data: UdtDataRead,
    pub succ_lock_matches: bool,
    pub succ_type_matches_t: bool,
    pub successor_cap: u64,
    pub successor_data: UdtDataRead,
    pub provider_out_tokens: u128,
    pub provider_in_tokens: u128,
}

/// Pure input context for CKB-mode permissionless `close` validation (Decision 11).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CloseCkbInput {
    pub period_since: u64,
    pub input_since: u64,
    pub amount: u128,
    pub input_cap: u64,
    pub occupied: u64,
    pub owner_refund_ckb: u128,
}

/// Pure input context for xUDT-mode permissionless `close` validation (Decision 11).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CloseUdtInput {
    pub period_since: u64,
    pub input_since: u64,
    pub amount: u128,
    pub input_cap: u64,
    pub input_tokens: u128,
    pub owner_refund_ckb: u128,
    pub owner_refund_tokens: u128,
}

/// Decode an 88-byte Molecule-encoded `VaultConfig` from `lock.args` with zero heap allocation.
pub fn decode_vault_config(args: &[u8]) -> Result<VaultConfig, Error> {
    if args.len() != VAULT_CONFIG_SIZE {
        return Err(Error::BadArgs);
    }
    let reader = VaultConfigReader::new_unchecked(args);
    let mut provider_lock_hash = [0u8; 32];
    provider_lock_hash.copy_from_slice(reader.provider_lock_hash().raw_data());
    let mut owner_lock_hash = [0u8; 32];
    owner_lock_hash.copy_from_slice(reader.owner_lock_hash().raw_data());
    let mut amount_bytes = [0u8; 16];
    amount_bytes.copy_from_slice(reader.amount().raw_data());
    let mut period_bytes = [0u8; 8];
    period_bytes.copy_from_slice(reader.period_since().raw_data());
    Ok(VaultConfig {
        provider_lock_hash,
        owner_lock_hash,
        amount: parse_u128_le(&amount_bytes),
        period_since: u64::from_le_bytes(period_bytes),
    })
}

/// Extract `code_hash` from the first 48 bytes of a Molecule-encoded `Script` table
/// without heap allocation (§4.5.3).
///
/// A standard 3-field Molecule `Script` table has `total_len >= 53`, declared
/// `total_size` (`header[0..4]`) equal to `total_len`, and fixed header offsets
/// `[4..8] == 16`, `[8..12] == 48`, `[12..16] == 49`, placing `code_hash` at `[16..48]`.
pub fn extract_script_code_hash(header: &[u8; 48], total_len: usize) -> Result<[u8; 32], Error> {
    let declared_size = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
    if total_len < 53
        || u32::try_from(total_len).ok() != Some(declared_size)
        || header[4..8] != 16u32.to_le_bytes()
        || header[8..12] != 48u32.to_le_bytes()
        || header[12..16] != 49u32.to_le_bytes()
    {
        return Err(Error::BadScriptLayout);
    }
    let mut code_hash = [0u8; 32];
    code_hash.copy_from_slice(&header[16..48]);
    Ok(code_hash)
}

/// Decode the executing vault's `code_hash` and 88-byte `VaultConfig` directly
/// from a 141-byte stack buffer returned by `syscalls::load_script`, with zero
/// heap allocation (§4.5.3).
///
/// Validates the standard Molecule `Script` table header (`total_size == 141`,
/// offsets `16 / 48 / 49`) via [`extract_script_code_hash`], checks that the
/// `args` FixVec length prefix at `[49..53]` equals [`VAULT_CONFIG_SIZE`] (`88`),
/// and decodes `[53..141]` via [`decode_vault_config`].
pub fn decode_vault_script_141(buf: &[u8; 141]) -> Result<([u8; 32], VaultConfig), Error> {
    let mut header = [0u8; 48];
    header.copy_from_slice(&buf[0..48]);
    let self_code_hash = extract_script_code_hash(&header, 141)?;
    let args_len = u32::from_le_bytes([buf[49], buf[50], buf[51], buf[52]]);
    if args_len != VAULT_CONFIG_SIZE as u32 {
        return Err(Error::BadScriptLayout);
    }
    let config = decode_vault_config(&buf[53..141])?;
    Ok((self_code_hash, config))
}

/// Return `true` if `code_hash` matches the current binary's `code_hash` or any
/// previously deployed vault binary hash (Decision 3).
pub fn is_vault_code(
    code_hash: &[u8; 32],
    self_code_hash: &[u8; 32],
    prev_deploy_hashes: &[[u8; 32]],
) -> bool {
    code_hash == self_code_hash || prev_deploy_hashes.contains(code_hash)
}

/// Checked `u128` addition mapping overflow to `Error::Overflow`.
pub fn checked_add_u128(acc: u128, val: u128) -> Result<u128, Error> {
    acc.checked_add(val).ok_or(Error::Overflow)
}

/// Decode a little-endian `u128` from 16 bytes (RFC 0052 xUDT amount layout).
pub fn parse_u128_le(bytes: &[u8; 16]) -> u128 {
    u128::from_le_bytes(*bytes)
}

/// Resolve the vault execution mode from owner-input presence and guarded vault
/// input/output counts (§4.5.1, Decisions 3 & 5).
pub fn resolve_mode(
    has_owner_input: bool,
    vault_input_count: usize,
    vault_output_count: usize,
) -> Result<VaultMode, Error> {
    if has_owner_input {
        return Ok(VaultMode::Owner);
    }
    if vault_input_count != 1 {
        return Err(Error::MultipleVaultInputs);
    }
    match vault_output_count {
        0 => Ok(VaultMode::Close),
        1 => Ok(VaultMode::Collect),
        _ => Err(Error::MultipleVaultOutputs),
    }
}

/// Shared non-owner `since` and `amount` validation (Decision 2, §4.5.2).
///
/// Rejects `amount == 0` with `ZeroAmount`, verifies `period_since` has valid flags
/// (reserved bits 0), is relative, uses the block metric with value > 0, requires
/// `input_since` to carry the exact same flags, and enforces `input_since >= period_since`.
pub fn check_since_and_amount(
    period_since: u64,
    input_since: u64,
    amount: u128,
) -> Result<(), Error> {
    if amount == 0 {
        return Err(Error::ZeroAmount);
    }
    let p = Since::new(period_since);
    let s = Since::new(input_since);
    if !p.flags_is_valid() || !p.is_relative() {
        return Err(Error::BadSince);
    }
    let Some(LockValue::BlockNumber(pv)) = p.extract_lock_value() else {
        return Err(Error::BadSince);
    };
    if pv == 0 || s.flags() != p.flags() {
        return Err(Error::BadSince);
    }
    if input_since < period_since {
        return Err(Error::TooEarly);
    }
    Ok(())
}

/// Pure CKB-mode `collect` validation (Decision 4, §4.5.2 step 2).
pub fn check_collect_ckb(ctx: &CollectCkbInput) -> Result<(), Error> {
    check_since_and_amount(ctx.period_since, ctx.input_since, ctx.amount)?;
    if !ctx.input_data_empty {
        return Err(Error::BadInputData);
    }
    if !ctx.succ_lock_matches || !ctx.succ_type_none || !ctx.succ_data_empty {
        return Err(Error::BadSuccessor);
    }
    if u128::from(ctx.input_cap.saturating_sub(ctx.occupied)) < ctx.amount
        || u128::from(ctx.input_cap).checked_sub(ctx.amount) != Some(u128::from(ctx.successor_cap))
    {
        return Err(Error::BadSuccessor);
    }
    if ctx
        .provider_out_ckb
        .checked_sub(ctx.provider_in_ckb)
        .is_none_or(|paid| paid < ctx.amount)
    {
        return Err(Error::Underpaid);
    }
    Ok(())
}

/// Pure xUDT-mode `collect` validation for plain 16-byte xUDT cells (Decision 10, §4.5.2 step 3).
pub fn check_collect_udt(ctx: &CollectUdtInput) -> Result<(), Error> {
    check_since_and_amount(ctx.period_since, ctx.input_since, ctx.amount)?;
    let input_tokens = match ctx.input_data {
        UdtDataRead::Exact16(v) => v,
        UdtDataRead::Short => return Err(Error::DataShort),
        UdtDataRead::TooLong => return Err(Error::BadInputData),
    };
    if !ctx.succ_lock_matches {
        return Err(Error::BadSuccessor);
    }
    if !ctx.succ_type_matches_t {
        return Err(Error::SuccessorType);
    }
    if ctx.successor_cap != ctx.input_cap {
        return Err(Error::SuccessorCapacity);
    }
    let successor_tokens = match ctx.successor_data {
        UdtDataRead::Exact16(v) => v,
        UdtDataRead::Short => return Err(Error::DataShort),
        UdtDataRead::TooLong => return Err(Error::SuccessorTail),
    };
    if input_tokens.checked_sub(ctx.amount) != Some(successor_tokens) {
        return Err(Error::SuccessorAmount);
    }
    if ctx
        .provider_out_tokens
        .checked_sub(ctx.provider_in_tokens)
        .is_none_or(|net| net < ctx.amount)
    {
        return Err(Error::Underpaid);
    }
    Ok(())
}

/// Pure CKB-mode permissionless `close` validation (Decision 11, §4.5.2 step 4).
pub fn check_close_ckb(ctx: &CloseCkbInput) -> Result<(), Error> {
    check_since_and_amount(ctx.period_since, ctx.input_since, ctx.amount)?;
    if u128::from(ctx.input_cap.saturating_sub(ctx.occupied)) >= ctx.amount {
        return Err(Error::BalanceSufficient);
    }
    if ctx.owner_refund_ckb < u128::from(ctx.input_cap) {
        return Err(Error::RefundMissing);
    }
    Ok(())
}

/// Pure xUDT-mode permissionless `close` validation (Decision 11, §4.5.2 step 5).
pub fn check_close_udt(ctx: &CloseUdtInput) -> Result<(), Error> {
    check_since_and_amount(ctx.period_since, ctx.input_since, ctx.amount)?;
    if ctx.input_tokens >= ctx.amount {
        return Err(Error::BalanceSufficient);
    }
    if ctx.owner_refund_ckb < u128::from(ctx.input_cap)
        || ctx.owner_refund_tokens < ctx.input_tokens
    {
        return Err(Error::RefundMissing);
    }
    Ok(())
}

/// Return `true` if a cell is a clean plain-CKB output (no type script, empty data).
/// Used for CKB collect payouts (Decision 4) and CKB close refunds (Decision 11).
pub fn is_clean_plain_ckb_cell(has_type: bool, data_empty: bool) -> bool {
    !has_type && data_empty
}

/// Return `true` if a cell is a clean 16-byte xUDT output for token `expected_t`.
/// Used for xUDT collect payouts (Decision 10) and xUDT close token refunds (Decision 11).
pub fn is_clean_udt_cell(
    type_hash: Option<&[u8; 32]>,
    expected_t: &[u8; 32],
    data_len_is_16: bool,
) -> bool {
    type_hash == Some(expected_t) && data_len_is_16
}

/// Return `true` if an owner output's capacity counts toward the CKB refund in xUDT `close`
/// (Decision 11): either clean plain CKB (`type == None && data_empty`) or clean 16B token `T`
/// (`type == Some(expected_t) && data_len_is_16`).
pub fn counts_for_udt_close_ckb_refund(
    type_hash: Option<&[u8; 32]>,
    expected_t: &[u8; 32],
    data_empty: bool,
    data_len_is_16: bool,
) -> bool {
    (type_hash.is_none() && data_empty) || is_clean_udt_cell(type_hash, expected_t, data_len_is_16)
}
