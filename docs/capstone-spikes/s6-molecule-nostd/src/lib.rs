#![no_std]
extern crate alloc;
#[allow(clippy::all, dead_code, unused_imports)]
mod generated;
use generated::VaultConfigReader;
use molecule::prelude::*;
pub fn parse(args: &[u8]) -> Option<u64> {
    let r = VaultConfigReader::from_slice(args).ok()?;
    let mut b = [0u8; 8];
    b.copy_from_slice(r.amount().raw_data());
    Some(u64::from_le_bytes(b))
}
pub const SIZE: usize = VaultConfigReader::TOTAL_SIZE;
#[cfg(test)]
mod t { use super::*; #[test] fn layout() {
  assert_eq!(SIZE, 80);
  let mut a = [0u8; 80]; a[64..72].copy_from_slice(&7u64.to_le_bytes());
  assert_eq!(parse(&a), Some(7));
  assert!(parse(&a[..79]).is_none());
}}
