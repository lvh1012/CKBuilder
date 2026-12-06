// ── Probe (added for a design comparison, not part of upstream) ──
// A keeper attaches a type script that accepts creation but rejects every spend
// to the recipient's payout. net_received() counts outputs by lock hash only.
#[test]
fn probe_payout_with_hostile_type_script() {
    let mut env = Env::new();
    let sub = env.default_sub(1);
    let trap = env.ctx.deploy_cell(Loader::default().load_binary("output-only"));
    let trap_type = env.ctx.build_script(&trap, Bytes::new()).unwrap();
    let creator = env.creator.clone();
    let keeper_cell = env.plain_cell(&env.keeper.clone(), 1_000 * CKB);
    let (_, amount, interval, next) = decode(&sub.data);
    let claim = TransactionBuilder::default()
        .input(input(&sub.out_point))
        .input(input(&keeper_cell))
        .output(output(sub.capacity - amount, &sub.lock, Some(&sub.type_script)))
        .output_data(with_next(&sub.data, next + interval).pack())
        .output(output(amount, &creator, Some(&trap_type)))
        .output_data(Bytes::new().pack())
        .header_dep(env.header(next + 5))
        .build();
    let claim = env.ctx.complete_tx(claim);
    let r1 = env.ctx.verify_tx(&claim, MAX_CYCLES);
    println!("PROBE claim with trapped payout: {:?}", r1.as_ref().map(|_| "ACCEPTED"));
    assert!(r1.is_ok());

    // The creator now tries to spend the payout it was paid.
    let payout = OutPoint::new(claim.hash(), 1);
    env.ctx.create_cell(output(amount, &creator, Some(&trap_type)), Bytes::new());
    let paid = env.ctx.create_cell(output(amount, &creator, Some(&trap_type)), Bytes::new());
    let _ = payout;
    let spend = TransactionBuilder::default()
        .input(input(&paid))
        .output(output(amount, &creator, None))
        .output_data(Bytes::new().pack())
        .build();
    let r2 = env.verify(spend);
    println!("PROBE creator spends payout: {:?}", r2.as_ref().map(|_| "ACCEPTED").map_err(|e| e.to_string()));
    assert!(r2.is_err());
}
