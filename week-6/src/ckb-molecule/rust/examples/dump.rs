//! Prints the bytes of one sample value per Molecule type family.
//! Run: cargo run --example dump --manifest-path rust/Cargo.toml
use molecule::prelude::*;
use token_schema::*;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn bytes(data: &[u8]) -> Bytes {
    Bytes::new_builder()
        .extend(data.iter().map(|b| Byte::new(*b)))
        .build()
}

fn main() {
    let name = bytes(b"Demo");
    println!("fixvec  Bytes(\"Demo\")        = {}", hex(name.as_slice()));

    let none = BytesOpt::new_builder().build();
    let some = BytesOpt::new_builder().set(Some(bytes(b"hi"))).build();
    println!("option  None                  = {:?}", hex(none.as_slice()));
    println!("option  Some(\"hi\")            = {}", hex(some.as_slice()));

    let meta = TokenMetadata::new_builder()
        .name(bytes(b"Demo"))
        .symbol(bytes(b"DMO"))
        .decimals(Byte::new(8))
        .build();
    let s = hex(meta.as_slice());
    println!("table   TokenMetadata         = {s}");
    println!("          total size          = {}", &s[0..8]);
    println!(
        "          offsets             = {} {} {} {}",
        &s[8..16],
        &s[16..24],
        &s[24..32],
        &s[32..40]
    );
    println!("          fields              = {}", &s[40..]);

    let burn = Burn::new_builder().build();
    let action = TokenAction::new_builder().set(burn).build();
    let s = hex(action.as_slice());
    println!("union   Burn(amount = 0)      = {} {}", &s[0..8], &s[8..]);
}
