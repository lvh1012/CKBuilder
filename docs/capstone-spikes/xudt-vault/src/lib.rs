//! Spike: what the real xUDT binary (offckb devnet `specs/xudt`) accepts in a vault collect.
//! The vault lock is always_success here: these tests pin down xUDT's own rules,
//! i.e. what the Autopay lock must check by itself.
#[cfg(test)]
mod t {
    use ckb_testtool::{
        builtin::ALWAYS_SUCCESS,
        ckb_types::{bytes::Bytes, core::TransactionBuilder, packed::*, prelude::*},
        context::Context,
    };

    const CKB: u64 = 100_000_000;
    const MAX_CYCLES: u64 = 70_000_000;

    fn xudt_binary() -> Bytes {
        let p = std::env::var("XUDT_BIN").unwrap_or_else(|_| {
            format!("{}/.local/share/offckb-nodejs/devnet/specs/xudt", std::env::var("HOME").unwrap())
        });
        std::fs::read(p).expect("xudt binary").into()
    }

    fn out(cap: u64, lock: &Script, ty: Option<&Script>) -> CellOutput {
        CellOutput::new_builder()
            .capacity(cap)
            .lock(lock.clone())
            .type_(ScriptOpt::new_builder().set(ty.cloned()).build())
            .build()
    }
    fn amt(v: u128) -> Bytes { Bytes::from(v.to_le_bytes().to_vec()) }

    /// Vault holds 1000 tokens; outputs: successor with `succ`, payout to provider with `pay`.
    fn collect(succ: u128, pay: u128) -> Result<u64, String> { collect_with(succ, pay, false) }

    /// `flags`: xUDT args = issuer lock hash + 4-byte flags 0 (36 bytes), as `week-4/src/xudt/lib.ts` issues.
    fn collect_with(succ: u128, pay: u128, flags: bool) -> Result<u64, String> {
        let mut ctx = Context::default();
        let always = ctx.deploy_cell(ALWAYS_SUCCESS.clone());
        let xudt = ctx.deploy_cell(xudt_binary());
        let tag = |ctx: &mut Context, s: &str| ctx.build_script(&always, Bytes::copy_from_slice(s.as_bytes())).unwrap();
        let vault_lock = tag(&mut ctx, "vault");
        let provider = tag(&mut ctx, "provider");
        let keeper = tag(&mut ctx, "keeper");
        let issuer = tag(&mut ctx, "issuer");
        // xUDT args = issuer lock hash (32 bytes, no flags); issuer never appears in this tx.
        let mut xargs = issuer.calc_script_hash().as_bytes().to_vec();
        if flags { xargs.extend_from_slice(&[0, 0, 0, 0]); }
        let token = ctx.build_script(&xudt, Bytes::from(xargs)).unwrap();

        let vault = ctx.create_cell(out(202 * CKB, &vault_lock, Some(&token)), amt(1000));
        let fee_cell = ctx.create_cell(out(1_000 * CKB, &keeper, None), Bytes::new());
        let tx = TransactionBuilder::default()
            .input(CellInput::new_builder().previous_output(vault).build())
            .input(CellInput::new_builder().previous_output(fee_cell).build())
            .output(out(202 * CKB, &vault_lock, Some(&token))) // successor: CKB capacity unchanged
            .output_data(amt(succ).pack())
            .output(out(142 * CKB, &provider, Some(&token))) // payout: 142 CKB supplied by the keeper
            .output_data(amt(pay).pack())
            .output(out(857 * CKB, &keeper, None)) // keeper change (1 CKB left as fee)
            .output_data(Bytes::new().pack())
            .build();
        let tx = ctx.complete_tx(tx);
        ctx.verify_tx(&tx, MAX_CYCLES).map_err(|e| e.to_string())
    }

    #[test]
    fn exact_split_accepted() {
        let r = collect(900, 100);
        println!("xUDT 1000 -> 900 + 100: {r:?}");
        assert!(r.is_ok());
    }
    #[test]
    fn burn_accepted_so_the_lock_must_check() {
        let r = collect(900, 50);
        println!("xUDT 1000 -> 900 + 50 (burn 50): {r:?}");
        assert!(r.is_ok());
    }
    #[test]
    fn inflation_rejected_by_xudt() {
        let r = collect(900, 200);
        println!("xUDT 1000 -> 900 + 200 (mint 100): {r:?}");
        assert!(r.is_err());
    }
    #[test]
    fn with_flags_zero_same_rules() {
        let ok = collect_with(900, 100, true);
        let burn = collect_with(900, 50, true);
        let mint = collect_with(900, 200, true);
        println!("xUDT (36-byte args) split: {ok:?}; burn: {burn:?}; mint is_err: {}", mint.is_err());
        assert!(ok.is_ok() && burn.is_ok() && mint.is_err());
    }
}
