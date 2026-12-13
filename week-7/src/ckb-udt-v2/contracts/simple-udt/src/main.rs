#![cfg_attr(not(any(feature = "library", test)), no_std)]
#![cfg_attr(not(test), no_main)]

#[cfg(any(feature = "library", test))]
extern crate alloc;

#[cfg(not(any(feature = "library", test)))]
ckb_std::entry!(program_entry);
#[cfg(not(any(feature = "library", test)))]
// 16KB fixed heap + 1.2MB dynamic heap, 64-byte minimum block (ckb-std default).
ckb_std::default_alloc!(16384, 1258306, 64);

use ckb_std::{
    ckb_constants::Source,
    error::SysError,
    high_level::{self, QueryIter},
};

/// Simple UDT (RFC 0025), rewritten for learning.
///
/// **v2 (Week 7)**: same rules and exit codes as the Week 6 version (v1); the
/// only change is extra `debug!` lines (mode and sums) so a transaction replayed
/// in `ckb-debugger` shows *why* it passed. The point of v2 is the upgrade
/// itself: deployed with a Type ID, it replaces v1 without changing any token's
/// Type Script hash.
///
/// * Type `args`  : first 32 bytes = lock hash of the *owner* (extra bytes ignored)
/// * Cell data    : first 16 bytes = token amount, `uint128` little-endian (extra
///   bytes ignored)
///
/// Two modes:
/// 1. **Owner mode** - at least one *input* of the transaction (not only of this
///    group) is locked by the owner lock. The owner may mint or burn freely, so
///    the balance rule is skipped. The owner Lock has to run (and pass) to spend
///    that input, so only the real owner can enter this mode.
/// 2. **Normal mode** - `sum(amount of GroupInput) >= sum(amount of GroupOutput)`.
///    Tokens can be moved or burned, never created.
///
/// Exit codes are the public API of the contract.
#[repr(i8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    // Mirror of the syscall errors (1..=4); see "Common Error Codes" in the docs.
    IndexOutOfBound = 1,
    ItemMissing = 2,
    LengthNotEnough = 3,
    Encoding = 4,
    // Any other syscall error.
    Unknown = 9,
    // Custom errors.
    /// Type `args` shorter than 32 bytes: there is no owner lock hash.
    InvalidArgsLength = 10,
    /// Cell data of a token cell shorter than 16 bytes: there is no amount.
    InvalidCellData = 11,
    /// `sum(amount)` does not fit in `u128`. Without this check it would wrap
    /// around and an attacker could "create" tokens.
    AmountOverflow = 12,
    /// Outputs hold more tokens than inputs and the owner did not approve.
    InsufficientInputAmount = 13,
}

impl From<SysError> for Error {
    fn from(err: SysError) -> Self {
        match err {
            SysError::IndexOutOfBound => Self::IndexOutOfBound,
            SysError::ItemMissing => Self::ItemMissing,
            SysError::LengthNotEnough(_) => Self::LengthNotEnough,
            SysError::Encoding => Self::Encoding,
            _ => Self::Unknown,
        }
    }
}

pub fn program_entry() -> i8 {
    match validate() {
        Ok(()) => 0,
        Err(err) => {
            ckb_std::debug!(
                "simple-udt rejected the transaction: {:?} ({})",
                err,
                err as i8
            );
            err as i8
        }
    }
}

fn validate() -> Result<(), Error> {
    // 1. The owner lock hash is the first 32 bytes of this Script's args.
    let script = high_level::load_script()?;
    let args = script.args().raw_data();
    let owner_lock_hash: [u8; 32] = args
        .get(..32)
        .ok_or(Error::InvalidArgsLength)?
        .try_into()
        .map_err(|_| Error::InvalidArgsLength)?;

    // 2. Owner mode: any input of the whole transaction locked by the owner.
    if is_owner_mode(&owner_lock_hash) {
        ckb_std::debug!("simple-udt v2: owner mode, balance rule skipped");
        return Ok(());
    }

    // 3. Normal mode: the group may only shrink.
    let input_amount = sum_amount(Source::GroupInput)?;
    let output_amount = sum_amount(Source::GroupOutput)?;
    ckb_std::debug!(
        "simple-udt v2: normal mode, in = {:#x}, out = {:#x}",
        input_amount,
        output_amount
    );
    if input_amount >= output_amount {
        Ok(())
    } else {
        Err(Error::InsufficientInputAmount)
    }
}

fn is_owner_mode(owner_lock_hash: &[u8; 32]) -> bool {
    // `Source::Input` (the whole transaction), because the owner's cell carries
    // the owner lock, not this Type Script, so it is not in the Script group.
    QueryIter::new(high_level::load_cell_lock_hash, Source::Input)
        .any(|lock_hash| &lock_hash == owner_lock_hash)
}

/// Sum of the `uint128` amounts of every cell of `source` (a group source).
fn sum_amount(source: Source) -> Result<u128, Error> {
    let mut sum: u128 = 0;
    for data in QueryIter::new(high_level::load_cell_data, source) {
        let amount = parse_amount(&data)?;
        sum = sum.checked_add(amount).ok_or(Error::AmountOverflow)?;
    }
    Ok(sum)
}

fn parse_amount(data: &[u8]) -> Result<u128, Error> {
    let bytes: [u8; 16] = data
        .get(..16)
        .ok_or(Error::InvalidCellData)?
        .try_into()
        .map_err(|_| Error::InvalidCellData)?;
    Ok(u128::from_le_bytes(bytes))
}
