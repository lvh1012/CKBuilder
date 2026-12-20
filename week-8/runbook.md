# Runbook Week 8 — tạo evidence (tiếng Việt)

Mục tiêu: chạy lần lượt các bước dưới đây, chụp ảnh vào `week-8/imgs/` đúng tên file, rồi nhờ Claude "hoàn thiện phần Evidence" trong [report.md](report.md). Tên ảnh khớp với các `TODO(screenshot: …)` trong report.

Thời gian ước tính: ~1.5 giờ (cài đặt ~5 phút, mỗi giao dịch testnet ~30–60 giây). Runbook chỉ chạy trên testnet; chỉ những bước có tên ảnh `→ xxx.png` mới cần chụp.

> **Số liệu "dry run"** trong runbook (byte, capacity, offset, mã lỗi) là kết quả tôi chạy thử trên devnet cô lập và trên máy này; byte, capacity và mã lỗi là **tất định** nên testnet phải ra giống. Cycles, block, tx hash, Spore ID thì **luôn lấy từ ảnh của bạn**, không lấy từ runbook.

## 0. Chuẩn bị

1. Bạn đang ở branch `week-8` (kiểm tra: `git branch --show-current`). Bạn tự commit như các tuần trước.
2. **Số dư testnet cần ≥ ~3,000 CKB.** Spore khoá capacity bằng đúng kích thước cell (1 CKB mỗi byte), không đốt; melt thì lấy lại:

   | Khoản | CKB |
   |-------|-----|
   | DOB của tutorial (SVG 773 byte → data 810 byte, + 1 CKB margin) | 937 |
   | Cluster (CCC) | ~150 |
   | Spore trong cluster (data 846 byte) | 972 |
   | Spore dùng để melt (936) | 936, **lấy lại** khi melt |
   | Phí | < 1 |

   Tài khoản testnet 99,000+ CKB của Week 3/4 là đủ.
3. **Private key testnet**: key bạn dùng ở Week 4 (nằm trong `week-4/.env`). Mở file bằng editor và copy giá trị `0x…` (64 ký tự hex). **Đừng `cat` ra màn hình, đừng chụp, đừng dán vào chat.** Dùng nó ở hai chỗ: dán vào ô password của trang tutorial (Phần A) và ghi vào `.privkey` (Phần B).
4. Ảnh chụp cả trang: thu nhỏ trình duyệt (Ctrl+`-`) để thấy hết trên một ảnh. Ô key là dạng password nên không lộ key.
5. Ký hiệu `<…>` là giá trị bạn lấy từ kết quả bước trước. **Ghi lại** các giá trị in đậm: `TX_DOB`, `SPORE_DOB`, `CLUSTER_ID`, `SPORE_CL`, `SPORE_X`.

---

## Phần A — Tutorial #4: Create DOB (Spore SDK)

### A1. Cài đặt và chạy test (không cần ảnh)

```bash
cd ~/Documents/CKBuilder/week-8/src/create-dob
npm install
npm test && npm run lint
```

Phải thấy: 11 test `✔` (`ℹ pass 11`, `ℹ fail 0`), rồi `tsc --noEmit` không in lỗi. `npm` có thể in cảnh báo `install-scripts` (parcel/swc/lmdb/secp256k1): bình thường. (`npm test` là test upstream của bước đồng bộ script devnet; không gọi mạng.)

### A2. Tutorial trên testnet: mint → `dob-testnet-ui.png`

```bash
cd ~/Documents/CKBuilder/week-8/src/create-dob
npm run start:testnet        # mở http://localhost:1234
```

Trong trang: ô **Private Key (testnet only…)** là dạng password, **dán** key testnet vào (dán một lần, đừng gõ từng ký tự). Chờ `CKB Address: ckt1qzda…` và `Total capacity: … CKB` hiện ra. **Choose File** → `assets/week8-dob.svg`, bấm **Create DOB**.

Ảnh phải thấy: `Network: testnet`, địa chỉ, `File Size: 773 bytes`, `tx Hash` (**TX_DOB**), `Spore ID` (**SPORE_DOB**) và link **Open on the Explorer**. Không có key nào hiện trên màn hình.

### A3. Tutorial trên testnet: hiển thị lại nội dung → `dob-testnet-render.png`

Mở link Explorer của `TX_DOB` ở tab khác, chờ **Committed** (30–90 giây). Quay lại trang, bấm **Check Spore Content**.

Ảnh phải thấy: `contentType: image/svg+xml`, `content: 773 bytes, no cluster` và ảnh SVG (khung xanh, "CKBuilder W8") đọc từ dữ liệu cell.

### A4. Explorer: cell DOB → `explorer-dob.png`

Mở `https://pudge.explorer.nervos.org/transaction/<TX_DOB>`, mở rộng **Output #0** để thấy Type Script và data.

Phải thấy (dry run, tất định): capacity **937 CKB**; Type Script `hash_type` `data1`, `args` = **SPORE_DOB**; data **810 byte**. Ghi lại `code_hash` của Type Script: theo config của Spore SDK nó là bản **V2 preview** `0x5e063b4c…`; **nếu bạn thấy giá trị khác, báo lại, report phải ghi đúng điều ảnh cho thấy**. Ghi thêm block, cycles, phí.

### A5. Đọc cell thô bằng RPC → `dob-rpc-raw.png`

```bash
TX=<TX_DOB>
curl -s -H 'content-type: application/json' \
  -d "{\"id\":1,\"jsonrpc\":\"2.0\",\"method\":\"get_live_cell\",\"params\":[{\"tx_hash\":\"$TX\",\"index\":\"0x0\"},true]}" \
  https://testnet.ckb.dev/ \
  | jq '.result.cell | {capacity: .output.capacity, type: .output.type, data_bytes: ((.data.content|length-2)/2), data_head: (.data.content[0:98])}'
echo $(( <capacity hex ở trên> / 100000000 ))      # đổi shannon sang CKB
```

Phải thấy: `capacity` `0x15d0f48900` (→ `937`), `data_bytes` `810`, `data_head` = `0x2a030000 10000000 21000000 2a030000 0d000000 696d6167652f7376672b786d6c …` (viết liền, không dấu cách): tổng kích thước `0x32a` = 810, các offset `0x10`, `0x21`, `0x32a`, rồi 13 byte `image/svg+xml`. Đây chính là layout Molecule của Week 6.

---

## Phần B — CCC thay Lumos (`src/spore-ccc`)

### B1. Cài đặt, test, lint, số dư (không cần ảnh)

```bash
cd ~/Documents/CKBuilder/week-8/src/spore-ccc
npm install
read -rsp "Testnet private key (0x…): " K; printf '%s' "$K" > .privkey; chmod 600 .privkey; unset K; echo
git check-ignore -v .privkey          # phải in ra dòng luật của .gitignore (file bị bỏ qua)
export NETWORK=testnet                # giữ nguyên terminal này cho cả Phần B
npm test && npm run lint && npm run spore -- ckb
```

Phải thấy: 4 test `✔` (`ℹ pass 4`), `tsc` không lỗi, rồi `network : testnet`, địa chỉ `ckt1qzda…5cmp`, `CKB : <số dư>` (≥ 3,000).

### B2. Giải mã DOB của tutorial bằng tay → `ccc-show-tutorial.png`

```bash
npm run spore -- show <SPORE_DOB>
```

Phải thấy (dry run, tất định): `capacity : 937 CKB = occupied 936 (8 capacity + 53 lock + 65 type + 810 data) + margin 1 CKB`; `total_size = 810 (0x32a), offsets = [16, 33, 810]`; `content_type = "image/svg+xml"`; `content = 773 bytes`; `cluster_id = None (0 bytes: offset 810 == total_size 810)`; `CCC codec … MATCH`; `Spore ID check … MATCH`. Dòng `build:` cho biết bản Spore (kỳ vọng `Spore V2 preview (what the official tutorial mints)`).

Nếu báo `spore … not found`: indexer chậm hơn node một vài block, chờ ~30 giây rồi chạy lại.

### B3. Có những bản Spore nào, CCC thấy bản nào → `spore-builds.png`, `ccc-list.png`

```bash
for e in "V1:0xbbad126377d45f90a8ee120da988a2d7332c78ba8fd679aab478a19d6c133494" \
         "V2:0x685a60219309029d01310311dba953d67029170ca4848a4ff638e57002130a0d" \
         "V2-preview:0x5e063b4c0e7abeaa6a428df3b693521a3050934cf3b0ae97a800d1bc31449398"; do
  n=${e%%:*}; h=${e#*:}
  cap=$(curl -s -H 'content-type: application/json' -d "{\"id\":1,\"jsonrpc\":\"2.0\",\"method\":\"get_cells_capacity\",\"params\":[{\"script\":{\"code_hash\":\"$h\",\"hash_type\":\"data1\",\"args\":\"0x\"},\"script_type\":\"type\",\"script_search_mode\":\"prefix\"}]}" https://testnet.ckb.dev/indexer | jq -r .result.capacity)
  printf '%-11s %s  %s CKB in live cells\n' "$n" "$h" "$(( cap / 100000000 ))"
done
```

→ `spore-builds.png`: ba dòng, mỗi bản có hàng triệu CKB trong cell còn sống (dry run: V1 ~10.6M, V2 ~16.6M, V2-preview ~16.4M; số của bạn sẽ khác chút).

```bash
npm run spore -- list
```

→ `ccc-list.png`: DOB của tutorial nằm ở dòng **`Spore V2 preview …: 1 spore(s)`** và **không** nằm ở dòng `Spore V2` (nếu bạn thấy khác, đó là điều report phải ghi).

### B4. Tạo cluster (không cần ảnh)

```bash
npm run spore -- cluster "Week 8" "my first cluster"
```

Phải thấy `cluster id: 0x…` (**CLUSTER_ID**), `tx hash`, `status : committed in block …, cycles …`. Chỉ cần ghi lại CLUSTER_ID; nó sẽ hiện lại trong ảnh của B5.

### B5. Mint vào cluster → `ccc-mint-clustered.png`, `explorer-mint-clustered.png`

```bash
npm run spore -- mint ../create-dob/assets/week8-dob.svg --cluster <CLUSTER_ID>
```

→ `ccc-mint-clustered.png`: `minting 773 bytes as image/svg+xml in cluster 0x…`, `spore id:` (**SPORE_CL**), `tx hash:`, `status : committed …`.

→ `explorer-mint-clustered.png`: mở tx trên Explorer, mở rộng input/output. Phải thấy cell **cluster** vừa là input vừa là output (không đổi), và output Spore có capacity **972 CKB** (8 + 53 + 65 + 846 byte data, không có margin).

### B6. Giải mã Spore trong cluster → `ccc-show-clustered.png`

```bash
npm run spore -- show <SPORE_CL>
```

Phải thấy: `build: Spore V2`; capacity `972 CKB = occupied 972 (… + 846 data) + margin 0 CKB`; `total_size = 846 (0x34e), offsets = [16, 33, 810]`; `cluster_id = 0x… (36 bytes)` bằng **CLUSTER_ID**; hai dòng `MATCH`.

### B7. Tấn công: sửa nội dung → `ccc-tamper.png`

```bash
npm run spore -- tamper <SPORE_CL>
```

Phải thấy: `output #0: last byte of the content flipped (data 846 bytes)`, rồi `rejected by the node, as expected:` với `TransactionFailedToVerify … source: Inputs[0].Type … see error code 61`. Không có giao dịch nào được gửi lên chain (node từ chối khi verify). Nếu in `UNEXPECTED: the tampered transaction was accepted`: **dừng lại và báo ngay**.

### B8. Melt lấy lại CKB → `ccc-melt.png`, `explorer-melt.png`

```bash
npm run spore -- mint ../create-dob/assets/week8-dob.svg          # ghi lại spore id: SPORE_X
npm run spore -- melt <SPORE_X>
```

→ `ccc-melt.png`: cả hai lệnh: `spore id: … (SPORE_X)`, rồi `melt`: `status : committed …` và `balance : <trước> -> <sau> CKB (+935.999…)`. Số tăng = 936 CKB (capacity của cell) trừ phí; lệnh tự chờ indexer cập nhật tới ~60 giây.

→ `explorer-melt.png`: tx của `melt`: Spore là **input**, **không** có output Spore nào; capacity 936 CKB nằm trong output về ví bạn.

---

## Checklist ảnh (`week-8/imgs/`)

| Ảnh | Bước | Bắt buộc |
|-----|------|----------|
| `dob-testnet-ui.png` | A2 | ✔ |
| `dob-testnet-render.png` | A3 | ✔ |
| `explorer-dob.png` | A4 | ✔ |
| `dob-rpc-raw.png` | A5 | ✔ |
| `ccc-show-tutorial.png` | B2 | stretch |
| `spore-builds.png`, `ccc-list.png` | B3 | stretch |
| `ccc-mint-clustered.png`, `explorer-mint-clustered.png` | B5 | stretch |
| `ccc-show-clustered.png` | B6 | stretch |
| `ccc-tamper.png` | B7 | stretch |
| `ccc-melt.png`, `explorer-melt.png` | B8 | stretch |

Core (tối thiểu cho yêu cầu của tuần: DOB trên testnet) là Phần A; Phần B là stretch nhưng nó là chỗ các Key learning 1–8 trong report được kiểm chứng. Ảnh nào thiếu, report sẽ giữ `TODO(screenshot: …)` thay vì link tới file không có.

## Xử lý sự cố

- **`npm run start:testnet` báo cổng 1234 đang dùng**: một tiến trình `npm start` / `npm run start:testnet` chạy trước đó còn mở; Ctrl+C ở terminal đó.
- **Ô key trên trang không nhận**: dán nguyên chuỗi `0x` + 64 hex (không khoảng trắng). Trang chỉ nhận key đầy đủ, không báo lỗi khi đang gõ dở.
- **`Create DOB` mờ (disabled)**: chưa chọn file, hoặc số dư của key bằng 0 (sai network/sai key).
- **`Insufficient capacity` / lỗi thiếu CKB**: xem bảng ở mục 0; DOB 937 CKB, Spore trong cluster 972 CKB.
- **Testnet RPC chậm/timeout**: đặt `CKB_RPC_URL=https://testnet.ckb.dev` (mặc định của CCC đã là node công cộng) rồi chạy lại; tx đã gửi thì đừng gửi lại, hãy tra tx hash trên Explorer.
- **`show` báo không tìm thấy Spore ngay sau khi mint**: indexer chậm hơn node, chờ ~30 giây.
- **`Verification failed … error code …` ở lệnh khác `tamper`**: tra mã ở bảng lỗi của contract ([error.rs](https://github.com/sporeprotocol/spore-contract/blob/master/lib/errors/src/error.rs): 60 `BoundaryEncoding`, 61 `ModifySporePermanentField`, 62 `InvalidSporeData`, 63 `InvalidSporeID`, 64 `InvalidContentType`, 65 `DestroyImmortalNFT`, 66 `EmptyContent`, 67 `ConflictCreation`, 68 `MultipleSpend`) và gửi cho tôi kèm ảnh.
