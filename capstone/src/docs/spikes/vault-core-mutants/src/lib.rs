#![no_std]
use ckb_std::since::{LockValue, Since};

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    BadSince = 10,
    TooEarly = 11,
    Underpaid = 12,
    BadSuccessor = 13,
    BalanceSufficient = 14,
    RefundMissing = 15,
    BadInputData = 16,
}

/// Shared on-chain since check (Decision 2): `period_since` must be relative,
/// valid flags (reserved bits 0), block metric only, and value > 0; `input_since`
/// must carry the exact same flags and a value >= `period_since`.
fn check_since(period_since: u64, input_since: u64) -> Result<(), Error> {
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

/// Pure CKB-mode collect check (prototype for the W10 design: logic split from syscalls).
/// `amount` is `u128` to match `VaultConfig.amount: Uint128`; an `amount > u64::MAX`
/// misconfiguration cleanly fails `checked_sub`. `input_data_empty` requires the CKB
/// vault input itself to carry empty data so `collect` and `close` stay mutually exclusive.
pub fn check_collect(
    period_since: u64,
    input_since: u64,
    amount: u128,
    paid: u128,
    input_cap: u64,
    successor_cap: u64,
    input_data_empty: bool,
) -> Result<(), Error> {
    check_since(period_since, input_since)?;
    if !input_data_empty {
        return Err(Error::BadInputData);
    }
    if paid < amount {
        return Err(Error::Underpaid);
    }
    if u128::from(input_cap).checked_sub(amount) != Some(u128::from(successor_cap)) {
        return Err(Error::BadSuccessor);
    }
    Ok(())
}

/// Pure CKB-mode close check (Decision 11): a non-owner may end the vault only when
/// a charge is due and free capacity (`input_cap - occupied`) cannot pay one charge;
/// the owner must receive at least `input_cap` back.
pub fn check_close(
    period_since: u64,
    input_since: u64,
    amount: u128,
    input_cap: u64,
    occupied: u64,
    owner_net: u64,
) -> Result<(), Error> {
    check_since(period_since, input_since)?;
    if u128::from(input_cap.saturating_sub(occupied)) >= amount {
        return Err(Error::BalanceSufficient);
    }
    if owner_net < input_cap {
        return Err(Error::RefundMissing);
    }
    Ok(())
}

/// Pure xUDT-mode close check (Decision 11): a non-owner may end the vault only when
/// a charge is due and `input_tokens < amount`. `owner_ckb_refund` sums owner outputs
/// with `type == None || type == Some(T)` (so a 0-token vault can refund plain CKB);
/// `owner_token_refund` sums owner outputs with `type == Some(T)`.
pub fn check_close_udt(
    period_since: u64,
    input_since: u64,
    amount: u128,
    input_cap: u64,
    input_tokens: u128,
    owner_ckb_refund: u64,
    owner_token_refund: u128,
) -> Result<(), Error> {
    check_since(period_since, input_since)?;
    if input_tokens >= amount {
        return Err(Error::BalanceSufficient);
    }
    if owner_ckb_refund < input_cap || owner_token_refund < input_tokens {
        return Err(Error::RefundMissing);
    }
    Ok(())
}

#[cfg(test)]
mod close_tests {
    use super::*;
    const P: u64 = 0x8000_0000_0000_000a; // relative, block metric, 10 blocks
    const OCC: u64 = 129_0000_0000;
    const A: u128 = 61_0000_0000;
    const LOW: u64 = OCC + (A as u64) - 1; // one shannon short of a charge
    const HUGE: u128 = 20_000_000_000_000_000_000; // 20 * 10^18 (> u64::MAX)

    #[test] fn close_ok_when_due_and_low() { assert_eq!(check_close(P, P, A, LOW, OCC, LOW), Ok(())); }
    #[test] fn close_grace_not_over() { assert_eq!(check_close(P, P - 1, A, LOW, OCC, LOW), Err(Error::TooEarly)); }
    #[test] fn close_zero_since() { assert_eq!(check_close(P, 0, A, LOW, OCC, LOW), Err(Error::BadSince)); }
    #[test] fn close_absolute_since() { assert_eq!(check_close(P, 10, A, LOW, OCC, LOW), Err(Error::BadSince)); }
    #[test] fn close_other_metric() { assert_eq!(check_close(P, 0xa000_0000_0000_000a, A, LOW, OCC, LOW), Err(Error::BadSince)); }
    #[test] fn close_reserved_bits() { assert_eq!(check_close(P, P | (1 << 56), A, LOW, OCC, LOW), Err(Error::BadSince)); }
    #[test] fn close_balance_exactly_one_charge() { assert_eq!(check_close(P, P, A, OCC + (A as u64), OCC, OCC + (A as u64)), Err(Error::BalanceSufficient)); }
    #[test] fn close_partial_refund() { assert_eq!(check_close(P, P, A, LOW, OCC, LOW - 1), Err(Error::RefundMissing)); }
    #[test] fn close_refund_with_extra_ok() { assert_eq!(check_close(P, P, A, LOW, OCC, LOW + 1), Ok(())); }
    #[test] fn close_amount_above_u64_max_allows_refund() { assert_eq!(check_close(P, P, HUGE, OCC + 1000, OCC, OCC + 1000), Ok(())); }
    // Misconfigured CKB vault with 50B non-empty data (occupied = 179 CKB, cap = 200 CKB):
    // close succeeds while collect rejects non-empty input data, keeping modes disjoint.
    #[test]
    fn close_ok_and_collect_rejected_when_ckb_vault_has_data() {
        let cap = 200_0000_0000;
        let occ_with_50b = OCC + 50_0000_0000;
        assert_eq!(check_close(P, P, A, cap, occ_with_50b, cap), Ok(()));
        assert_eq!(check_collect(P, P, A, A, cap, cap - (A as u64), false), Err(Error::BadInputData));
    }
    // Misconfigured args (a lock cannot reject them at creation):
    #[test] fn close_period_absolute_in_args() { assert_eq!(check_close(10, 10, A, LOW, OCC, LOW), Err(Error::BadSince)); }
    #[test] fn close_period_reserved_bits_in_args() { assert_eq!(check_close(P | (1 << 56), P | (1 << 56), A, LOW, OCC, LOW), Err(Error::BadSince)); }
    #[test] fn close_period_zero_in_args() { assert_eq!(check_close(0x8000_0000_0000_0000, 0x8000_0000_0000_0000, A, LOW, OCC, LOW), Err(Error::BadSince)); }
    #[test] fn close_period_epoch_metric_in_args() { assert_eq!(check_close(0xa000_0000_0000_000a, 0xa000_0000_0000_000a, A, LOW, OCC, LOW), Err(Error::BadSince)); }
    #[test] fn close_period_timestamp_metric_in_args() { assert_eq!(check_close(0xc000_0000_0000_000a, 0xc000_0000_0000_000a, A, LOW, OCC, LOW), Err(Error::BadSince)); }

    // xUDT close (Decision 11):
    const UDT_CAP: u64 = 214_0000_0000;
    #[test] fn udt_close_zero_tokens_plain_ckb_refund() { assert_eq!(check_close_udt(P, P, HUGE, UDT_CAP, 0, UDT_CAP, 0), Ok(())); }
    #[test] fn udt_close_leftover_tokens_ok() { assert_eq!(check_close_udt(P, P, HUGE, UDT_CAP, HUGE - 1, UDT_CAP, HUGE - 1), Ok(())); }
    #[test] fn udt_close_grace_not_over() { assert_eq!(check_close_udt(P, P - 1, HUGE, UDT_CAP, 0, UDT_CAP, 0), Err(Error::TooEarly)); }
    #[test] fn udt_close_balance_sufficient() { assert_eq!(check_close_udt(P, P, HUGE, UDT_CAP, HUGE, UDT_CAP, HUGE), Err(Error::BalanceSufficient)); }
    #[test] fn udt_close_ckb_refund_short() { assert_eq!(check_close_udt(P, P, HUGE, UDT_CAP, 50, UDT_CAP - 1, 50), Err(Error::RefundMissing)); }
    #[test] fn udt_close_token_refund_short() { assert_eq!(check_close_udt(P, P, HUGE, UDT_CAP, 50, UDT_CAP, 49), Err(Error::RefundMissing)); }
}

#[cfg(test)]
mod tests {
    use super::*;
    const P: u64 = 0x8000_0000_0000_000a; // relative, block metric, 10 blocks
    const C: u64 = 300_0000_0000;
    const A: u128 = 61_0000_0000;
    const HUGE: u128 = 20_000_000_000_000_000_000; // 20 * 10^18 (> u64::MAX)

    #[test] fn on_time() { assert_eq!(check_collect(P, P, A, A, C, C - (A as u64), true), Ok(())); }
    #[test] fn late() { assert_eq!(check_collect(P, P + 5, A, A, C, C - (A as u64), true), Ok(())); }
    #[test] fn early() { assert_eq!(check_collect(P, P - 1, A, A, C, C - (A as u64), true), Err(Error::TooEarly)); }
    #[test] fn zero_since() { assert_eq!(check_collect(P, 0, A, A, C, C - (A as u64), true), Err(Error::BadSince)); }
    #[test] fn absolute() { assert_eq!(check_collect(P, 10, A, A, C, C - (A as u64), true), Err(Error::BadSince)); }
    #[test] fn epoch_metric() { assert_eq!(check_collect(P, 0xa000_0000_0000_000a, A, A, C, C - (A as u64), true), Err(Error::BadSince)); }
    #[test] fn reserved_bits() { assert_eq!(check_collect(P, P | (1 << 56), A, A, C, C - (A as u64), true), Err(Error::BadSince)); }
    #[test] fn non_empty_input_data() { assert_eq!(check_collect(P, P, A, A, C, C - (A as u64), false), Err(Error::BadInputData)); }
    #[test] fn underpaid() { assert_eq!(check_collect(P, P, A, A - 1, C, C - (A as u64), true), Err(Error::Underpaid)); }
    #[test] fn fee_from_vault() { assert_eq!(check_collect(P, P, A, A, C, C - (A as u64) - 1, true), Err(Error::BadSuccessor)); }
    // Misconfigured args:
    #[test] fn period_absolute_in_args() { assert_eq!(check_collect(10, 10, A, A, C, C - (A as u64), true), Err(Error::BadSince)); }
    #[test] fn period_reserved_bits_in_args() { assert_eq!(check_collect(P | (1 << 56), P | (1 << 56), A, A, C, C - (A as u64), true), Err(Error::BadSince)); }
    #[test] fn period_zero_in_args() { assert_eq!(check_collect(0x8000_0000_0000_0000, 0x8000_0000_0000_0000, A, A, C, C - (A as u64), true), Err(Error::BadSince)); }
    #[test] fn period_epoch_metric_in_args() { assert_eq!(check_collect(0xa000_0000_0000_000a, 0xa000_0000_0000_000a, A, A, C, C - (A as u64), true), Err(Error::BadSince)); }
    #[test] fn period_timestamp_metric_in_args() { assert_eq!(check_collect(0xc000_0000_0000_000a, 0xc000_0000_0000_000a, A, A, C, C - (A as u64), true), Err(Error::BadSince)); }
    #[test] fn amount_above_cap() { assert_eq!(check_collect(P, P, u128::from(C) + 1, u128::from(C) + 1, C, 0, true), Err(Error::BadSuccessor)); }
    #[test] fn amount_above_u64_max() { assert_eq!(check_collect(P, P, HUGE, HUGE, C, 0, true), Err(Error::BadSuccessor)); }
}
