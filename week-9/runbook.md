# Runbook Week 9 — chụp evidence (tiếng Việt)

6 ảnh, lưu vào `week-9/imgs/` đúng tên file. Tên ảnh khớp với các `TODO(screenshot: …)` trong [report.md](report.md). Bỏ ảnh nào thì **xoá dòng Evidence và Key learning tương ứng**.

Số "phải thấy" là kết quả chạy thử ngày 2026-12-27. Nếu ảnh của bạn khác, report phải ghi theo ảnh.

```bash
mkdir -p ~/Documents/Code/CKBuilder/week-9/imgs
```

---

## Phần A — GitHub (không cần cài gì)

| Ảnh | Mở | Phải thấy |
|-----|----|-----------|
| `arch-diagram.png` | [System Design §3.1](https://github.com/lvh1012/CKBuilder/blob/d31971b/capstone/src/Capstone%20System%20Design.en.md#31-system-architecture-diagram) | Sơ đồ có 3 vùng: Subscriber, Provider, CKB L1 |
| `flow-diagrams.png` | [design.md §4](https://github.com/lvh1012/CKBuilder/blob/d31971b/capstone/src/docs/design.md#4-protocol-flows-mermaid-diagrams) | §4.1 create, §4.2 collect, §4.5 close (thu nhỏ trình duyệt, hoặc ghép ảnh). §4.4 ở commit cũ bị lỗi render, đừng chụp nó |
| `ci-green.png` | [Run 48349134831](https://github.com/lvh1012/CKBuilder/actions/runs/48349134831) | Ngày 2026-12-09, commit `d31971b`, cả hai job xanh |
| `ci-rust.png` | Trong run đó: job **Rust contracts, schema & mutants**, mở các step | `Schema check passed`, `4 passed`, `139 passed`, `86 mutants tested in 43s: 84 caught, 2 unviable` |

Phải đăng nhập GitHub mới xem được log. GitHub mặc định giữ log 90 ngày (tới khoảng 2027-03-09): chụp sớm.

---

## Phần B — `since` trên node thật → `since-spike.png`

Chạy một chain riêng ở cổng 38114–38116, không đụng devnet nào khác. Không cần `sudo`.

```bash
cd ~/Documents/Code/CKBuilder
git worktree add ~/ckb-w9 d31971b                 # code đúng của Week 9, không đụng branch hiện tại

mkdir -p ~/ckb-w9-tools && cd ~/ckb-w9-tools
curl -sSL https://github.com/nervosnetwork/ckb/releases/download/v0.208.0/ckb_v0.208.0_x86_64-unknown-linux-gnu.tar.gz | tar -xz
npm pack @offckb/cli@0.5.0 && tar -xzf offckb-cli-0.5.0.tgz        # chỉ lấy spec devnet
(cd ~/ckb-w9/week-4/src/ccc-next-app && npm ci --ignore-scripts)   # s1.cjs dùng CCC 1.24.0 ở đây

CKB=$PWD/ckb_v0.208.0_x86_64-unknown-linux-gnu/ckb
rm -rf chain && mkdir chain
cp -r package/ckb/devnet/specs package/ckb/devnet/default.db-options chain/
cp ~/ckb-w9/capstone/src/docs/spikes/chain/ckb.toml ~/ckb-w9/capstone/src/docs/spikes/chain/ckb-miner.toml chain/
$CKB run -C chain > node.log 2>&1 & NODE=$!
sleep 4; $CKB miner -C chain > miner.log 2>&1 & MINER=$!
sleep 10

clear
(cd ~/ckb-w9/capstone/src && node docs/spikes/s1.cjs | grep -E "committed|tip-base" \
  | sed -E 's/Client request error TransactionFailedToVerify: Verification failed //; s/: the transaction is immature.*//')

kill $MINER $NODE
```

Phải thấy: `tx1 0x67e0e5e3… committed in block …`; 7 dòng `Immature` với `tip-base=0` … `6`; `ACCEPTED at tip … (tip-base=7); committed in block … (commit-base=10)`. Số block tuyệt đối sẽ khác.

---

## Phần C — đường dẫn build làm đổi binary → `build-paths.png`

Dùng worktree `~/ckb-w9` tạo ở phần B (nếu bỏ phần B, vẫn chạy hai lệnh đầu của nó).

```bash
sudo apt-get install -y clang-18 llvm-18          # cùng major với CI
cd ~/ckb-w9/capstone/src                          # rustup tự cài Rust 1.95.0 + target riscv
make build                                        # lần đầu: tải toolchain và dependency

clear
CUSTOM_RUSTFLAGS="--remap-path-prefix=$HOME/.cargo=/opt/cargo" make build > /dev/null 2>&1
ls -l build/release/autopay-vault-lock
make build > /dev/null 2>&1
ls -l build/release/autopay-vault-lock
strings build/release/autopay-vault-lock | grep -m3 "$HOME/.cargo"
```

Phải thấy: lần đầu **22576** byte; lần sau **khác** (trên máy này dự kiến 22664), kèm vài dòng `/home/hoanglv/.cargo/registry/…` nằm trong binary.

---

## Sau khi chụp

```bash
# đổi TODO(screenshot: x.png) thành link cho những ảnh đã có
cd ~/Documents/Code/CKBuilder/week-9
for f in imgs/*.png; do n=$(basename "$f"); sed -i "s|TODO(screenshot: $n)|[$n](imgs/$n)|" report.md; done
grep -n "TODO" report.md       # phần còn lại: ảnh chưa chụp và TODO(me) về Neon

# dọn dẹp
cd ~/Documents/Code/CKBuilder
git worktree remove --force ~/ckb-w9
rm -rf ~/ckb-w9-tools
```

## Xử lý sự cố

- **`Cannot find clang of version 14+`**: chưa cài `llvm-18` (script tìm `llvm-strip-18` rồi suy ra `clang-18`).
- **`ls` ở phần C báo không có file**: chạy lại `make build` (không chuyển hướng output) để xem lỗi.
- **`git worktree add` báo đã tồn tại**: `git worktree remove --force ~/ckb-w9` rồi chạy lại.
- **`s1.cjs` báo lỗi kết nối hoặc `Resolve(Unknown(OutPoint))`**: node chưa sẵn sàng (xem `~/ckb-w9-tools/node.log`), hoặc `chain/` không tạo từ spec của offckb 0.5.0.
- **Cổng 38114 đang bận**: còn node của lần trước; `kill $NODE $MINER` ở terminal đó.
