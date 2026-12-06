# Week 6 — Run book (tạo evidence)

Mục tiêu: chạy lại toàn bộ bài luyện tập tuần 6 để có screenshot và số liệu thật cho [report.md](report.md).
Mọi lệnh dưới đây đã được chạy thử trên máy này; số liệu trong báo cáo lấy từ lần chạy đó. **Nếu số của bạn khác (cycles, byte size, block, tên file), sửa lại report cho khớp ảnh chụp.**

Code mẫu đã có sẵn:

| Thư mục | Nội dung |
|---------|----------|
| [src/ckb-udt](src/ckb-udt/) | Workspace ckb-script-templates, contract `simple-udt` + 17 test |
| [src/ckb-molecule](src/ckb-molecule/) | Schema Molecule, code Rust/TS sinh ra, 8 + 8 test |

> [!IMPORTANT]
> Syllabus yêu cầu *tự viết lại* sUDT-like Type Script. Code trong `src/` là bản tham khảo (draft). Nên đọc kỹ [main.rs](src/ckb-udt/contracts/simple-udt/src/main.rs) và [test_simple_udt.rs](src/ckb-udt/tests/src/test_simple_udt.rs), tự gõ lại hoặc ít nhất tự giải thích được từng dòng (Bài 1 có bước "tự làm từ đầu" nếu bạn muốn). Mentor có thể hỏi.

## Checklist evidence

Lưu ảnh vào `week-6/imgs/` đúng tên (report đã link sẵn):

| # | Ảnh | Bài | Chụp cái gì |
|---|-----|-----|-------------|
| 1 | `tools-versions.png` | 0 | Phiên bản các tool |
| 2 | `udt-build.png` | 1 | `make build` + `ls -l build/release` |
| 3 | `udt-tests.png` | 1 | `make test` → `17 passed` |
| 4 | `udt-attacks.png` | 2 | Các dòng `rejected the transaction: ...` |
| 5 | `udt-mutation.png` | 2 | Test `FAILED` sau khi đổi `wrapping_add` |
| 6 | `udt-debugger.png` | 2 | `ckb-debugger` replay: `Run result: 13` |
| 7 | `mol-generate.png` | 3 | `make generate` + `ls` các file sinh ra |
| 8 | `mol-rust-tests.png` | 3 | `cargo test` → `8 passed` |
| 9 | `mol-ts-tests.png` | 3 | `node --test ts/` → `pass 8` |
| 10 | `mol-dump.png` | 3 | `cargo run --example dump` |
| 11 | `xudt-rpc.png` | 4 | Output 3 bước: tx token tuần 4, lock của input 0, so hash với owner hash (`MATCH`) |

Cuối cùng: commit + PR (mục 6).

---

## 0. Chuẩn bị môi trường (≈ 15 phút)

```bash
cd ~/Documents/CKBuilder/week-6/src

# Đã có từ tuần 5
cargo --version
rustup target list --installed          # cần riscv64imac-unknown-none-elf
ckb-debugger --version                  # 1.1.2; nếu thiếu: offckb install ckb-debugger
node --version                          # >= 18 (cho `node --test`)

# Mới ở tuần 6: trình biên dịch Molecule
cargo install moleculec --locked        # -> moleculec 0.9.2
moleculec --version

# moleculec-es (sinh TypeScript): binary Go, không có trên npm
curl -sL -o /tmp/moleculec-es.tar.gz \
  https://github.com/nervosnetwork/moleculec-es/releases/download/0.4.6/moleculec-es_0.4.6_linux_amd64.tar.gz
mkdir -p ~/.local/bin && tar xzf /tmp/moleculec-es.tar.gz -C ~/.local/bin moleculec-es
moleculec-es -h                         # phải in usage
```

Clang: `scripts/find_clang` (đã sửa so với template) chấp nhận clang ≥ 14. Nếu `make build` báo `Cannot find clang of version 14+!` hoặc `Clang compiler not found`, cài clang hoặc chỉ định tay:

```bash
export CLANG=/usr/lib/llvm-14/bin/clang     # đường dẫn tới clang trên máy bạn
```

📸 **Chụp `tools-versions.png`**: chạy một lệnh gộp rồi chụp.

```bash
cargo --version; moleculec --version; moleculec-es -h 2>&1 | head -1; ckb-debugger --version; node --version
```

Kết quả mong đợi: `cargo 1.98.1`, `Moleculec 0.9.2`, `ckb-debugger 1.1.2`, `node v26.13.0` (moleculec-es 0.4.6 không có `--version`, ghi version từ URL tải).

---

## Phần A — Học (≈ 3–4 giờ, làm trước khi chạy code)

Đọc theo thứ tự, ghi chú vào report mục *Key learnings* bằng lời của bạn.

1. [Example: Simple UDT](https://docs.nervos.org/docs/script/rust/rust-example-sudt-script) (trước đây là Class 3: UDT).
2. [RFC 0025 sUDT](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0025-simple-udt/0025-simple-udt.md) (ngắn, đọc hết) + [ckb-cli sUDT tutorial](https://github.com/nervosnetwork/ckb-cli/wiki/UDT-%28sudt%29-Operations-Tutorial).
3. [xUDT Script](https://docs.nervos.org/docs/ecosystem-scripts/xudt) + [RFC 0052](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0052-extensible-udt/0052-extensible-udt.md): đọc phần *xUDT args*, *flags*, *extension scripts*, *owner mode*.
4. [Molecule and serialization](https://docs.nervos.org/docs/serialization/serialization-molecule-in-ckb).
5. **Academy A4** (các bài về token): đọc lấy khái niệm, làm lại bằng CCC thay vì Lumos. Chụp màn hình tiến độ Academy nếu muốn, rồi xóa dòng `<!-- TODO -->` trong report.

**Tự kiểm tra** (trả lời được không nhìn tài liệu):

- Số dư của một địa chỉ nằm ở đâu? (không có bảng số dư)
- Owner mode là gì, ai chứng minh quyền owner, và tại sao check trên `Source::Input` chứ không phải `GroupInput`?
- Tại sao `sum(in) >= sum(out)` mà không phải `==`? Burn là gì?
- Mint transaction không có input token, Type Script có chạy không? (có, vì có output)
- sUDT khác xUDT ở đâu? Flags `0` nghĩa là gì?
- Vì sao Molecule không có field name trong byte? Table khác struct thế nào khi thêm field?

---

## Bài 1 — sUDT-like Type Script bằng Rust (≈ 1,5 giờ)

### 1.1 Build

```bash
cd ~/Documents/CKBuilder/week-6/src/ckb-udt
make build
ls -l build/release
```

Mong đợi: `build/release/simple-udt` 41,680 bytes; `simple-udt.debug` ≈ 19.9 MB.

📸 **`udt-build.png`**: `make build` (đoạn cuối `Finished release ...`, `Copying binary simple-udt`) + `ls -l build/release`.

### 1.2 Test

```bash
make test CARGO_ARGS="-- --nocapture --test-threads=1"
```

Mong đợi: `running 17 tests` ... `test result: ok. 17 passed`. Hai dòng cycles: `mint cycles: 22043`, `transfer cycles: 27535`.

📸 **`udt-tests.png`**: toàn bộ danh sách `test ... ok` và dòng `17 passed`. Nếu terminal ngắn, chụp 2 ảnh hoặc dùng `| grep -E "^test |test result|cycles"`.

### 1.3 (Tuỳ chọn) Tự làm từ đầu

Nếu muốn tự viết thay vì dùng code có sẵn:

```bash
mkdir -p ~/Documents/CKBuilder/week-6/src/my-udt && cd $_
cp -r ../ckb-udt/{Makefile,scripts,tests,.gitignore} .
# tạo Cargo.toml workspace (members: contracts/my-udt, tests), rồi:
make generate CRATE=my-udt
# viết contracts/my-udt/src/main.rs theo bảng luật trong contracts/simple-udt/README.md
```

Thứ tự gợi ý: (1) parse `args[0..32]`; (2) `parse_amount(&data)` (16 byte LE); (3) `sum_amount(Source::GroupInput|GroupOutput)`; (4) owner mode bằng `QueryIter::new(load_cell_lock_hash, Source::Input)`; (5) so sánh. Viết test valid trước, rồi attack.

### 1.4 Đọc code, nắm 5 điểm

| Điểm | Ở đâu | Câu hỏi tự hỏi |
|------|-------|----------------|
| Owner mode | `is_owner_mode` | Sao dùng `Source::Input`? |
| Group sources | `sum_amount(Source::GroupInput)` | Token A và B có cộng lẫn không? |
| `checked_add` | `sum_amount` | `u128::MAX + 2` thì sao? |
| Exit codes | `enum Error` | Sao bắt đầu từ 10? |
| Test dùng `always_success` lock | `Env::lock` | Test này kiểm tra cái gì, không kiểm tra cái gì? (chữ ký owner nằm ở Lock, không ở Type Script) |

---

## Bài 2 — Attack, mutation test, debugger (≈ 1 giờ)

### 2.1 Đọc kết quả attack

```bash
make test CARGO_ARGS="-- --nocapture --test-threads=1" 2>&1 | grep -E "^test |rejected the transaction"
```

Mong đợi các dòng:

| Test | Exit code |
|------|-----------|
| `test_unauthorised_mint_is_rejected` | `InsufficientInputAmount (13)` |
| `test_inflating_supply_is_rejected` | 13 |
| `test_inflating_supply_across_outputs_is_rejected` | 13 |
| `test_owner_lock_on_output_is_not_owner_mode` | 13 |
| `test_owner_of_one_token_cannot_mint_another` | 13 |
| `test_cannot_swap_one_token_into_another` | 13 |
| `test_amount_overflow_is_rejected` | `AmountOverflow (12)` |
| `test_cell_data_shorter_than_16_bytes_is_rejected` | `InvalidCellData (11)` |
| `test_args_shorter_than_32_bytes_is_rejected` | `InvalidArgsLength (10)` |

📸 **`udt-attacks.png`**: output của lệnh trên.

### 2.2 Mutation test: test có thật sự bắt lỗi không?

```bash
cp contracts/simple-udt/src/main.rs /tmp/main.rs.bak
sed -i 's/sum = sum.checked_add(amount).ok_or(Error::AmountOverflow)?;/sum = sum.wrapping_add(amount);/' contracts/simple-udt/src/main.rs
grep -n wrapping_add contracts/simple-udt/src/main.rs     # xác nhận đã đổi
make build && make test CARGO_ARGS="-- --test-threads=1" 2>&1 | grep -E "^test |test result|panicked"
```

Mong đợi: `test_amount_overflow_is_rejected ... FAILED`, `16 passed; 1 failed` (panic ở dòng `unwrap_err()` vì tx đã pass).

📸 **`udt-mutation.png`**: output trên (có thể chụp luôn dòng `grep -n wrapping_add`).

Khôi phục (**bắt buộc**):

```bash
cp /tmp/main.rs.bak contracts/simple-udt/src/main.rs
make build && make test CARGO_ARGS="-- --test-threads=1" 2>&1 | grep "test result"   # 17 passed
git diff --stat -- contracts/simple-udt/src/main.rs                                   # phải rỗng nếu đã commit
```

Thử thêm (tuỳ chọn, mỗi lần khôi phục lại): đổi `Source::Input` thành `Source::GroupInput` trong `is_owner_mode` → test nào fail? Đổi `>=` thành `==` → test nào fail?

### 2.3 Replay tx bị từ chối bằng `ckb-debugger`

```bash
make test CARGO_ARGS="-- test_unauthorised_mint_is_rejected --nocapture"   # in "Failed tx written to .../tests/failed_txs/0x....json"
ls tests/failed_txs
ckb-debugger -f tests/failed_txs/<file>.json -i 0 -t output -s type
```

Mong đợi:

```
Script log: simple-udt rejected the transaction: InsufficientInputAmount (13)
Run result: 13
All cycles: 25967(25.4K)
```

`-t output -s type -i 0` = Type Script group của output 0 (mint tạo output, không có input token). Thử `-t input -s lock` để thấy lock `always_success`.

📸 **`udt-debugger.png`**: lệnh `ckb-debugger` + 3 dòng kết quả. Đổi tên file thật trong cột Command của report.

---

## Bài 3 — Molecule schema → Rust + TypeScript (≈ 1,5 giờ)

```bash
cd ~/Documents/CKBuilder/week-6/src/ckb-molecule
cat schema/token.mol
```

### 3.1 Sinh code

```bash
make generate
ls -l rust/src/generated.rs schema/token.json ts/token.js ts/token.d.ts
```

📸 **`mol-generate.png`**: output `make generate` + `ls -l`.

Nếu `moleculec-es: command not found`: kiểm tra `~/.local/bin` có trong `PATH`.

### 3.2 Test Rust

```bash
cargo test --manifest-path rust/Cargo.toml
```

Mong đợi: `running 8 tests` ... `8 passed`.

📸 **`mol-rust-tests.png`**.

### 3.3 Test TypeScript (cùng hex với Rust)

```bash
node --test ts/
```

Mong đợi: `pass 8`, `fail 0`.

📸 **`mol-ts-tests.png`**.

### 3.4 Dump byte layout

```bash
cargo run -q --example dump --manifest-path rust/Cargo.toml
```

Mong đợi, đối chiếu với tính tay:

```
fixvec  Bytes("Demo")        = 0400000044656d6f
option  None                  = ""
option  Some("hi")            = 020000006869
table   TokenMetadata         = 24000000140000001c00000023000000240000000400000044656d6f03000000444d4f08
          total size          = 24000000
          offsets             = 14000000 1c000000 23000000 24000000
          fields              = 0400000044656d6f03000000444d4f08
union   Burn(amount = 0)      = 01000000 00000000000000000000000000000000
```

Tính tay `TokenMetadata`: header = 4 + 4 × 4 = 20; `name` 8 byte, `symbol` 7, `decimals` 1, `description` 0 → offsets 20, 28, 35, 36; total 36 = `0x24`.

📸 **`mol-dump.png`**.

### 3.5 Bài tập thêm (tự làm, rất nên làm một vòng)

1. Thêm field `url: BytesOpt` vào cuối `TokenMetadata`, `make generate`, chạy `dump`. Offset và total đổi thế nào? Các test hex nào fail? (Gợi ý: đó là lý do hex trong test bị "đóng băng".)
2. Đổi thứ tự hai field `name`/`symbol` → bytes thay đổi, hash đổi. Vì sao Molecule không có field tag?
3. Đọc `generated.rs` chỗ `TokenMetadataReader::verify`: nó kiểm tra những gì? (offset tăng dần, size khớp, không dư byte).
4. Trên TypeScript, sai kiểu `decimals` (truyền `ArrayBuffer` thay vì `number`) → xem kết quả (byte `00`). Đây là quirk của `moleculec-es`, đã ghi trong report.

---

## Bài 4 — Đọc một xUDT thật trên testnet (≈ 20 phút)

Dùng tx phát hành token ở tuần 4 (hash có trong [week-4/report.md](../week-4/report.md)).

`get_transaction` chỉ trả OutPoint của input, **không** trả lock của input. Muốn chứng minh "owner mode" phải làm thêm hai bước: lấy lock của cell bị tiêu (output 1 của tx Store Data `0xe0a222e4…`), rồi băm lock đó và so với owner hash trong `args` của Type Script. Ba bước gộp vào một lần chạy để chụp **một** ảnh (≈ 31 dòng):

```bash
RPC=https://testnet.ckb.dev/
call() { curl -s -H 'content-type: application/json' -d "{\"id\":1,\"jsonrpc\":\"2.0\",\"method\":\"get_transaction\",\"params\":[\"$1\"]}" $RPC; }
TX=0xb489ba7a6798657e5500d049b8723fda496176829289e87f7a4e2e2a72ea10cf

echo "== 1. issue tx (Week 4) =="
ISSUE=$(call $TX)
echo "$ISSUE" | jq '.result | {status: .tx_status.status, block: .tx_status.block_number, cycles, inputs: .transaction.inputs, type0: .transaction.outputs[0].type, data0: .transaction.outputs_data[0]}'

echo "== 2. lock of input 0 (output 1 of the Store Data tx) =="
LOCK=$(call 0xe0a222e48b93cac4c9d2e5c2a9d0af67400037684353edd6ca37b2d5c5063bdf | jq '.result.transaction.outputs[1].lock'); echo "$LOCK"

echo "== 3. lock hash vs owner hash, amount =="
OWNER=0x$(echo "$ISSUE" | jq -r '.result.transaction.outputs[0].type.args[2:66]')
DATA0=$(echo "$ISSUE" | jq -r '.result.transaction.outputs_data[0]')
echo "$LOCK" | OWNER=$OWNER DATA0=$DATA0 python3 -I -c '
import json, sys, os, hashlib
l = json.load(sys.stdin)
code, args = bytes.fromhex(l["code_hash"][2:]), bytes.fromhex(l["args"][2:])
body = code + bytes([{"data": 0, "type": 1, "data1": 2, "data2": 4}[l["hash_type"]]]) + len(args).to_bytes(4, "little") + args
head = (16 + len(body)).to_bytes(4, "little") + b"".join(o.to_bytes(4, "little") for o in (16, 48, 49))
h = "0x" + hashlib.blake2b(head + body, digest_size=32, person=b"ckb-default-hash").hexdigest()
print("lock hash of input 0 :", h)
print("owner hash (args[:32]):", os.environ["OWNER"], "->", "MATCH" if h == os.environ["OWNER"] else "DIFFERENT")
print("amount (data0, u128 LE):", int.from_bytes(bytes.fromhex(os.environ["DATA0"][2:34]), "little"))'
```

Bước 3 tự tính blake2b-256 (personalization `ckb-default-hash`) của Script đã serialize bằng Molecule: header `total + 3 offset` = 16 byte, rồi `code_hash` (32) + `hash_type` (1) + `args` (4 byte độ dài + dữ liệu). Chính là bài Molecule của tuần này.

Mong đợi (đã chạy thử ngày 2026-12-06, số của bạn phải giống vì đây là tx cố định trên testnet):

| Dòng | Giá trị | Ý nghĩa |
|------|---------|---------|
| `status`, `block` | `committed`, `0x16135cc` (23,147,980) | tx đã vào block |
| `cycles` | `0x198181` = 1,671,553 | gồm xUDT + secp256k1 |
| `inputs[0]` | `0xe0a222e4…:1`, `since` `0x0` | output 1 (change) của tx Store Data; không có input token nào |
| `type0.args` | `0xac89248b…5d762700000000` | owner lock hash (32) + flags `00000000` (4) |
| `type0.code_hash`, `hash_type` | `0x25c29dc3…0975bb`, `type` | xUDT Script |
| `data0` | `0xe8030000000000000000000000000000` | 16 byte LE = 1000 |
| bước 2: lock | `code_hash` `0x9bd7e06f…cce8`, `hash_type` `type`, `args` `0x547b5c1c…f937` | lock secp256k1 mặc định của tài khoản testnet |
| bước 3 | `lock hash …0xac89248b…7627 -> MATCH`, `amount … 1000` | hash của lock input = owner hash → **owner mode** |

> [!NOTE]
> Lần chụp đầu bị cắt giữa `outputs[1]`, mất `outputs_data` và `tx_status`. Lần này phóng to cửa sổ terminal (≥ 40 dòng) trước khi chạy, rồi kiểm tra ảnh có dòng `MATCH` ở cuối.

📸 **`xudt-rpc.png`**: toàn bộ output của khối lệnh trên, từ `== 1. ...` đến dòng `amount`. Ghi đè ảnh cũ.

> [!TIP]
> Bonus: mở tx trên [pudge.explorer.nervos.org](https://pudge.explorer.nervos.org/) và đối chiếu cùng các trường.

---

## 5. Hoàn thiện report

1. Mở [report.md](report.md): kiểm tra mọi số trong *Evidence* khớp ảnh của bạn (build size, cycles, block, tên file `failed_txs`).
2. Xoá dòng `<!-- TODO -->` ở *Academy* sau khi sửa đúng bài đã làm.
3. Đọc lại *Key learnings*: viết lại câu nào bạn không giải thích được bằng lời của mình.
4. Nếu bạn làm thêm bài tập 3.5 hoặc mutation khác, thêm 1–2 dòng vào *Evidence*.
## 6. Commit

```bash
cd ~/Documents/CKBuilder
git checkout -b week-6
git status --short            # kỳ vọng: week-6/ (report, runbook, imgs, src); KHÔNG có target/, build/, failed_txs/
git add week-6
git commit -m "Week 6"
git push -u origin week-6     # rồi mở PR "Week 6 (#N)" như các tuần trước
```

`.gitignore` đã loại `target/`, `build/`, `tests/failed_txs/`, `Cargo.lock` (ckb-udt) và `rust/target` (ckb-molecule). Nếu `git status` hiện các thư mục đó, dừng lại kiểm tra.

## Xử lý sự cố

| Lỗi | Cách xử lý |
|-----|-----------|
| `Cannot find clang of version 14+!` | cài clang (`sudo apt install clang llvm`) hoặc `export CLANG=<đường dẫn clang>` |
| `failed to run custom build command for ckb-std` | clang chưa có / sai đường dẫn (xem trên) |
| `Binary "build/release/simple-udt" is missing!` | chưa `make build`; test đọc binary từ `build/release` |
| Test pass nhưng cycles khác báo cáo | bình thường nếu khác phiên bản `ckb-std`/clang; ghi số của bạn |
| `moleculec`-generated Rust không compile (`ref` binding modifier) | dùng `edition = "2021"` trong `rust/Cargo.toml` |
| `ckb-debugger: not found` | `offckb install ckb-debugger`, mở lại terminal |
| `node --test ts/` không thấy test | cần Node ≥ 18; file test là `ts/token.test.mjs` |
| `moleculec-es: Exec format error` | tải đúng kiến trúc (`linux_amd64` / `linux_arm64` / `darwin_*`) |
