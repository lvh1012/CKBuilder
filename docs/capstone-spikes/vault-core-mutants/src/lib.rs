#![no_std]
use ckb_std::since::Since;

#[derive(Debug, PartialEq, Eq)]
pub enum Error { BadSince = 10, TooEarly = 11, Underpaid = 12, BadSuccessor = 13 }

/// Pure collect-mode check (prototype for the W10 design: logic split from syscalls).
pub fn check_collect(period_since: u64, input_since: u64, amount: u64, paid: u64, input_cap: u64, successor_cap: u64) -> Result<(), Error> {
    let p = Since::new(period_since);
    let s = Since::new(input_since);
    if !s.flags_is_valid() || !s.is_relative() || s.flags() != p.flags() { return Err(Error::BadSince); }
    match s.partial_cmp(&p) { Some(o) if o.is_ge() => {}, Some(_) => return Err(Error::TooEarly), None => return Err(Error::BadSince) }
    if paid < amount { return Err(Error::Underpaid); }
    if input_cap.checked_sub(amount) != Some(successor_cap) { return Err(Error::BadSuccessor); }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    const P: u64 = 0x8000_0000_0000_000a; // relative, block metric, 10 blocks
    const C: u64 = 300_0000_0000; const A: u64 = 61_0000_0000;
    #[test] fn on_time() { assert_eq!(check_collect(P, P, A, A, C, C - A), Ok(())); }
    #[test] fn late() { assert_eq!(check_collect(P, P + 5, A, A, C, C - A), Ok(())); }
    #[test] fn early() { assert_eq!(check_collect(P, P - 1, A, A, C, C - A), Err(Error::TooEarly)); }
    #[test] fn zero_since() { assert_eq!(check_collect(P, 0, A, A, C, C - A), Err(Error::BadSince)); }
    #[test] fn absolute() { assert_eq!(check_collect(P, 10, A, A, C, C - A), Err(Error::BadSince)); }
    #[test] fn epoch_metric() { assert_eq!(check_collect(P, 0xa000_0000_0000_000a, A, A, C, C - A), Err(Error::BadSince)); }
    #[test] fn reserved_bits() { assert_eq!(check_collect(P, P | (1 << 56), A, A, C, C - A), Err(Error::BadSince)); }
    #[test] fn underpaid() { assert_eq!(check_collect(P, P, A, A - 1, C, C - A), Err(Error::Underpaid)); }
    #[test] fn fee_from_vault() { assert_eq!(check_collect(P, P, A, A, C, C - A - 1), Err(Error::BadSuccessor)); }
    #[test] fn amount_above_cap() { assert_eq!(check_collect(P, P, C + 1, C + 1, C, 0), Err(Error::BadSuccessor)); }
}
