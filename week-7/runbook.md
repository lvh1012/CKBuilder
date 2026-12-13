# Runbook Week 7 — tạo evidence (tiếng Việt)

Mục tiêu: chạy lần lượt các bước dưới đây, chụp ảnh vào `week-7/imgs/` đúng tên file, rồi nhờ Claude "hoàn thiện phần Evidence" trong [report.md](report.md). Tên ảnh khớp với các `TODO(screenshot: …)` trong report.

Thời gian ước tính: ~2.5–3 giờ (build ~2 phút, mỗi giao dịch testnet ~30–60 giây). Phần claim Nervos DAO (phase 2) phải chờ ~30 ngày, không nằm trong tuần này.

> **Số liệu "dry run"** trong runbook (cycles, kích thước file…) là kết quả tôi chạy thử trên devnet cô lập và trên máy này. Số trên testnet của bạn có thể lệch nhẹ: luôn lấy số **từ ảnh của bạn**, không lấy từ runbook.

## 0. Chuẩn bị

1. Tạo branch (bạn tự commit như các tuần trước):
   ```bash
   cd ~/Documents/CKBuilder
   git switch -c week-7
   ```
2. **Số dư testnet cần ≥ ~43,500 CKB.** Cell chứa code của `simple-udt` khoá đúng bằng kích thước của nó:

   | Khoản | CKB |
   |-------|-----|
   | Code cell v1 (41,680 byte code + 126 byte lock/Type ID) | 41,806 |
   | Upgrade lên v2 (thêm 456 byte, cell cũ được tái sử dụng) | +456 |
   | 3 cell token (mỗi cell 142 CKB) | ~430 |
   | DAO deposit | 200 |
   | Phí | < 1 |

   Số CKB này **bị khoá**, không bị đốt; sau này có thể lấy lại bằng cách tiêu (destroy) code cell. Đừng làm việc đó trước khi report xong.
   Nếu thiếu: dùng tài khoản testnet 100,000 CKB của Week 3, hoặc xin thêm ở https://faucet.nervos.org/ (có giới hạn theo ngày).
3. **Private key testnet**: dùng key bạn đã dùng ở Week 4 (nằm trong `week-4/.env`). Mở file bằng editor và copy giá trị `0x…` (64 ký tự hex). **Đừng `cat` ra màn hình, đừng chụp, đừng dán vào chat.**
   ```bash
   cd ~/Documents/CKBuilder/week-7/src/udt-e2e
   read -rsp "Testnet private key (0x…): " K; printf '%s' "$K" > .privkey; chmod 600 .privkey; unset K; echo
   git check-ignore -v .privkey          # phải in ra dòng luật của .gitignore (file bị bỏ qua)
   ```
4. Mọi lệnh bên dưới chạy từ thư mục ghi ở đầu mỗi bước. Ký hiệu `<…>` là giá trị bạn lấy từ kết quả bước trước.

---

## Phần A — Local, không cần testnet (4 ảnh)

### A1. Phiên bản công cụ → `tools-versions.png`

```bash
cd ~/Documents/CKBuilder/week-7/src/udt-e2e
npm install
ckb-debugger --version; offckb --version; node --version; npm ls @ckb-ccc/core
```

Phải thấy: `ckb-debugger 1.1.2`, `0.4.13`, `v26.13.0`, `@ckb-ccc/core@1.25.0`. (`npm` có thể in cảnh báo `install-scripts` về esbuild/lmdb/parcel/swc: bình thường, không ảnh hưởng.)

### A2. Build và test v2 → `v2-build-test.png`

```bash
cd ~/Documents/CKBuilder/week-7/src/ckb-udt-v2
export CLANG=clang PATH=/usr/lib/llvm-14/bin:$PATH      # clang 14, xem ghi chú toolchain ở Week 5
make build
ls -l build/release
make test CARGO_ARGS="-- --nocapture --test-threads=1" 2>&1 | grep -E "^running|^test |cycles|test result"
```

Phải thấy trong **một** ảnh: `simple-udt` **42136** byte (v1 là 41680), `running 17 tests`, 17 dòng `test test_simple_udt::…` (kèm log `[contract debug]`, trong đó có các dòng `simple-udt v2: …`), `mint cycles: 27794`, `transfer cycles: 34762`, `test result: ok. 17 passed; 0 failed`. (Week 6: 22043 và 27535. Chênh +5,751 / +7,227 là chi phí của 2 dòng `debug!` thêm vào.)

### A3. Phiên debug với `ckb-debugger` → `dbg-replay.png`, `dbg-flame.png`

Cần `week-6/src/ckb-udt/build/release/simple-udt(.debug)` và `week-6/src/ckb-udt/tests/failed_txs/*.json` (đã có trên máy; nếu thiếu: `make build && make test` trong `week-6/src/ckb-udt`).

```bash
cd ~/Documents/CKBuilder/week-7/src/debug
mkdir -p out
./debug.sh > out/session.txt 2>&1
sed -n '1,/== 5/p' out/session.txt | sed 's/\x1b\[[0-9;]*m//g'      # → dbg-replay.png (bước 1–4)
sed -n '/== 5/,/== 6/p' out/session.txt | sed 's/\x1b\[[0-9;]*m//g' # → dbg-flame.png (bước 5)
```

- `dbg-replay.png` phải thấy (số dry run): bước 1 `InsufficientInputAmount (13)`, `Run result: 13`, `All cycles: 27173`; bước 2 (`--bin` = v2) thêm dòng `Script log: simple-udt v2: normal mode, in = 0x3e8, out = 0x3e9`, `34400`; bước 3 `in = 0x0, out = 0x3e8`, `33074`; bước 4 hai dòng `27173` và `34400`.
- `dbg-flame.png` phải thấy: `total instruction cycles … 17262`, `load_script` ~35%, `sum_amount` ~26%, allocator ~25%, `fmt::format_inner` ~11%.

Nếu muốn thử thêm (không bắt buộc): `ckb-debugger -f <tx.json> --script output.0.type --mode full --enable-steplog --steplog-output out/step.log` (hàng chục nghìn dòng, từng lệnh RISC-V). Để vẽ SVG flame graph thật: `cargo install inferno` rồi `inferno-flamegraph < out/overflow.folded > out/flame.svg` (tuỳ chọn, tôi chưa cài giúp bạn).

### A4. Unit test và lint của project CCC → gộp vào `e2e-setup.png` ở bước B1

---

## Phần B — Testnet

### B1. Test, lint, số dư → `e2e-setup.png`

```bash
cd ~/Documents/CKBuilder/week-7/src/udt-e2e
npm test && npm run lint && NETWORK=testnet npm run udt -- ckb
```

Phải thấy: 4 test pass (`✔` ×4), `tsc` không lỗi (không in gì), rồi `network : testnet`, địa chỉ `ckt1…`, `CKB : <số dư>` (≥ 43,500).

### B2. Deploy v1 với Type ID → `deploy-v1.png`

```bash
cd ~/Documents/CKBuilder/week-7/src/udt-e2e
ls -l ../../../week-6/src/ckb-udt/build/release/simple-udt        # 41680 byte
offckb deploy --network testnet --type-id \
  --target ../../../week-6/src/ckb-udt/build/release/simple-udt \
  --output ./deployment --privkey-file ./.privkey
```

Trả lời `Y` khi được hỏi (hoặc thêm `-y`). Chờ `tx committed.` (30–90 giây). Sau đó:

```bash
find deployment -type f | sort
jq -c '.testnet' deployment/scripts.json
```

Ảnh phải thấy: `Type ID: enabled (upgradable)`, `contract simple-udt deployed, tx hash: 0x…` (**ghi lại tx hash này: DEPLOY_V1**), `tx committed.`, 3 file (`deployment.toml`, `migrations/….json`, `scripts.json`) và `codeHash` + `hashType: type` + `cellDeps` của `simple-udt` trong `scripts.json`.

> Nếu báo thiếu capacity: xem bảng ở mục 0. Nếu OffCKB hỏi/lỗi về TTY: thêm `-y`.

### B3. Explorer: giao dịch deploy → `explorer-deploy-v1.png`

Mở `https://pudge.explorer.nervos.org/transaction/<DEPLOY_V1>`. Mở rộng **Output #0** để thấy cả phần Type Script và Data. Phải thấy: Type Script `code_hash` `0x00000000…545950455f4944`, `hash_type` `type`, `args` (**ghi lại: TYPE_ID_ARGS**); capacity ≈ 41,806 CKB; data 41,680 byte; block, cycles (dry run: 2,657,863 trên devnet; testnet sẽ khác).

### B4. `codeHash` là hash của Type ID, không phải hash của binary → `type-id-check-v1.png`

```bash
cd ~/Documents/CKBuilder/week-7/src/udt-e2e
NETWORK=testnet npm run udt -- show
```

Phải thấy `Type ID check : MATCH (…)` và **`deployed codeHash` = `hash of that type`**, còn `hash of the binary` là giá trị khác. Ghi lại `deployed codeHash` (**CODE_HASH**), `hash of the binary` v1 (**DATA_HASH_V1**) và `token type hash` (**TOKEN_HASH**).

### B5. Trang CCC: mint → `ui-mint.png`, `explorer-mint.png`

```bash
cd ~/Documents/CKBuilder/week-7/src/udt-e2e
npm run start:testnet        # mở http://localhost:1234
```

Trong trang: dán private key vào ô **Private key** (ô dạng password, không lộ key trên ảnh), chờ địa chỉ/số dư hiện ra, để `1000` và bấm **Mint**. Chờ `Status: committed`.

- `ui-mint.png`: thu nhỏ trình duyệt (Ctrl+`-`) để thấy một ảnh: khối *Deployed Script*, địa chỉ, *Token Type Script hash* (= TOKEN_HASH), *Token balance … 1000 in 1 cell*, và khối *Last transaction* (tx hash **MINT_V1**, `committed`, block, cycles).
- `explorer-mint.png`: mở `https://pudge.explorer.nervos.org/transaction/<MINT_V1>`; phải thấy output #0 có Type Script `code_hash` = CODE_HASH, `hash_type` `type`, `args` = owner lock hash, và data `0xe8030000000000000000000000000000`.

### B6. Trang CCC: transfer → `ui-transfer.png`, `explorer-transfer.png`

Trong trang: ô **To address** = địa chỉ người nhận của Week 3:
`ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqf3wjf4602xe36ns88unasrls70y8uvszgj7tfrc`, số lượng `300`, bấm **Transfer**.

- `ui-transfer.png`: *Token balance* = **700**, *Last transaction* (tx hash **TRANSFER_V1**, cycles).
- `explorer-transfer.png`: mở tx trên Explorer; phải thấy 2 output token (300 cho người nhận, 700 trả về địa chỉ của bạn, cùng Type Script) và 1 output CKB (tiền thối). Script không tự tạo output thối: **code của mình** tạo nó, nếu quên thì phần dư bị đốt (owner mode không kiểm gì, normal mode chỉ kiểm `in ≥ out`).

### B7. Debug giao dịch testnet bằng ckb-debugger (v1) → `offckb-debug-v1.png`

```bash
cd ~/Documents/CKBuilder/week-7/src/udt-e2e
offckb debug --network testnet --tx-hash <MINT_V1> --single-script "output[0].type"
```

Phải thấy: `Run result: 0` và `All cycles: …` (dry run trên devnet: 19,936, **không** có dòng `Script log`). Ghi lại số cycles (**CYC_V1**).

### B8. Upgrade lên v2 → `deploy-v2.png`, `explorer-upgrade.png`, `type-id-check-v2.png`

```bash
cd ~/Documents/CKBuilder/week-7/src/udt-e2e
ls -l ../ckb-udt-v2/build/release/simple-udt                  # 42136 byte (build ở A2)
offckb deploy --network testnet --type-id \
  --target ../ckb-udt-v2/build/release/simple-udt \
  --output ./deployment --privkey-file ./.privkey
ls deployment/testnet/simple-udt/migrations
jq -c '.cell_recipes[0] | {tx_hash, data_hash, type_id}' deployment/testnet/simple-udt/migrations/*.json
jq -c '.testnet' deployment/scripts.json
```

> **Quan trọng:** đúng cùng `--output ./deployment` và cùng tên file `simple-udt`. Sai một trong hai, OffCKB tạo Type ID **mới** thay vì upgrade. Cách kiểm: `codeHash` phải **giữ nguyên** (= CODE_HASH).

- `deploy-v2.png` phải thấy: `(Upgrade keeps the same type-id by consuming the old code Cell and creating a new one.)`, tx hash (**UPGRADE**), `tx committed.`, **2** file trong `migrations`, hai dòng `jq` có **cùng `type_id`** nhưng `tx_hash` và `data_hash` khác nhau, và `scripts.json` với `codeHash` không đổi, `cellDeps` trỏ tới tx hash mới.
- `explorer-upgrade.png`: mở `https://pudge.explorer.nervos.org/transaction/<UPGRADE>`. Phải thấy **input** là code cell v1 (output 0 của DEPLOY_V1, ≈ 41,806 CKB) và **output #0** có Type ID Type Script với **cùng `args`** (= TYPE_ID_ARGS), capacity ≈ 42,262 CKB, data 42,136 byte.
- `type-id-check-v2.png`: chạy lại `NETWORK=testnet npm run udt -- show`. Phải thấy `MATCH`, **`deployed codeHash` không đổi**, `code cell dep` trỏ tx mới, `42136 bytes of code`, và `hash of the binary` khác DATA_HASH_V1.

### B9. Dùng token cũ với code mới → `ui-after-upgrade.png`, `offckb-debug-v2.png`

1. Dừng và chạy lại trang để nó đọc `scripts.json` mới (Ctrl+C rồi `npm run start:testnet`; tải lại trang bằng Ctrl+Shift+R, dán lại key).
2. Kiểm tra *Token balance* vẫn là **700** và *Token Type Script hash* **không đổi** (= TOKEN_HASH): token mint bằng v1 vẫn dùng được.
3. **Transfer 100** cho cùng địa chỉ người nhận (tx hash **TRANSFER_V2**), rồi **Mint 1000** (tx hash **MINT_V2**).
4. `ui-after-upgrade.png`: trang sau khi mint xong: *Token balance* **1600**, *Last transaction* = MINT_V2, cycles.
5. Debug hai giao dịch sau upgrade:
   ```bash
   cd ~/Documents/CKBuilder/week-7/src/udt-e2e
   offckb debug --network testnet --tx-hash <MINT_V2>     --single-script "output[0].type"
   offckb debug --network testnet --tx-hash <TRANSFER_V2> --single-script "output[0].type"
   ```
   `offckb-debug-v2.png` phải thấy cả hai lệnh, mỗi lệnh có `Script log: simple-udt v2: owner mode, balance rule skipped` và `Run result: 0` (dry run: `25687` cycles cho cả hai, tức CYC_V1 + 5,751). Dòng log `v2` chứng minh code mới đã chạy. Giao dịch transfer tiêu một cell token **đã mint dưới v1**, nên nó chứng minh token cũ chạy được với code mới, cùng Type Script. (Người gửi là owner, nên transfer cũng ở *owner mode*; normal mode ở bước B9b.)

### B9b. Tuỳ chọn: normal mode, một holder (không phải owner) gửi token → `holder-normal-mode.png`

Người nhận ở Week 3 là địa chỉ của tài khoản #1 trong `offckb accounts`, nên private key của nó là key test công khai (không phải bí mật). Dùng nó để gửi lại 50 token cho owner:

```bash
cd ~/Documents/CKBuilder/week-7/src/udt-e2e
export NETWORK=testnet
OWNER=$(npm run --silent udt -- show | awk '/owner lock hash/{print $NF}')    # key của bạn, đọc từ .privkey
echo $OWNER                                                                    # 0x… (32 byte)
export PRIVKEY=$(offckb accounts --show-private-keys | awk '/"#": 1$/{f=1} f&&/privkey:/{print $2; exit}')
npm run udt -- balance --owner $OWNER                    # 400 trong 2 cell (300 + 100)
npm run udt -- transfer <địa chỉ ckt1… của bạn> 50 --owner $OWNER
offckb debug --network testnet --tx-hash <tx hash vừa in> --single-script "output[0].type"
unset PRIVKEY
```

Phải thấy trong một ảnh: số dư 400, tx hash `committed`, rồi `Script log: simple-udt v2: normal mode, in = 0x190, out = 0x190` và `Run result: 0` (dry run: 35,853 cycles). Nếu tài khoản #1 đã bị rút sạch CKB (key công khai, ai cũng dùng được) thì bước này báo thiếu tiền/số dư 0: bỏ qua và xoá dòng #15 trong report.

### B10. Nervos DAO: deposit → `dao-deposit.png`, `explorer-dao-deposit.png`

```bash
cd ~/Documents/CKBuilder/week-7/src/udt-e2e
NETWORK=testnet npm run dao -- deposit 200
```

- `dao-deposit.png`: `tx hash : 0x…` (**DAO_DEPOSIT**), `status : committed in block …, cycles …`.
- `explorer-dao-deposit.png`: mở tx trên Explorer. Phải thấy output #0 200 CKB có Type Script `code_hash` `0x82d76d1b75fe2fd9a27dfbaa65a039221a380d76c926f378d3f81cf3e7e13f2e`, `hash_type` `type`, data `0x0000000000000000`, và `cell_deps` có DAO (`code`, tx `0x8f8c79eb…5c9f`, index 2). (Tab/nhãn "Nervos DAO" của Explorer cũng nên hiện.)

### B11. Nervos DAO: withdraw phase 1 → `dao-withdraw.png`, `explorer-dao-withdraw.png`

```bash
cd ~/Documents/CKBuilder/week-7/src/udt-e2e
NETWORK=testnet npm run dao -- status        # DEPOSITED
NETWORK=testnet npm run dao -- withdraw      # phase 1
```

- `dao-withdraw.png`: hai lệnh trên trong một ảnh: dòng `DEPOSITED` (kèm `deposit block …, epoch …`), rồi `tx hash` (**DAO_WITHDRAW**) và `committed`.
- `explorer-dao-withdraw.png`: mở DAO_WITHDRAW trên Explorer. Phải thấy input là cell deposit (200 CKB), output #0 **cùng capacity và cùng Type Script**, data khác (số block deposit dạng `u64` little-endian). Nếu Explorer không hiện `header_deps`, chụp thêm bằng RPC và đặt tên `dao-withdraw-rpc.png` (khi đó báo Claude sửa cột Evidence):
  ```bash
  curl -s -H 'content-type: application/json' -d '{"id":1,"jsonrpc":"2.0","method":"get_transaction","params":["<DAO_WITHDRAW>"]}' https://testnet.ckb.dev/ \
    | jq '.result.transaction | {header_deps, inputs, outputs: [.outputs[] | {capacity, type: .type.code_hash}], outputs_data}'
  ```
  Số block trong `outputs_data[0]` (little-endian) phải bằng `deposit block` của `status`, ví dụ block `4191` là `0x5f10000000000000`.

### B12. Nervos DAO: khi nào được claim → `dao-status.png`

```bash
cd ~/Documents/CKBuilder/week-7/src/udt-e2e
NETWORK=testnet npm run dao -- status
```

Phải thấy `WITHDRAWING (phase 1 done)`, `compensation so far: … CKB` (rất nhỏ sau vài phút), và `claim possible from epoch N … epochs to go` (~180, tương đương ~30 ngày; 1 epoch ≈ 4 giờ). **Ghi lại N và ngày dự kiến.** Phase 2 (`npm run dao -- claim`) chạy được từ đó; khi chạy xong sẽ có tx hash để bổ sung vào report của tuần sau.

---

## Phần C — Tuỳ chọn: tập dượt phase 2 trên devnet cô lập

Mục đích: chứng minh code `claim` chạy đúng mà không chờ 30 ngày. Chạy trên devnet **riêng** (thư mục tạm), không đụng devnet `~/.local/share/offckb-nodejs/devnet` của bạn. Ảnh: `dao-claim-devnet.png`. Làm xong thì sửa dòng `TODO(optional…)` trong report.

```bash
# Terminal 1: devnet riêng
S=$(mktemp -d)
mkdir -p $S/data/offckb-nodejs $S/config $S/cache
ln -s ~/.local/share/offckb-nodejs/bins  $S/data/offckb-nodejs/bins
ln -s ~/.local/share/offckb-nodejs/tools $S/data/offckb-nodejs/tools
export XDG_DATA_HOME=$S/data XDG_CONFIG_HOME=$S/config XDG_CACHE_HOME=$S/cache
offckb node            # đợi "CKB devnet is ready", rồi Ctrl+C và chờ các tiến trình dừng hẳn
sed -i 's/"Terminal"\]/"Terminal", "IntegrationTest"]/' $S/data/offckb-nodejs/devnet/ckb.toml
grep -n '^modules' $S/data/offckb-nodejs/devnet/ckb.toml     # phải có "IntegrationTest"
offckb node            # để chạy
```

```bash
# Terminal 2: cùng 3 biến XDG_* ở trên (export lại), rồi:
cd ~/Documents/CKBuilder/week-7/src/udt-e2e
export NETWORK=devnet
export PRIVKEY=$(offckb accounts --show-private-keys | grep -m1 -o 'privkey: 0x[0-9a-f]*' | cut -d' ' -f2)   # key test công khai của devnet
npm run dao -- deposit 200
npm run dao -- withdraw
npm run dao -- status          # "180 epochs to go"
curl -s -m 600 -H 'content-type: application/json' -d '{"id":1,"jsonrpc":"2.0","method":"generate_epochs","params":["0xb4"]}' http://127.0.0.1:8114
```

`generate_epochs` mất ~5 phút; `curl` có thể hết thời gian chờ nhưng node vẫn tiếp tục. Theo dõi bằng `npm run dao -- status` cho tới khi hiện `YES, now` (nếu còn thiếu epoch, gọi lại với `["0x10"]`), rồi:

```bash
npm run dao -- claim           # → committed; status: "no Nervos DAO cells"
```

Dọn dẹp: Ctrl+C terminal 1, kiểm tra `ps -eo pid,args | grep -E "ckb (run|miner)"` và `kill <PID>` đúng các tiến trình dùng thư mục `$S` nếu còn sót; `rm -rf $S`; đóng cả hai terminal (hoặc `unset XDG_DATA_HOME XDG_CONFIG_HOME XDG_CACHE_HOME NETWORK PRIVKEY`). Không dùng `pkill -f` với mẫu chung chung.

---

## Danh sách ảnh (23 bắt buộc, 2 tuỳ chọn)

| Ảnh | Bước |
|-----|------|
| `tools-versions.png` | A1 |
| `v2-build-test.png` | A2 |
| `dbg-replay.png`, `dbg-flame.png` | A3 |
| `e2e-setup.png` | B1 |
| `deploy-v1.png`, `explorer-deploy-v1.png`, `type-id-check-v1.png` | B2, B3, B4 |
| `ui-mint.png`, `explorer-mint.png` | B5 |
| `ui-transfer.png`, `explorer-transfer.png` | B6 |
| `offckb-debug-v1.png` | B7 |
| `deploy-v2.png`, `explorer-upgrade.png`, `type-id-check-v2.png` | B8 |
| `ui-after-upgrade.png`, `offckb-debug-v2.png` | B9 |
| `dao-deposit.png`, `explorer-dao-deposit.png` | B10 |
| `dao-withdraw.png`, `explorer-dao-withdraw.png` | B11 |
| `dao-status.png` | B12 |
| `holder-normal-mode.png` (tuỳ chọn) | B9b |
| `dao-claim-devnet.png` (tuỳ chọn) | C |

Không có chỗ nào trong ảnh được lộ private key. Kiểm tra lại từng ảnh trước khi lưu: terminal không `cat .privkey`, ô key trong trang là dạng password.

## Commit (bạn tự làm)

```bash
cd ~/Documents/CKBuilder
git status --short
git add week-7/report.md week-7/runbook.md week-7/imgs week-7/src
git status --short       # KHÔNG được có: .privkey, .env, node_modules, build/, target/, dist/, out/
git commit
```

`week-7/src/udt-e2e/deployment/` **nên commit**: chỉ chứa dữ liệu công khai (tx hash, OutPoint, hash), và là bằng chứng của Type ID.

## Xử lý sự cố

| Triệu chứng | Nguyên nhân / cách xử lý |
|-------------|--------------------------|
| `No "simple-udt" deployment for testnet…` | Chưa deploy (B2) hoặc `scripts.json` bị ghi đè bằng thư mục `--output` khác. Chạy lại B2 từ `week-7/src/udt-e2e`. |
| `deploy` báo thiếu capacity | Cần ≥ 41,806 CKB cho code cell + phí. Xem mục 0. |
| Sau upgrade `codeHash` **đổi** | Sai `--output` hoặc sai tên artifact (phải là `simple-udt`). Dùng lại đúng `./deployment` và file `simple-udt`. Type ID mới = token cũ không dùng được với script mới. |
| Trang báo `TransactionFailedToResolve` / `cell dep` sau upgrade | Trang còn giữ `scripts.json` cũ (code cell v1 đã bị tiêu). Dừng `npm run start:testnet`, chạy lại, Ctrl+Shift+R. |
| `ckb-debugger` thoát với mã khác 0 | Bình thường khi Script từ chối giao dịch (đó là thứ ta replay). `debug.sh` đã xử lý. |
| `offckb debug --network testnet` báo không tìm thấy tx | Tx chưa `committed`, hoặc RPC chậm. Thử lại sau vài giây, hoặc đặt `CKB_RPC_URL=https://testnet.ckbapp.dev/` cho các lệnh `npm run`. |
| RPC testnet bị giới hạn/timeouts | `export CKB_RPC_URL=https://testnet.ckbapp.dev/` rồi chạy lại. |
| `Add Nervos DAO withdrawals before other inputs and outputs` | Chỉ xảy ra nếu bạn tự sửa code: `addNervosDaoWithdraw` phải gọi **trước** mọi input/output khác. |
| `nothing claimable yet` | Đúng như mong đợi: chưa đủ 180 epoch. Xem `status`. |
| `No script information was found for AnyoneCanPay` | Chỉ ở devnet: client devnet thiếu `AnyoneCanPay`. Đã khai báo trong `ccc-client.ts`; nếu tự tạo client mới thì phải thêm. |
