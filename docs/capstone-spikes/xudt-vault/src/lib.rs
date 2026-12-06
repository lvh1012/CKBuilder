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

/// Decision 10 prototype (`lock/`, built for RISC-V first) against the real xUDT binary.
#[cfg(test)]
mod lock_proto {
    use ckb_testtool::{
        builtin::ALWAYS_SUCCESS,
        ckb_types::{bytes::Bytes, core::TransactionBuilder, packed::*, prelude::*},
        context::Context,
    };

    const CKB: u64 = 100_000_000;
    const AMOUNT: u64 = 100;

    fn read(p: String) -> Bytes { std::fs::read(&p).unwrap_or_else(|_| panic!("missing {p}")).into() }
    fn xudt_binary() -> Bytes {
        read(format!("{}/.local/share/offckb-nodejs/devnet/specs/xudt", std::env::var("HOME").unwrap()))
    }
    fn proto_binary() -> Bytes {
        read(format!("{}/lock/target/riscv64imac-unknown-none-elf/release/vault-udt-proto", env!("CARGO_MANIFEST_DIR")))
    }
    fn out(cap: u64, lock: &Script, ty: Option<&Script>) -> CellOutput {
        CellOutput::new_builder().capacity(cap).lock(lock.clone())
            .type_(ScriptOpt::new_builder().set(ty.cloned()).build()).build()
    }
    fn amt(v: u128) -> Bytes { Bytes::from(v.to_le_bytes().to_vec()) }

    struct Env { ctx: Context, vault_lock: Script, provider: Script, keeper: Script, t: Script, u: Script }

    fn env() -> Env {
        let mut ctx = Context::default();
        let always = ctx.deploy_cell(ALWAYS_SUCCESS.clone());
        let xudt = ctx.deploy_cell(xudt_binary());
        let proto = ctx.deploy_cell(proto_binary());
        let mut tag = |s: &str| ctx.build_script(&always, Bytes::copy_from_slice(s.as_bytes())).unwrap();
        let provider = tag("provider");
        let keeper = tag("keeper");
        let issuer_t = tag("issuer-t");
        let issuer_u = tag("issuer-u");
        let t = ctx.build_script(&xudt, issuer_t.calc_script_hash().as_bytes()).unwrap();
        let u = ctx.build_script(&xudt, issuer_u.calc_script_hash().as_bytes()).unwrap();
        let mut args = provider.calc_script_hash().as_bytes().to_vec();
        args.extend_from_slice(&AMOUNT.to_le_bytes());
        let vault_lock = ctx.build_script(&proto, Bytes::from(args)).unwrap();
        Env { ctx, vault_lock, provider, keeper, t, u }
    }

    /// outputs[0] is the successor; `extra_in` are additional inputs (cell, data).
    fn run(e: &mut Env, outputs: Vec<(CellOutput, Bytes)>, extra_in: Vec<(CellOutput, Bytes)>) -> Result<u64, String> {
        let vault = e.ctx.create_cell(out(202 * CKB, &e.vault_lock, Some(&e.t)), amt(1000));
        let fee = e.ctx.create_cell(out(1_000 * CKB, &e.keeper, None), Bytes::new());
        let mut tx = TransactionBuilder::default()
            .input(CellInput::new_builder().previous_output(vault).build())
            .input(CellInput::new_builder().previous_output(fee).build());
        for (c, d) in extra_in {
            let op = e.ctx.create_cell(c, d);
            tx = tx.input(CellInput::new_builder().previous_output(op).build());
        }
        for (c, d) in outputs { tx = tx.output(c).output_data(d.pack()); }
        let tx = e.ctx.complete_tx(tx.build());
        e.ctx.verify_tx(&tx, 70_000_000).map_err(|x| x.to_string())
    }
    fn code(r: &Result<u64, String>) -> String {
        match r {
            Ok(c) => format!("ACCEPTED ({c} cycles)"),
            Err(s) => {
                let src = s.split("source: ").nth(1).and_then(|x| x.split(',').next()).unwrap_or("?");
                let c = s.split("error code ").nth(1).map(|x| x.split_whitespace().next().unwrap_or("?")).unwrap_or("?");
                format!("REJECTED by {src}, code {c}")
            }
        }
    }
    fn succ(e: &Env, cap: u64, ty: Option<&Script>, a: u128) -> (CellOutput, Bytes) { (out(cap, &e.vault_lock, ty), amt(a)) }
    fn pay(e: &Env, ty: &Script, a: u128) -> (CellOutput, Bytes) { (out(142 * CKB, &e.provider, Some(ty)), amt(a)) }

    type Cells = Vec<(CellOutput, Bytes)>;
    /// Fresh env per case: `f` returns (outputs, extra inputs).
    fn case(f: impl FnOnce(&Env) -> (Cells, Cells)) -> Result<u64, String> {
        let mut e = env();
        let (o, x) = f(&e);
        run(&mut e, o, x)
    }

    #[test]
    fn decision10_cases() {
        let rows = vec![
            ("exact split 1000 -> 900 + 100", case(|e| (vec![succ(e, 202 * CKB, Some(&e.t), 900), pay(e, &e.t, 100)], vec![])), "ok"),
            ("successor burn 1000 -> 850 + 100", case(|e| (vec![succ(e, 202 * CKB, Some(&e.t), 850), pay(e, &e.t, 100)], vec![])), "6"),
            ("payout burn 1000 -> 900 + 50", case(|e| (vec![succ(e, 202 * CKB, Some(&e.t), 900), pay(e, &e.t, 50)], vec![])), "8"),
            ("payout in another token U (keeper's own U)", case(|e| (vec![succ(e, 202 * CKB, Some(&e.t), 900), pay(e, &e.u, 100)], vec![(out(142 * CKB, &e.keeper, Some(&e.u)), amt(100))])), "8"),
            ("successor without type", case(|e| (vec![succ(e, 202 * CKB, None, 900), pay(e, &e.t, 100)], vec![])), "4"),
            ("successor CKB capacity 202 -> 201", case(|e| (vec![succ(e, 201 * CKB, Some(&e.t), 900), pay(e, &e.t, 100)], vec![])), "5"),
            ("provider's own T cell recycled as payout", case(|e| (vec![succ(e, 202 * CKB, Some(&e.t), 900), pay(e, &e.t, 100)], vec![(out(142 * CKB, &e.provider, Some(&e.t)), amt(100))])), "8"),
            ("charge merged into provider's T cell 500 -> 600", case(|e| (vec![succ(e, 202 * CKB, Some(&e.t), 900), pay(e, &e.t, 600)], vec![(out(142 * CKB, &e.provider, Some(&e.t)), amt(500))])), "ok"),
        ];
        for (name, r, want) in &rows {
            println!("{name}: {}", code(r));
            if *want == "ok" { assert!(r.is_ok(), "{name}"); }
            else { assert!(code(r).ends_with(&format!("code {want}")) && code(r).contains("Lock"), "{name}: {}", code(r)); }
        }
    }
}
