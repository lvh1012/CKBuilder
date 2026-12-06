#![no_std]
use ckb_std::since::Since;

#[derive(Debug, PartialEq, Eq)]
pub enum Error { BadSince = 10, TooEarly = 11, Underpaid = 12, BadSuccessor = 13, BalanceSufficient = 14, RefundMissing = 15 }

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

/// Close proposal (risk 3): a non-owner may end the vault only when a charge is due
/// (same since rule as collect, so the owner gets one full period to top up) and the
/// balance cannot pay it; the owner must get the whole capacity back.
pub fn check_close(period_since: u64, input_since: u64, amount: u64, input_cap: u64, occupied: u64, owner_net: u64) -> Result<(), Error> {
    let p = Since::new(period_since);
    let s = Since::new(input_since);
    if !s.flags_is_valid() || !s.is_relative() || s.flags() != p.flags() { return Err(Error::BadSince); }
    match s.partial_cmp(&p) { Some(o) if o.is_ge() => {}, Some(_) => return Err(Error::TooEarly), None => return Err(Error::BadSince) }
    if input_cap.saturating_sub(occupied) >= amount { return Err(Error::BalanceSufficient); }
    if owner_net < input_cap { return Err(Error::RefundMissing); }
    Ok(())
}

#[cfg(test)]
mod close_tests {
    use super::*;
    const P: u64 = 0x8000_0000_0000_000a; // relative, block metric, 10 blocks
    const OCC: u64 = 121_0000_0000; const A: u64 = 61_0000_0000;
    const LOW: u64 = OCC + A - 1; // one shannon short of a charge
    #[test] fn close_ok_when_due_and_low() { assert_eq!(check_close(P, P, A, LOW, OCC, LOW), Ok(())); }
    #[test] fn close_grace_not_over() { assert_eq!(check_close(P, P - 1, A, LOW, OCC, LOW), Err(Error::TooEarly)); }
    #[test] fn close_zero_since() { assert_eq!(check_close(P, 0, A, LOW, OCC, LOW), Err(Error::BadSince)); }
    #[test] fn close_absolute_since() { assert_eq!(check_close(P, 10, A, LOW, OCC, LOW), Err(Error::BadSince)); }
    #[test] fn close_other_metric() { assert_eq!(check_close(P, 0xa000_0000_0000_000a, A, LOW, OCC, LOW), Err(Error::BadSince)); }
    #[test] fn close_reserved_bits() { assert_eq!(check_close(P, P | (1 << 56), A, LOW, OCC, LOW), Err(Error::BadSince)); }
    #[test] fn close_balance_exactly_one_charge() { assert_eq!(check_close(P, P, A, OCC + A, OCC, OCC + A), Err(Error::BalanceSufficient)); }
    #[test] fn close_partial_refund() { assert_eq!(check_close(P, P, A, LOW, OCC, LOW - 1), Err(Error::RefundMissing)); }
    #[test] fn close_refund_with_extra_ok() { assert_eq!(check_close(P, P, A, LOW, OCC, LOW + 1), Ok(())); }
    // Misconfigured args (a lock cannot reject them at creation): only (a)/(b) catch these.
    #[test] fn close_period_absolute_in_args() { assert_eq!(check_close(10, 10, A, LOW, OCC, LOW), Err(Error::BadSince)); }
    #[test] fn close_period_reserved_bits_in_args() { assert_eq!(check_close(P | (1 << 56), P | (1 << 56), A, LOW, OCC, LOW), Err(Error::BadSince)); }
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
    // Misconfigured args: an absolute period would let a keeper drain the vault in back-to-back charges.
    #[test] fn period_absolute_in_args() { assert_eq!(check_collect(10, 10, A, A, C, C - A), Err(Error::BadSince)); }
    #[test] fn period_reserved_bits_in_args() { assert_eq!(check_collect(P | (1 << 56), P | (1 << 56), A, A, C, C - A), Err(Error::BadSince)); }
    #[test] fn amount_above_cap() { assert_eq!(check_collect(P, P, C + 1, C + 1, C, 0), Err(Error::BadSuccessor)); }
}
