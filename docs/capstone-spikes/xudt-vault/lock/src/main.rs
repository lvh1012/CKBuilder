#![no_std]
#![no_main]
//! Spike prototype of Decision 10 only (xUDT-mode collect checks). Not the Capstone lock:
//! no owner mode, no since, no close. args = provider_lock_hash[32] ‖ amount u128 LE[16].
use ckb_std::{
    ckb_constants::Source,
    ckb_types::{bytes::Bytes, prelude::*},
    default_alloc, entry,
    error::SysError,
    high_level::{
        load_cell_capacity, load_cell_data, load_cell_lock_hash, load_cell_type_hash, load_script,
        load_script_hash, QueryIter,
    },
    syscalls,
};
entry!(program_entry);
default_alloc!();

#[repr(i8)]
enum Error {
    BadArgs = 1,
    NotUdtVault = 2,
    SuccessorLock = 3,
    SuccessorType = 4,
    SuccessorCapacity = 5,
    SuccessorAmount = 6,
    SuccessorTail = 7,
    PayoutShort = 8,
    Overflow = 9,
    DataShort = 10,
    Syscall = 30,
}
impl From<SysError> for Error {
    fn from(_: SysError) -> Self { Error::Syscall }
}

fn program_entry() -> i8 {
    match verify() { Ok(()) => 0, Err(e) => e as i8 }
}

fn amount_of(data: &[u8]) -> Result<u128, Error> {
    let b: [u8; 16] = data.get(0..16).ok_or(Error::DataShort)?.try_into().map_err(|_| Error::DataShort)?;
    Ok(u128::from_le_bytes(b))
}

/// Read only the first 16 bytes (u128 LE amount) with a stack buffer, avoiding full-data heap allocation.
fn load_amount_16(index: usize, source: Source) -> Result<u128, Error> {
    let mut buf = [0u8; 16];
    match syscalls::load_cell_data(&mut buf, 0, index, source) {
        Ok(16) | Err(SysError::LengthNotEnough(_)) => Ok(u128::from_le_bytes(buf)),
        Ok(_) => Err(Error::DataShort),
        Err(e) => Err(e.into()),
    }
}

/// Read the exact byte length of cell data with a zero-size stack read (no heap allocation).
fn load_data_len(index: usize, source: Source) -> Result<usize, Error> {
    match syscalls::load_cell_data(&mut [], 0, index, source) {
        Ok(0) => Ok(0),
        Ok(n) => Ok(n),
        Err(SysError::LengthNotEnough(len)) => Ok(len),
        Err(e) => Err(e.into()),
    }
}

/// Sum of token amounts in cells of `source` with this lock hash and exactly this type hash
/// (zero heap allocation: 32-byte type hash + 16-byte stack amount read).
fn sum_for(source: Source, lock: &[u8], ty_hash: &[u8; 32]) -> Result<u128, Error> {
    let mut sum: u128 = 0;
    for (i, h) in QueryIter::new(load_cell_lock_hash, source).enumerate() {
        if h[..] != lock[..] { continue; }
        match load_cell_type_hash(i, source)? {
            Some(th) if &th == ty_hash => {
                sum = sum.checked_add(load_amount_16(i, source)?).ok_or(Error::Overflow)?;
            }
            _ => {}
        }
    }
    Ok(sum)
}

fn verify() -> Result<(), Error> {
    let args: Bytes = load_script()?.args().unpack();
    if args.len() != 48 { return Err(Error::BadArgs); }
    let provider = &args[0..32];
    let amount = u128::from_le_bytes(args[32..48].try_into().unwrap());

    let ty_hash = load_cell_type_hash(0, Source::GroupInput)?.ok_or(Error::NotUdtVault)?;
    let in_data = load_cell_data(0, Source::GroupInput)?;
    let in_amount = amount_of(&in_data)?;

    // Successor = output 0.
    if load_cell_lock_hash(0, Source::Output)? != load_script_hash()? { return Err(Error::SuccessorLock); }
    match load_cell_type_hash(0, Source::Output)? {
        Some(sh) if sh == ty_hash => {}
        _ => return Err(Error::SuccessorType),
    }
    if load_cell_capacity(0, Source::Output)? != load_cell_capacity(0, Source::GroupInput)? {
        return Err(Error::SuccessorCapacity);
    }
    // Check output data length before allocating to prevent oversized-output heap DoS.
    let out_len = load_data_len(0, Source::Output)?;
    if out_len < 16 { return Err(Error::DataShort); }
    if out_len != in_data.len() { return Err(Error::SuccessorTail); }
    let out_data = load_cell_data(0, Source::Output)?;
    let want = in_amount.checked_sub(amount).ok_or(Error::Overflow)?;
    if amount_of(&out_data)? != want { return Err(Error::SuccessorAmount); }
    if out_data[16..] != in_data[16..] { return Err(Error::SuccessorTail); }

    // Provider's net receipt in token T.
    let got = sum_for(Source::Output, provider, &ty_hash)?;
    let had = sum_for(Source::Input, provider, &ty_hash)?;
    if got.checked_sub(had).map_or(true, |net| net < amount) { return Err(Error::PayoutShort); }
    Ok(())
}
