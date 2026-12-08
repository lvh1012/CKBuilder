#![no_std]
extern crate alloc;
#[allow(clippy::all, dead_code, unused_imports)]
mod generated;
use generated::VaultConfigReader;
use molecule::prelude::*;
pub fn parse(args: &[u8]) -> Option<(u128, u64)> {
    let r = VaultConfigReader::from_slice(args).ok()?;
    let mut amt = [0u8; 16];
    amt.copy_from_slice(r.amount().raw_data());
    let mut per = [0u8; 8];
    per.copy_from_slice(r.period_since().raw_data());
    Some((u128::from_le_bytes(amt), u64::from_le_bytes(per)))
}
pub const SIZE: usize = VaultConfigReader::TOTAL_SIZE;
#[cfg(test)]
mod t { use super::*; #[test] fn layout() {
  assert_eq!(SIZE, 88);
  let amount: u128 = 20_000_000_000_000_000_000; // 20 * 10^18 (> u64::MAX)
  let period: u64 = 0x8000_0000_0000_0064;
  let mut a = [0u8; 88];
  a[64..80].copy_from_slice(&amount.to_le_bytes());
  a[80..88].copy_from_slice(&period.to_le_bytes());
  assert_eq!(parse(&a), Some((amount, period)));
  assert!(parse(&a[..87]).is_none());
}}
