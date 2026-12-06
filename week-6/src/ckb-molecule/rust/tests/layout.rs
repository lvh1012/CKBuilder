//! Byte-level tests of the Molecule layouts defined in `schema/token.mol`.
//! The expected hex strings are computed by hand from the Molecule spec and are
//! the same ones asserted by the TypeScript test (`ts/token.test.mjs`).

use molecule::prelude::*;
use token_schema::*;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn byte32(fill: u8) -> Byte32 {
    Byte32::new_builder().set([fill.into(); 32]).build()
}

fn uint128(value: u128) -> Uint128 {
    let le = value.to_le_bytes();
    let mut bytes = [Byte::new(0); 16];
    for (dst, src) in bytes.iter_mut().zip(le.iter()) {
        *dst = Byte::new(*src);
    }
    Uint128::new_builder().set(bytes).build()
}

fn bytes(data: &[u8]) -> Bytes {
    Bytes::new_builder()
        .extend(data.iter().map(|b| Byte::new(*b)))
        .build()
}

fn token_cell(fill: u8, amount: u128) -> TokenCell {
    TokenCell::new_builder()
        .owner_lock_hash(byte32(fill))
        .amount(uint128(amount))
        .build()
}

fn metadata(description: Option<&[u8]>) -> TokenMetadata {
    TokenMetadata::new_builder()
        .name(bytes(b"Demo"))
        .symbol(bytes(b"DMO"))
        .decimals(Byte::new(8))
        .description(BytesOpt::new_builder().set(description.map(bytes)).build())
        .build()
}

/// struct: no header, no padding: 32 + 16 = 48 bytes, fields back to back.
#[test]
fn struct_has_no_header() {
    let cell = token_cell(0x11, 1000);
    assert_eq!(cell.as_slice().len(), 48);
    assert_eq!(
        hex(cell.as_slice()),
        format!("{}{}", "11".repeat(32), "e8030000000000000000000000000000")
    );
}

/// fixvec: item count (u32 LE) + items. A `Bytes` is a fixvec of `byte`.
#[test]
fn fixvec_is_count_then_items() {
    assert_eq!(hex(bytes(b"Demo").as_slice()), "0400000044656d6f");
    assert_eq!(hex(bytes(b"").as_slice()), "00000000");
    // fixvec of structs: 4 + 2 * 48 bytes.
    let cells = TokenCellVec::new_builder()
        .push(token_cell(0x11, 1))
        .push(token_cell(0x22, 2))
        .build();
    assert_eq!(cells.as_slice().len(), 4 + 2 * 48);
    assert_eq!(&cells.as_slice()[..4], &[2, 0, 0, 0]);
}

/// option: `None` is 0 bytes, `Some(x)` is exactly `x`.
#[test]
fn option_is_zero_bytes_or_the_item() {
    assert_eq!(BytesOpt::new_builder().build().as_slice().len(), 0);
    let some = BytesOpt::new_builder().set(Some(bytes(b"hi"))).build();
    assert_eq!(hex(some.as_slice()), "020000006869");
}

/// table: <total size> <offset of every field> <fields>, all u32 LE.
/// Header = 4 + 4 * 4 = 20; fields: name 8, symbol 7, decimals 1, description 0.
/// Offsets: 20, 28, 35, 36; total = 36 (0x24).
#[test]
fn table_has_header_and_offsets() {
    let meta = metadata(None);
    assert_eq!(
        hex(meta.as_slice()),
        concat!(
            "24000000",         // total size = 36
            "14000000",         // offset of name = 20
            "1c000000",         // offset of symbol = 28
            "23000000",         // offset of decimals = 35
            "24000000",         // offset of description = 36 (empty option)
            "0400000044656d6f", // name = "Demo"
            "03000000444d4f",   // symbol = "DMO"
            "08",               // decimals = 8
        )
    );
    // Reading back through the Reader (zero-copy, validated).
    let reader = TokenMetadataReader::from_slice(meta.as_slice()).expect("valid");
    assert_eq!(reader.name().raw_data(), b"Demo");
    assert_eq!(reader.symbol().raw_data(), b"DMO");
    assert_eq!(reader.decimals().as_slice(), &[8]);
    assert!(reader.description().is_none());
}

#[test]
fn table_with_some_option() {
    let meta = metadata(Some(b"x"));
    // description = fixvec(1 byte) = 5 bytes, so total = 36 + 5 = 41 (0x29).
    assert_eq!(meta.as_slice().len(), 41);
    assert_eq!(&meta.as_slice()[..4], &[0x29, 0, 0, 0]);
    let reader = TokenMetadataReader::from_slice(meta.as_slice()).unwrap();
    assert_eq!(reader.description().to_opt().unwrap().raw_data(), b"x");
}

/// dynvec: <total size> <offset of every item> <items>.
#[test]
fn dynvec_has_offsets() {
    let one = metadata(None); // 36 bytes
    let vec = TokenMetadataVec::new_builder()
        .push(one.clone())
        .push(one)
        .build();
    // header = 4 + 2 * 4 = 12; total = 12 + 36 * 2 = 84 (0x54).
    assert_eq!(vec.as_slice().len(), 84);
    assert_eq!(
        hex(&vec.as_slice()[..12]),
        "54000000" /* total */.to_string() + "0c000000" /* offset 0 = 12 */ + "30000000" /* offset 1 = 48 */
    );
}

/// union: <item id: u32 LE> <item>. Ids follow declaration order.
#[test]
fn union_is_id_then_item() {
    let burn = Burn::new_builder().amount(uint128(5)).build();
    let action = TokenAction::new_builder().set(burn).build();
    assert_eq!(
        hex(action.as_slice()),
        "01000000".to_string() + "05000000000000000000000000000000"
    );

    let mint = Mint::new_builder()
        .to_lock_hash(byte32(0xaa))
        .amount(uint128(7))
        .build();
    let action = TokenAction::new_builder().set(mint).build();
    assert_eq!(&action.as_slice()[..4], &[0, 0, 0, 0]);
    assert_eq!(action.as_slice().len(), 4 + 48);
    match TokenActionReader::from_slice(action.as_slice())
        .unwrap()
        .to_enum()
    {
        TokenActionUnionReader::Mint(m) => assert_eq!(m.amount().as_slice()[0], 7),
        _ => panic!("expected Mint"),
    }
}

/// Molecule is canonical and strict: truncated or padded data is rejected, not
/// silently accepted, which is what a Script needs when it parses cell data.
#[test]
fn malformed_data_is_rejected() {
    let meta = metadata(None);
    let data = meta.as_slice();
    assert!(TokenMetadataReader::from_slice(&data[..data.len() - 1]).is_err());
    let mut padded = data.to_vec();
    padded.push(0);
    assert!(TokenMetadataReader::from_slice(&padded).is_err());
    // A wrong union id.
    let mut bad = TokenAction::new_builder()
        .set(Burn::default())
        .build()
        .as_slice()
        .to_vec();
    bad[0] = 9;
    assert!(TokenActionReader::from_slice(&bad).is_err());
}
