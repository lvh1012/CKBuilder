# Runbook Week 9 — chụp evidence (tiếng Việt)

Còn 2 ảnh, chỉ cần trình duyệt (đã đăng nhập GitHub), lưu vào `week-9/imgs/` đúng tên file. Các sơ đồ đã được export sẵn vào đó.

```bash
mkdir -p ~/Documents/Code/CKBuilder/week-9/imgs
```

| Ảnh | Mở | Phải thấy |
|-----|----|-----------|
| `ci-green.png` | [Run 48349134831](https://github.com/lvh1012/CKBuilder/actions/runs/48349134831) | Ngày 2026-12-09, commit `d31971b`, cả hai job xanh |
| `ci-rust.png` | Trong run đó: job **Rust contracts, schema & mutants**, mở các step | `Schema check passed`, `4 passed`, `139 passed`, `86 mutants tested in 43s: 84 caught, 2 unviable` |

GitHub mặc định giữ log 90 ngày (tới khoảng 2027-03-09): chụp `ci-rust.png` sớm.

## Sau khi chụp

```bash
cd ~/Documents/Code/CKBuilder/week-9
for f in imgs/*.png; do n=$(basename "$f"); sed -i "s|TODO(screenshot: $n)|[$n](imgs/$n)|" report.md; done
grep -n "TODO" report.md       # phần còn lại: ảnh chưa chụp và TODO(me) về Neon
```
