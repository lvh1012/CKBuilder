# Lộ trình Capstone — CKB Autopay Vault (Tuần 9–12)

> Bản tiếng Anh: [Capstone Roadmap.en.md](Capstone%20Roadmap.en.md) (cùng nội dung, khớp từng mục).
> Soạn ngày 2026-12-06. Độc lập với [CKBuilder Syllabus](CKBuilder%20Syllabus.md): dựa trên research nguồn gốc (RFC, docs, code của các dự án liên quan), không lặp lại tuần-theo-tuần của Syllabus.
> Giả định: **10h+/tuần**, stretch ưu tiên là **vault giữ xUDT**.

**Nhãn:** **[đã xác minh]** = đã đọc nguồn gốc; **[cần spike]** = docs chưa xác nhận, phải thử ở Tuần 9; **[phân tích]** = suy luận của tôi, phải có test chứng minh.

## 1. Capstone là gì

**CKB Autopay Vault**: một vault cell có Lock Script riêng. *Bất kỳ ai* (keeper) có thể thu tối đa `amount` mỗi `period` về ví **provider** cố định; **owner** (subscriber) huỷ và rút tiền bất cứ lúc nào mà không cần ai khác.

CKB không có `approve/allowance`, nên thu tiền định kỳ thường đòi ví ký lại mỗi lần, hoặc đưa khoá cho một dịch vụ. Vault cho phép nạp sẵn tiền và để luật (cap, chu kỳ, người nhận) nằm **trong script trên L1**, không nằm trong backend của ai.

Ngày nộp report (Chủ nhật): W9 = 2026-12-27, W10 = 2027-01-03, W11 = 2027-01-10, W12 = 2027-01-17.

## 2. Kết quả research

### 2.1 Cơ chế nền tảng

- **[đã xác minh]** `since` (RFC 0017 và 0028, cả hai "Active"): bit 63 = relative; bit 62–61 = metric (00 block, 01 epoch, 10 timestamp); 56 bit thấp = value. Mốc của relative since là block commit của tx tạo ra input cell. **Node từ chối tx chưa đủ điều kiện**; Lock chỉ cần từ chối `since` yếu hoặc sai.
- **[đã xác minh]** ckb-std 1.1 có `Since` (`is_relative`, `flags_is_valid`, `PartialOrd` trả `None` nếu khác loại) và `high_level::load_input_since`.
- **[đã xác minh]** `ckb-testtool` **không** kiểm tra since ở mức consensus (`verify_tx` chỉ chạy script, env cố định `number(0)`). Phần "chưa đến hạn thì node từ chối" phải kiểm bằng **integration test trên devnet**.
- **[đã xác minh]** Đơn vị timestamp của since chưa rõ (RFC 0028 gợi ý ms, ckb-std gợi ý s) → **MVP dùng block-number metric**; timestamp chỉ thử nếu dư thời gian.
- **[đã xác minh]** OffCKB: `offckb deploy --network devnet|testnet --target <bin> --output ./deployment [--type-id]`; ghi `deployment.toml`, `migrations/*.json`, `scripts.json`.
- **[đã xác minh]** ckb-script-templates có `.github/workflows/rust.yml` (Rust 1.95.0, `make build test check clippy`), yêu cầu Clang ≥ 18.
- **[đã xác minh]** Audit iCKB: output lock không bao giờ chạy; test mọi nhánh; mutation-test chính test suite (229/231 mutant bị bắt); "code đã deploy là bất biến, đừng giả định có đường nâng cấp".

### 2.2 Điều phải xác minh bằng spike ở Tuần 9

| # | Câu hỏi | Trạng thái |
|---|---|---|
| S1 | Tx collect sớm bị node từ chối thế nào (lỗi gì); đào N block rồi được chấp nhận? | **[cần spike]** quan trọng nhất |
| S2 | CCC `findCells` với `scriptSearchMode: "prefix"` trên args; `findCellsByLock` chỉ nhận lock đầy đủ; phân trang, `limit` | **[cần spike]** |
| S3 | Keeper trả fee bằng `completeInputsByCapacity(keeperSigner)` + `completeFeeBy` khi input vault được thêm tay; set `since` trên `CellInput`; `depType` `code` hay `depGroup` cho một binary đơn | **[cần spike]** |
| S4 | CCC có client devnet (custom RPC URL)? `Script.hash()` có sẵn? Setter `.since()` của `CellInput` trong ckb-testtool? | **[cần spike]** |
| S5 | `offckb deploy` trên testnet: cờ key/funding, cách đọc `scripts.json`; pin binary bằng `data1` hay `data2` (FiberPass dùng `data2`) | **[cần spike]** |
| S6 | Schema Molecule sinh code có biên dịch được trong contract `no_std` không (Tuần 6 phải dùng edition 2021 cho crate schema); nếu không thì đọc args bằng slice thủ công | **[cần spike]** |

### 2.3 Prior art (đã đọc code hoặc bài gốc)

| Dự án | Cap thực thi ở đâu | Period | Đích cố định | Keeper bên thứ ba | Mức kiểm chứng và trạng thái |
|---|---|---|---|---|---|
| [CapKey](https://github.com/TeeYml/capkey) | Lock L1: cap mỗi tx + ngân sách trọn đời (state trong cell data); `spent` gồm cả fee | Không (không dùng `since`) | Không (README: "recipient is not restricted") | Không (delegate phải ký) | **Đã đọc code** `main.rs` + 12 test. Repo tạo 11-17, 5 commit, chưa audit. Spark từ chối 11-28 ("ngoài phạm vi") |
| [FiberPass](https://github.com/buidlLabs3/fiberpassbackend) | Backend off-chain ("backend checks are the source of truth"). Lock `fiberpass-vault-lock` **chỉ** kiểm auth input (owner refund / operator payout) và nonce; **không kiểm số tiền hay người nhận**, nên operator rút hết được | Lịch thu off-chain | Off-chain | Worker của operator | **Đã đọc code lock + docs.** Deploy testnet `data2` ngày 07-11; không thấy thư mục test cho lock. Spark từ chối 09-10 (trùng Clasp, dùng Lumos) |
| [ServiceSeal](https://talk.nervos.org/t/spark-program-serviceseal-prepaid-utility-passes-on-ckb/11215) | Type script trên pass cell; mỗi lần trừ cần chữ ký terminal **và** khách | Không | Không | Không (cần người ký) | **Đã đọc bài**, chưa mở repo. Spark từ chối 11-28: "thiếu giá trị tham chiếu chung", "kém thực tế hơn dùng CKB trực tiếp" |
| [Clasp](https://github.com/Enoch208/Clasp) | Policy engine 10 bước + gateway, off-chain; **repo không có file Rust/contract** | Không rõ | Allowed recipients (off-chain) | n/a | **Đã đọc cấu trúc repo + README.** Hạng 1 hạng mục Wallet & Payment UX và giải overall của hackathon "Gone in 60ms" ([kết quả](https://talk.nervos.org/t/gone-in-60ms-fiber-network-infrastructure-hackathon-results/10671)). "178 tests" là số tự khai, chưa chạy lại |
| [Trickle](https://github.com/LusoCryptoLabs/trickle) | Session phía payer (Fiber keysend), "no cell, no on-chain state" | `maxRate` mỗi giây | Payee trong grant | Không | Đã đọc README và cấu trúc, **chưa đọc source**; 5 commit, MIT |
| [Fiber Offers](https://github.com/nervosnetwork/fiber/discussions/1833) | Offer ký bởi merchant, off-chain, không script | Có điều khoản recurring (chi tiết ở repo khác, chưa đọc) | Merchant | Merchant node | Đã đọc thảo luận (12-04, chưa có phản hồi) |
| **Autopay Vault** | **Lock script L1** | `since` mỗi period | `provider_lock_hash` trong args | **Có, permissionless** | — |

**Định vị.**
- Trong những gì đã đọc, không dự án nào thực thi **đồng thời period + người nhận cố định + keeper không cần quyền** ngay trên L1. Gần nhất về code là CapKey (thiếu period và đích) và lock của FiberPass (không giới hạn số tiền, phải tin operator).
- **Không tuyên bố "đầu tiên".** Còn bốn bài mới chỉ thấy tiêu đề (FiberStream Pay 11430, Fiber Weir 10723, validating-fiber-signer 11426, FiberVPN 11300), và lĩnh vực đổi nhanh (5 bài liên quan trong 2 tuần gần đây) → **quét lại ở đầu W9 và đầu W12**.
- **README phải trả lời:** ba dự án on-chain về "spend permission" (FiberPass, CapKey, ServiceSeal) đều bị Spark từ chối trong 09–11/2026, và ServiceSeal bị chê "kém thực tế hơn dùng CKB trực tiếp". Giá trị mà chuyển CKB thường không có: **thu định kỳ không cần ký lại, cap cứng trên chain, owner huỷ bất cứ lúc nào mà không cần ai khác**, kèm một người dùng cụ thể (provider API/SaaS qua demo 402).

**Học được gì.**
- **CapKey:** successor ở output 0; guard `spent > 0`; `assert_code` kiểm đúng error code trong từng test từ chối; mục Limits; các test: input của vault khác, hai vault trong một tx, biên `u64`. *Tránh:* ngân sách trọn đời thay cho period; tính fee vào `spent`.
- **FiberPass:** idempotency key + failure code; link explorer trên mỗi receipt; người review hỏi "rút tiền thế nào khi service chết" → cần đường **rescue** độc lập keeper. *Tránh:* lock không giới hạn gì mà để backend giữ luật; Lumos.
- **Clasp (cấu trúc README):** "Verify it yourself in 30 seconds", "Real testnet proof", "Security Lab" (tấn công và xem bị từ chối), bảng "What's real vs simplified". Đây là tinh thần "how to verify" của Spark.
- **Trickle:** tách package on-chain/off-chain, demo mock-first một lệnh, ghim version, CI + Dependabot từ tuần đầu.
- **Bài 2020 về micro payment** ([Talk 4979](https://talk.nervos.org/t/a-design-for-timestamp-oracle-on-ckb/4979)): không có thiết kế lock cụ thể; chỉ gợi ý "wait period" bảo vệ provider và thưởng cho người cập nhật. Keeper của Autopay không có thưởng (provider tự chạy keeper vì chính họ được trả): ghi vào README.

**Ngoài lộ trình.** Hackathon Fiber "Show me the use case" ([Talk 11371](https://talk.nervos.org/t/show-me-the-use-case-fiber-network-product-hackathon-announcement/11371)) hạn **2026-12-18**, trước khi Capstone bắt đầu, chỉ nhận dự án mới, loại trừ "infrastructure" và yêu cầu dùng Fiber → không phù hợp, bỏ qua. Opportunity map: chỉ có 3 phản hồi sau 08-22, không nêu dự án nào; Fiber x402 PR #1301 vẫn là Draft (push cuối 06-04).

**Chưa kiểm chứng:** source của Clasp và Trickle, repo ServiceSeal, spec Fiber Offers; các con số tự khai (178 tests, 38,085 cycles) chưa chạy lại; việc Spark từ chối không phải đánh giá kỹ thuật. Tôi chưa build hay chạy test của bất kỳ repo nào.

## 3. Thiết kế chốt

1. **Args đặt provider lên đầu:** `VaultConfig { provider_lock_hash(32), owner_lock_hash(32), amount: u64, period_since: u64 }` = 80 byte. Indexer chỉ tìm theo *prefix* args, nên keeper quét được "mọi vault trả cho provider P". View subscriber quét theo code hash rồi lọc phía client (ghi giới hạn này trong README). **[cần spike S2]**
2. **`period_since` lưu nguyên encoding của `since`** (relative + block metric); Lock so `input_since >= period_since` bằng `Since::partial_cmp`, `None` thì từ chối. **[đã xác minh API trong ckb-std; cần test]**
3. **Chỉ một vault input trong cả transaction** (không chỉ trong group). Khác CapKey (chỉ đếm GroupInput, vì không có payout check): Autopay có kiểm payout, nên hai vault khác args cùng trả một provider có thể dùng chung một output để thoả cả hai điều kiện (double-count giữa các group), keeper bỏ túi phần chênh. Hệ quả: keeper thu từng vault một. **[phân tích; test ở W10]**
4. **Successor là output 0** (mượn từ CapKey), và không output nào khác mang lock vault: cùng lock + args, capacity `== input − amount` (fee không được lấy từ vault), **không type script, data rỗng** (nếu không, provider gắn type script luôn fail để khoá vĩnh viễn tiền của owner). Một output trả provider có tổng capacity `>= amount`. **[phân tích; successor-ở-output-0 đã đọc trong code CapKey]**
5. **Owner mode** = có input mang `owner_lock_hash` (uỷ quyền cho lock của ví; CapKey và FiberPass đều dùng mẫu này). **[đã xác minh trong code hai dự án]**
6. **Rescue path:** `cancel` phải dựng được chỉ với RPC + khoá của owner, không cần keeper hay backend (CLI `rescue` độc lập, có acceptance test). **[thiết kế]**
7. **Giá trị tối thiểu:** payout cell ≥ 61 CKB; vault ≈ 121 CKB (8 + 32 + 1 + 80). **[tính toán]**
8. **Deploy cuối cùng pin theo hash binary (`data1` hoặc `data2`, bất biến).** Type ID chỉ dùng trên devnet để lặp nhanh (Type ID chỉ bảo đảm unique; ai mở khoá code cell thì thay được code, nên lock giữ tiền không nên có đường nâng cấp ngầm). **[cần spike S5]**

## 4. Lộ trình

Mỗi tuần ~10h. Mỗi tuần có **exit criteria**; chưa đạt thì cắt phạm vi, không trượt sang tuần sau.

### Tuần 9 (report 2026-12-27) — Design, spike, skeleton
- (2h) `capstone/docs/design.md`: threat model (subscriber, provider, keeper, attacker), cell layout, 4 flow (create / collect / cancel / top-up) vẽ bằng Excalidraw hoặc mermaid, danh sách invariant I1–I8, và đoạn trả lời "vì sao không chuyển CKB thường".
- (4h) **Spike S1–S6**, mỗi cái một mục trong `capstone/docs/spikes.md` (câu hỏi → lệnh chạy → kết quả).
- (3h) Skeleton: `capstone/{contracts,schema,packages/sdk,keeper,app,demo-api}`; cargo workspace từ ckb-script-templates; pnpm workspace; contract stub; CI chạy `make build test check clippy`; Dependabot; ghim version CKB/OffCKB/Node/Rust.
- (1h) Quét lại Talk/GitHub (bốn bài mới chỉ thấy tiêu đề, bài mới sau 12-06); cập nhật bảng prior art.
- **Exit:** design + diagram, spike notes trả lời đủ S1–S6, CI xanh, bảng prior art đã chốt.

### Tuần 10 (report 2027-01-03) — On-chain
- (4h) Lock: tách `validate()` thuần (lib crate `no_std`, test được trên host) và lớp syscall mỏng; hai nhánh Owner/Collect.
- (4h) Test: happy (owner cancel, rút một phần, collect đúng hạn, collect muộn) + **attack ≥ 17**, mỗi test assert đúng error code (kiểu `assert_code` của CapKey): since = 0 / absolute / sai metric / nhỏ hơn period; hai vault trong một group; hai vault khác group dùng chung output; input của vault khác; provider sai lock; successor khác lock/args hoặc không ở output 0; tiếp nối có type script hoặc data; rút capacity qua fee; owner lock chỉ ở output; overflow và biên `u64`; hai output vault; thiếu output vault.
- Mutation test: bảng M1–M6 làm tay như Tuần 6 (xoá từng check, test phải đỏ); tuỳ chọn `cargo-mutants` trên lib crate (chưa kiểm tra chạy được).
- (1h) Deploy devnet rồi testnet bằng OffCKB; ghi code_hash, tx hash.
- (1h) `ckb-debugger` replay một tx bị từ chối + đo cycles.
- **Exit:** test xanh, bảng mutation, script trên testnet, tx hash.

### Tuần 11 (report 2027-01-10) — Off-chain và tích hợp (MVP chạy hết tuần này)
- (3h) `packages/sdk`: `createVault`, `topUp`, `cancel`, `collect`, `listVaults`; codec Molecule TS sinh từ cùng schema Rust.
- (1.5h) Integration test devnet bằng jest (mẫu: `week-5/src/simple-lock/jest.devnet.config.cjs`): create → collect sớm bị từ chối → đào block → collect OK → cancel; thêm test `rescue` khi keeper tắt.
- (2.5h) Keeper: vòng lặp Node (`@ckb-ccc/shell`, `SignerCkbPrivateKey`), idempotency key = outpoint + since (retry không thu hai lần một period), phân loại lỗi (chưa đến hạn / đã bị huỷ / thiếu fee), bỏ qua đua với owner, log có link explorer, Dockerfile, key chỉ trong `.env`.
- (2.5h) Next.js (`@ckb-ccc/connector-react`): trang subscriber (tạo / nạp thêm / huỷ), trang provider (vault đến hạn, thu nhập); deploy Vercel.
- (1h) `demo-api`: `GET /premium` trả `402` + mô tả vault cần tạo, `200` khi có vault sống trả đúng provider; `pnpm demo` chạy toàn bộ trên devnet (mock-first, không cần testnet).
- (0.5h, nếu còn giờ) `pnpm attacks`: phát lại bộ attack trên devnet và in ra mã từ chối (bản gọn của "Security Lab" của Clasp).
- **Exit (scope freeze):** chạy end-to-end trên testnet với tx hash cho create / collect / cancel. Từ đây không thêm tính năng MVP.

### Tuần 12 (report 2027-01-17) — Stretch có cổng, polish, showcase
- **Cổng go/no-go (đầu tuần):** MVP E2E ổn + test xanh + không còn lỗi P0. Quét lại prior art lần nữa.
- **Stretch xUDT (T2–T4, tối đa ~5h, cắt cứng vào thứ Năm 2027-01-14):** vault giữ xUDT; Lock đọc amount u128 LE (tái dùng helper `checked_add` Tuần 6), yêu cầu payout và successor cùng type script; xUDT tự bảo toàn tổng. Chưa xanh trước hạn thì bỏ, không merge.
- README theo khung Clasp/Trickle: vấn đề, kiến trúc, **"Verify it yourself in 30 seconds"**, **"What is real vs simplified"** (output ghi lại + link explorer), **"Known limits"**, threat model, địa chỉ script testnet, cách chạy với đúng version và cổng; `VERIFY.md` (lệnh + tx hash để người ngoài kiểm lại không cần đọc code); video 3–5 phút; report cuối + retrospective 3 tháng; bài giới thiệu cho Nervos Talk; gửi Neon.
- **Exit:** README + diagram + video + VERIFY.md; Capstone chạy trên testnet.

**Sau W12 (tuỳ chọn):** nếu nộp Spark, ba lý do từ chối đã thấy là ngoài phạm vi, trùng dự án có sẵn / dùng stack cũ, và "kém thực tế hơn CKB trực tiếp"; mang theo câu trả lời cho cả ba.

## 5. Rủi ro chính

| Rủi ro | Giảm thiểu |
|---|---|
| Đơn vị timestamp since chưa rõ | MVP dùng block metric |
| testtool không kiểm since | Integration test devnet (W11) + S1 (W9) |
| API CCC chưa xác nhận | Spike S2–S3 ngay W9 |
| Clang 14 cục bộ, template cần ≥ 18 | Workaround trong memory (`CLANG=clang`, `PATH=/usr/lib/llvm-14/bin:$PATH`); CI chạy runner có Clang mới |
| Keeper và owner đua nhau | Keeper bỏ qua lỗi dead-cell, thử lại vòng sau |
| Bị coi là "kém thực tế hơn chuyển CKB" hoặc trùng dự án khác | Đoạn "vì sao on-chain" trong design + README; quét prior art ở W9 và W12 |
| Khối lượng ~40h | Cổng go/no-go + stretch cắt cứng |

## 6. Tái sử dụng từ repo này

- `week-6/src/ckb-udt`: Makefile, cấu trúc test, mutation test, helper `checked_add`.
- `week-6/src/ckb-molecule`: `make generate`, `schema/token.mol`.
- `week-5/src/simple-lock`: jest devnet (`jest.devnet.config.cjs`), `pnpm-workspace.yaml` (`allowBuilds`), `.env.example`.
- `week-4/src/xudt` và `week-4/src/ccc-next-app`: CCC + Next.js.
- [Report Template](Report%20Template.md) cho report hằng tuần.

## 7. Nguồn

- since: [RFC 0017](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0017-tx-valid-since/0017-tx-valid-since.md), [RFC 0028](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0028-change-since-relative-timestamp/0028-change-since-relative-timestamp.md), [ckb-std since.rs](https://docs.rs/crate/ckb-std/latest/source/src/since.rs)
- Công cụ: [ckb-testtool Context](https://docs.rs/ckb-testtool/latest/ckb_testtool/context/struct.Context.html), [ckb-script-templates CI](https://github.com/nervosnetwork/ckb-script-templates/blob/main/.github/workflows/rust.yml), [OffCKB](https://docs.nervos.org/docs/sdk-and-devtool/offckb), [CCC docs](https://docs.ckbccc.com/en/docs/concepts/transaction)
- Hệ sinh thái: [Opportunity map 2026](https://talk.nervos.org/t/ai-machine-payments-and-fiber-in-2026-an-opportunity-map-for-ckb-and-fiber-developers/10665), [Spark Q2 2026](https://talk.nervos.org/t/spark-program-q2-2026-what-the-ecosystem-is-building/10396), [Spark mini-grant](https://talk.nervos.org/t/spark-program-mini-grant-initiative/8752), [Fiber PR #1301](https://github.com/nervosnetwork/fiber/pull/1301), [Show me the use case](https://talk.nervos.org/t/show-me-the-use-case-fiber-network-product-hackathon-announcement/11371), [bài micro payment 2020](https://talk.nervos.org/t/a-design-for-timestamp-oracle-on-ckb/4979)
- Prior art: [CapKey (post)](https://talk.nervos.org/t/spark-program-capkey-spend-capped-sub-key-covenants-for-browser-dapps-and-ai-agents/11271), [CapKey (repo)](https://github.com/TeeYml/capkey), [FiberPass (post)](https://talk.nervos.org/t/spark-program-fiberpass-spending-permission-infrastructure-for-fiber-network/10679), [FiberPass vault lock](https://github.com/buidlLabs3/fiberpassbackend/tree/main/lockscripts/fiberpass-vault-lock), [Clasp](https://github.com/Enoch208/Clasp), [Trickle](https://github.com/LusoCryptoLabs/trickle), [ServiceSeal](https://talk.nervos.org/t/spark-program-serviceseal-prepaid-utility-passes-on-ckb/11215), [Fiber Offers](https://github.com/nervosnetwork/fiber/discussions/1833)
- Bảo mật và deploy: [iCKB contracts audit](https://talk.nervos.org/t/ickb-contracts-revisited-old-code-new-audit/10225), [Type ID (Script course class 6)](https://docs.nervos.org/docs/script-course/intro-to-script-6)
