#![cfg_attr(not(any(feature = "library", test)), no_std)]
#![cfg_attr(not(test), no_main)]

#[cfg(any(feature = "library", test))]
extern crate alloc;

#[cfg(not(any(feature = "library", test)))]
ckb_std::entry!(program_entry);
#[cfg(not(any(feature = "library", test)))]
ckb_std::default_alloc!(16384, 1258306, 64);

use ckb_std::high_level;
use vault_core::{Error, decode_vault_config};

/// Week 9 stub entry point for the CKB Autopay Vault Lock Script.
///
/// Validates that the executing script carries a well-formed 88-byte `VaultConfig`
/// in `lock.args` using `vault_core::decode_vault_config`.
///
/// Full zero-heap syscall-layer enforcement (Owner mode, Decision 3 cross-group /
/// cross-deploy counting, CKB & xUDT `collect` and `close` verification) is Week 10 scope.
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

fn verify() -> Result<(), Error> {
    let script = high_level::load_script().map_err(|_| Error::SyscallError)?;
    let args = script.args().raw_data();
    let _config = decode_vault_config(&args)?;
    Ok(())
}
