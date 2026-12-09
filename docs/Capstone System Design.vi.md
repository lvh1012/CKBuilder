# Tài liệu Phân tích & Thiết kế Hệ thống — CKB Autopay Vault

> **Dự án:** CKB Autopay Vault (Capstone CKBuilder, Tuần 9–12)  
> **Phiên bản tài liệu:** 1.2 (Bản chính thức — Đã hoàn tất kiểm toán kiến trúc & bảo mật độc lập)  
> **Ngày lập:** 2026-12-08  
> **Tài liệu gốc & đối chiếu:** [Capstone Roadmap.vi.md](Capstone%20Roadmap.vi.md), [Capstone Roadmap.en.md](Capstone%20Roadmap.en.md), [capstone-spikes/README.md](capstone-spikes/README.md), [CKBuilder Syllabus.md](CKBuilder%20Syllabus.md), [CKB Builder Handbook.md](CKB%20Builder%20Handbook.md).

**Quy tắc kiểm chứng bắt buộc ("Không có mục nào chưa kiểm chứng"):**
- **`[nguồn]`**: Dữ kiện được kiểm chứng trực tiếp từ nguồn sơ cấp (số hiệu & mục RFC, đường dẫn file/dòng mã nguồn cục bộ trong repo hoặc crate/package đã cài, tài liệu chính thức `docs.nervos.org`, hoặc mã nguồn dự án tham chiếu).
- **`[đã chạy]`**: Dữ kiện được thực thi/tái hiện trực tiếp trên máy ảo kiểm chứng (ghi rõ lệnh và kết quả quan sát trong mục 8.2 và `docs/capstone-spikes/README.md`).
- **Quyết định (Decision)**: Lựa chọn kiến trúc/thiết kế; mỗi quyết định đều dẫn chiếu rõ các dữ kiện `[nguồn]`/`[đã chạy]` làm cơ sở và các khẳng định kiểm thử (test assertion) buộc mã nguồn tuân thủ.

---

## 1. Tổng quan Hệ thống & Phạm vi

### 1.1 Bài toán & Động lực trên CKB Cell Model

Trong mô hình tài khoản (Account Model như EVM), thanh toán định kỳ thường dựa vào cơ chế `approve/allowance` cho một hợp đồng trung gian kéo token từ ví người dùng. Trên Nervos CKB, trạng thái được lưu trong các **Cell** bất biến (mô hình UTXO tổng quát: `capacity`, `lock`, `type`, `data`) và giao dịch chỉ được xác thực khi mọi **Lock Script** của input và mọi **Type Script** của input + output trả về mã thoát `0` `[nguồn: RFC 0022]`. CKB không có cơ chế `approve/allowance` toàn cục; do đó, thu tiền định kỳ theo cách truyền thống thường buộc người dùng ký lại từng chu kỳ, hoặc giao khoá bí mật/quyền giữ tiền cho một dịch vụ tập trung.

**CKB Autopay Vault** giải quyết bài toán này trực tiếp trên L1 bằng một **Lock Script** tự quản (non-custodial):
- **Người đăng ký (Subscriber / Owner)** nạp sẵn **CKB** hoặc một token **xUDT** vào một vault cell với cấu hình bất biến nằm trong `lock.args` (`provider_lock_hash`, `owner_lock_hash`, `amount`, `period_since`).
- **Bất kỳ ai (Keeper permissionless)** đều có thể xây dựng và gửi giao dịch thu đúng `amount` về địa chỉ **Provider** cố định sau mỗi chu kỳ `period_since` block, mà không cần chữ ký của Owner và không thể sửa mức thu, chu kỳ hay người nhận.
- **Owner** có toàn quyền nạp thêm (`topUp`), rút một phần (`partialWithdraw`), hoặc huỷ và rút toàn bộ tài sản (`cancel` / `rescue`) bất kỳ lúc nào mà không cần sự hợp tác của Provider hay Keeper.
- **Đóng vault không cần quyền (`close`)**: khi đã đến hạn thu mà số dư không còn đủ một lần thu, bất kỳ ai cũng có thể đóng vault để hoàn trả 100% capacity dự trữ (và token lẻ nếu có) về đúng Owner.

**Vì sao không thể thay thế bằng chuyển CKB thường hoặc Session Key?**
- *So với chuyển CKB trực tiếp* (phản hồi của hội đồng Spark với ServiceSeal: *"less practical than simply using CKB directly"* `[nguồn: Nervos Talk #11215]`): chuyển CKB thường đòi hỏi ví của người dùng phải trực tuyến và ký tay mỗi chu kỳ; Autopay Vault cho phép thu định kỳ tự động không cần ký lại, ràng buộc hạn mức (`amount`), tần suất (`period_since`) và người nhận (`provider_lock_hash`) ngay tại L1, đồng thời minh hoạ giá trị thực tế qua cổng API HTTP 402.
- *So với Session Key có ngân sách on-chain* (như Owl Pilot `wallet-session-lock` `[nguồn: Birdmannn/owl contracts/wallet-session-lock/src/main.rs:25-26, PILOT_WALLET.md]`): session key cho phép khoá phiên ký mọi giao dịch khớp policy cho tới khi cạn ngân sách tổng hoặc bị thu hồi, không có nhịp chu kỳ `since` và đòi hỏi giữ khoá phiên trực tuyến trên trình duyệt/máy chủ; Autopay Vault không cần bất kỳ khoá uỷ quyền trực tuyến nào để thu tiền.

### 1.2 Mục tiêu, Ngoài phạm vi & Đối chiếu Tiêu chí Capstone

**Quyết định 0 (Phạm vi lõi — chốt 2026-12-06):** Giữ **xUDT trong phần lõi** (không phải stretch), bao gồm **`close` không cần quyền**, cổng **HTTP 402 (`demo-api`)**, **Keeper**, **SDK + CLI `rescue`**, và **Web UI Next.js** (luật cắt tuần W10/W11: nếu trễ tiến độ, cắt UI Next.js trước, giữ CLI + `demo-api` + xUDT vì xUDT là khác biệt kỹ thuật cốt lõi so với CadencePay). Xác nhận với Neon trước mốc 2026-12-13 (báo cáo W7) `[nguồn: docs/Capstone Roadmap.vi.md §2.4, §4]`.

| Hạng mục | Trong phạm vi (In-Scope) | Ngoài phạm vi (Out-of-Scope / Non-Goals) |
|---|---|---|
| Tài sản hỗ trợ | CKB thuần và plain xUDT (RFC 0052, data 16B chuẩn) theo đúng type script `T` của vault | Spore DOB, xUDT extension scripts cần `XudtData` >16B, sUDT cũ, đa token trong cùng một vault cell |
| Cơ chế thời gian | Relative `since`, **chỉ block metric**, `value > 0` (RFC 0017) | Absolute `since`, epoch metric (`EpochNumberWithFraction`), timestamp metric (RFC 0028), lịch thu bù nhiều kỳ quá hạn |
| Khả năng nâng cấp | Deploy bất biến bằng `data2` + `depType: code` (không Type ID trên testnet/mainnet) | Nâng cấp in-place qua Type ID multisig trên testnet/mainnet |
| Ví & Xác thực | `Secp256k1Blake160` (20B args) và MetaMask `OmniLock` auth `0x12` cờ `0x00` (22B args) | JoyID/Passkey (cần thêm `signType` + kiểm toán args riêng), OmniLock ACP/Admin/TimeLock/Supply/`0xFC`, Fiber Network payment channels |
| Lớp ứng dụng | Lock Script Rust `no_std`, `vault-core`, SDK TS + CLI `rescue`, Keeper Node, Demo API 402, Web UI Next.js | Sổ cái thanh toán off-chain, đấu giá MEV cho keeper bên thứ ba, dịch vụ quản lý khoá lưu ký |

**Đối chiếu tiêu chí Capstone (`CKBuilder Syllabus.md` §1, §3 Month 3 & `CKB Builder Handbook.md`):**
- Yêu cầu ứng dụng nhỏ chạy end-to-end trên testnet với README, sơ đồ kiến trúc, video demo 3–5 phút và báo cáo hằng tuần `[nguồn: docs/CKBuilder Syllabus.md:219,245]` → Thiết kế đáp ứng đầy đủ bằng hợp đồng Rust `no_std` triển khai `data2` trên Pudge Testnet, SDK + Keeper + Demo API 402 + UI Next.js (có phương án dự phòng CLI + API nếu cắt UI), kèm `VERIFY.md` và bộ kiểm thử đột biến + `ckb-debugger`.

### 1.3 Các tác nhân (Actors)

| Tác nhân | Vai trò | Mục tiêu | Quyền hạn trên L1 |
|---|---|---|---|
| **Subscriber (Owner)** | Người dùng đăng ký dịch vụ | Nạp sẵn tài sản, nhận quyền truy cập API 402, nạp thêm / rút bớt / huỷ bất kỳ lúc nào | Mở khoá **Owner Mode** bằng bất kỳ input nào mang `owner_lock_hash` (yêu cầu chữ ký của ví Owner) |
| **Provider (Merchant)** | Chủ sở hữu dịch vụ / `demo-api` | Công bố offer (`amount`, `period_since`, token `T`), nhận thanh toán đúng hạn và chỉ cấp quyền khi tiền đã commit | Không có quyền đặc biệt trong Lock Script; chỉ nhận payout về `provider_lock_hash` và xác minh giao dịch đã commit trên chain |
| **Keeper (Relayer / Closer)** | Tiến trình tự động (của Provider hoặc bên thứ ba) | Quét vault đến hạn; gọi `collect` khi đủ số dư hoặc `close` khi cạn số dư | Không cần quyền (permissionless); phải thoả toàn bộ ràng buộc `since`, successor, netting payout/refund và tự trả phí giao dịch |
| **Attacker (Adversary)** | Kẻ tấn công bất kỳ (bao gồm Keeper độc hại, Subscriber gian lận hoặc Provider xấu) | Đánh cắp tiền vault, thu sớm/thu lố, ẩn cell bằng type/data rác, dùng chung 1 payout cho nhiều vault, dùng API miễn phí (Sybil / replay / nạp thêm reset đồng hồ), gây OOM/DoS | Có thể tạo mọi giao dịch tuỳ ý gửi tới node hoặc mọi HTTP request gửi tới `demo-api` |

### 1.4 So sánh Prior Art & Định vị Khác biệt

Toàn bộ các dự án liên quan đã được kiểm tra mã nguồn và trạng thái thực tế vào 2026-12-06 và kiểm lại ngày 2026-12-08 `[nguồn: docs/Capstone Roadmap.vi.md §2.4, §2.6]`:

| Dự án | Thực thi giới hạn ở đâu | Chu kỳ (`period`) | Người nhận cố định L1 | Keeper permissionless | Khác biệt cốt lõi của Autopay Vault |
|---|---|---|---|---|---|
| **CapKey** `[nguồn: TeeYml/capkey contracts/capkey-lock/src/main.rs]` | Lock L1: cap/tx + ngân sách trọn đời (`spent = in - out[0]` gồm fee) | Không | Không | Không (cần input `delegate`) | Autopay dùng `since` theo chu kỳ, khoá cố định `provider`, tách fee khỏi tiền vault, không cần khoá delegate |
| **FiberPass** `[nguồn: buidlLabs3/fiberpassbackend lockscripts/fiberpass-vault-lock/src/main.rs]` | Backend off-chain; Lock không đọc capacity/lock output | Off-chain | Off-chain | Operator | Autopay thực thi toàn bộ luật tiền & chu kỳ trên L1, dùng CCC hiện đại (không Lumos), có CLI `rescue` độc lập |
| **ServiceSeal** `[nguồn: DegenerateAlchemist/service-seal src/session.ts]` | Chỉ TypeScript (không có contract L1) | Không | Không | Không | Autopay có Lock Script L1 thực thụ + demo 402 chứng minh ưu thế so với chuyển CKB tay |
| **Clasp** `[nguồn: Enoch208/Clasp packages/wallet-core/src/engine.ts]` | Policy engine SQLite off-chain + Fiber | Off-chain | Off-chain | n/a | Autopay enforce ở L1 không cần máy chủ lưu ký; học cấu trúc `VERIFY.md` & `What's real vs simplified` |
| **Trickle** `[nguồn: LusoCryptoLabs/trickle packages/stream/src/session.ts]` | Session phía payer (on-chain chỉ có M-of-N custody) | Off-chain | Off-chain | Không | Autopay đặt ràng buộc chu kỳ & người nhận trong Lock Script L1 |
| **Fiber Offers** `[nguồn: nervosnetwork/fiber discussions/1833, spec-v1.md §11, §15]` | Offer ký off-chain; payer tự trả từng lần | Off-chain | Merchant | Không | Autopay cho phép pull tự động bởi keeper mà không cần payer trực tuyến |
| **CadencePay** `[nguồn + đã chạy: Linnnetteseven/ckbuilders cadencepay/src/main.rs commit 8cd6705]` | **Type Script L1** + proxy lock (`HeaderDep` vs `next_claim_block`, lịch tuyệt đối, min 100 block) | Có (tuyệt đối, cho thu bù) | Có (netting) | Có (gồm `close` không ân hạn) | Autopay dùng **Lock Script** (trống ô Type để chứa trực tiếp **xUDT**), **chặn type script & data rác trên payout** (probe trên CadencePay v3 cho thấy payout mang `output-only` type bị chấp nhận và không tiêu được `[đã chạy: cadencepay-probe/]`), có **ân hạn 1 chu kỳ cho `close`**, và cổng **402 theo chu kỳ đã trả** |
| **CKAutomata** `[nguồn: Hallab7/ckb-automata recurring-policy-v2/src/main.rs, Talk #11420]` | `job-lock-v3` + `recurring-policy-v2` (nay tập trung DAO Harvest) | Có (`since`) | Có | Sau thời gian takeover | Autopay tinh gọn một Lock Script duy nhất không cần job cell tách rời, hỗ trợ xUDT trực tiếp |
| **Owl Pilot** `[nguồn: Birdmannn/owl wallet-session-lock/src/main.rs, PILOT_WALLET.md]` | `wallet-session-lock` L1 (session key, ngân sách cộng dồn, ≤16 policy) | Không | Theo policy | Không (cần session key) | Autopay không cần session key trực tuyến và thực thi chu kỳ bằng `since`; học mẫu ràng buộc origin + atomic nonce consume cho HTTP 402 |
| **Autopay Vault** | **Lock Script L1** (`data2`, bất biến) | Relative block `since` | `provider_lock_hash` | **Có (collect & close)** | Gọn, hỗ trợ CKB + xUDT trong cùng một Lock Script, phòng thủ sâu chống đốt token, type/data griefing, Sybil 402 và RBF |

---

## 2. Yêu cầu Hệ thống

### 2.1 Yêu cầu Chức năng (Functional Requirements)

| Mã | Mô tả yêu cầu | Thành phần chịu trách nhiệm |
|---|---|---|
| **FR-01** | Cho phép Owner tạo Vault giữ **CKB thuần** hoặc **xUDT token `T`** với cấu hình cố định `VaultConfig` (88 byte), trả ngay chu kỳ đầu cho Provider trong cùng giao dịch tạo vault, và hoàn lại 100% token xUDT dư về `owner_lock`. | SDK, Web UI |
| **FR-02** | Cho phép bất kỳ Keeper nào thực hiện `collect` sau tối thiểu `period_since` block kể từ block commit của vault cell hiện tại, thu đúng `amount` (`> 0`, netting) về `provider_lock_hash` và tạo successor tại `Output[0]`. | Lock Script, `vault-core`, Keeper, SDK |
| **FR-03** | Ở chế độ xUDT, `collect` phải bảo toàn chính xác `successor_tokens == input_tokens - amount`, giữ nguyên capacity CKB của vault, ép data đúng 16 byte trên vault/successor/payout `T`, và bảo đảm Provider nhận ròng `>= amount` bằng đúng token `T` (đếm mọi input `T` `>= 16B`). | Lock Script, `vault-core`, Keeper |
| **FR-04** | Cho phép Owner mở khoá **Owner Mode** (thông qua input mang `owner_lock_hash`) để `topUp`, `partialWithdraw`, hoặc `cancel` một hay nhiều vault trong cùng giao dịch. Mọi thao tác xUDT (`createVault`/`topUp`/`cancel`) phải bảo toàn 100% token dư về `owner_lock` (không đốt). | Lock Script, SDK, Web UI |
| **FR-05** | Cung cấp công cụ CLI `rescue` độc lập chỉ cần RPC endpoint và khoá riêng của Owner để rút toàn bộ tài sản khỏi vault ngay cả khi Keeper, Demo API và Web UI ngừng hoạt động. | SDK / CLI `rescue` |
| **FR-06** | Cho phép bất kỳ ai thực hiện `close` không cần quyền khi (a) không có input của Owner, (b) đã qua tối thiểu `period_since` block (ân hạn 1 chu kỳ), và (c) số dư khả dụng nhỏ hơn `amount`; hoàn trả `>= input_cap` (và `>= input_tokens` ở chế độ xUDT trên output 16B) về `owner_lock_hash` mà không tạo output vault. Với vault xUDT còn `0` token, cho phép hoàn CKB thuần rỗng data. | Lock Script, `vault-core`, Keeper, SDK |
| **FR-07** | Keeper tự động quét vault on-chain bằng raw JSON-RPC `get_cells` (lấy trực tiếp `block_number` và bỏ qua `ClientCacheMemory`), lọc chính xác token `T` và thông số offer, thực thi `collect`/`close` tuần tự, tự động gộp payout xUDT vào cell `T` 16B sạch của Provider (hoặc fallback tạo cell `T` mới bằng fee key khi Provider có 0 cell `T`), và tra preimage `owner_lock` trên chain cho `close`. | Keeper |
| **FR-08** | SDK chỉ chấp nhận `owner_lock` nằm trong allowlist an toàn (`Secp256k1Blake160` 20B và `OmniLock` `0x12` cờ `0x00` 22B), cấm ACP cho `provider_lock`, chủ động chọn input CKB thuần tại `owner_lock` và trả tiền thối qua `completeFeeChangeToLock`, kiểm tra `amount` tối thiểu động (`providerLock.occupiedSize` cho CKB; `> 0` cho xUDT) và `period >= 100` block cho offer. | SDK |
| **FR-09** | `demo-api` cung cấp `GET /premium` theo giao thức HTTP 402: trả `402` kèm offer & nonce (`Cache-Control: no-store`); chỉ trả `200` + session token HMAC khi chữ ký khớp canonical message ràng buộc `DEMO_API_ORIGIN`, nonce chưa dùng và có khoản thanh toán hợp lệ đã commit (kiểm bằng `getTransactionNoCache`) của đúng caller trong cửa sổ `(effectiveTip - (N + G), effectiveTip]`. | Demo API |
| **FR-10** | Hỗ trợ xác thực HTTP 402 cho hai phương thức chữ ký tương ứng allowlist: `CkbSecp256k1` (CLI/devnet) và `EvmPersonal` (MetaMask `OmniLock 0x12`). | Demo API, SDK, Web UI |
| **FR-11** | Web UI kết nối MetaMask qua `@ckb-ccc/connector-react`, hiển thị rõ điều khoản offer, số kỳ trả được và đếm ngược chu kỳ (từ `get_cells.block_number`), cảnh báo deadlock 0-cell ở `owner_lock`, cảnh báo nạp thêm ngoài cửa sổ `G`, và cung cấp góc nhìn Provider. | Web UI |
| **FR-12** | Hỗ trợ đồng bộ chắc chắn sau giao dịch (`createVault`, `collect`): chờ commit bằng `getTransactionNoCache` với phát hiện sớm trạng thái `rejected` và đối chiếu `get_indexer_tip >= tx.blockNumber` trước khi gọi lại API. | SDK, Keeper, Web UI |

### 2.2 Yêu cầu Phi chức năng (Non-Functional Requirements)

| Mã | Nhóm | Chỉ tiêu định lượng / Bắt buộc | Cách kiểm chứng |
|---|---|---|---|
| **NFR-01** | Bảo mật On-chain | **100% mutation kill** trên `vault-core` (`cargo mutants`: 0 missed) và 100% bảng đột biến tay M1–M8 trên lớp syscall; mọi đường dẫn từ chối trả về error code riêng biệt. | `cargo mutants` (`30/30` trên nguyên mẫu `[đã chạy]`), `ckb-testtool` |
| **NFR-02** | Bất biến & Không tin cậy | Binary triển khai trên testnet/mainnet ghim cố định bằng `data2` (data hash), không dùng Type ID; không hardcode `code_hash` xUDT theo mạng trong binary. | `offckb deploy` không cờ `--type-id` `[đã chạy]` |
| **NFR-03** | Chống DoS CKB-VM & Hiệu năng | **0 cấp phát heap** trên toàn bộ luồng duyệt input/output (`load_cell_type_hash`, stack `[u8; 48]` cho `code_hash`, `load_amount_16_exact`/`load_amount_16_prefix`). Cycles cho xUDT collect < 200,000 cycles (nguyên mẫu đạt **58,372 / 66,059 cycles** trên Rust 1.100.0 `[đã chạy]`, nhỏ hơn >1000× so với `MAX_CYCLES = 70,000,000`). | `ckb-testtool` + `ckb-debugger -f` + `offckb debug` |
| **NFR-04** | Chống DoS Off-chain (402 API) | Thời gian truy vấn indexer O(1) trước spam lịch sử cũ (`order: "desc"` + dừng sớm + `MAX_TXS_PER_CHECK`, không `blockRange` trên RocksDB); lọc `outputs` trước khi resolve input; trần `MAX_INPUTS_PER_TX` & `MAX_RPC_RESOLVES_PER_CHECK`; giới hạn request body `<= 4 KB`; kho nonce giới hạn dung lượng trả `429` khi đầy (không đuổi nonce còn hạn). | Unit & load tests `demo-api` |
| **NFR-05** | Độ tin cậy & Phục hồi | Keeper gửi tối đa 1 tx in-flight/chu kỳ poll, tự phục hồi sau RBF / eviction bằng `client.cache.clear()`, chịu lỗi khi gặp vault ngoài SDK thiếu preimage `owner_lock` (log & skip, không crash vòng lặp). | Integration tests devnet + chaos RBF tests |
| **NFR-06** | An toàn Reorg & Indexer Lag | `demo-api` dùng `getTransactionNoCache` kiểm trạng thái `committed` ở mọi request (session token không bỏ qua kiểm tra cửa sổ `N + G`), tính cửa sổ theo `effectiveTip = min(nodeTip, indexerTip)`, và LRU cache chỉ lưu **tx body bất biến** (`txHash → { outputs, outputsData }`). | Code review & unit test `demo-api` |
| **NFR-07** | Khả năng tái lập | Ghim phiên bản công cụ (`VERSIONS.md`, `rust-toolchain.toml` Rust 1.95.0 khớp CI), `VERIFY.md` cho phép bên thứ ba kiểm lại mọi tx hash testnet & test suite mà không cần đọc toàn bộ mã nguồn. | GitHub Actions CI + kiểm thử sạch |
| **NFR-08** | Quản lý bí mật | Khoá riêng của Keeper (`FEE_PRIVKEY`, `PROVIDER_PRIVKEY`) và `DEMO_API_HMAC_SECRET` (`>= 32B`, fail-fast khi thiếu) chỉ nạp từ biến môi trường (`.env` nằm trong `.gitignore`), không bao giờ commit hoặc lộ trong log. | CI secret check + `.gitignore` |

### 2.3 Ràng buộc Nền tảng & Dữ kiện đã Kiểm chứng

Mọi quyết định thiết kế trong tài liệu này đứng trên các dữ kiện nền tảng đã được kiểm chứng từ nguồn gốc hoặc chạy thực tế:

1. **Cấu trúc & xác thực `since` `[nguồn: RFC 0017, RFC 0028, ckb-verification 1.2.1 SinceVerifier::verify, ckb-std-1.1.0/src/since.rs:8-87,120-137]` `[đã chạy: s1.cjs, s1c.cjs]`**:
   - 8 bit cao là cờ (`0xff00_0000_0000_0000`), 56 bit thấp là giá trị (`0x00ff_ffff_ffff_ffff`). Bit 63 = `1` (relative); bit 62–61 = metric (`00` block, `01` epoch, `10` timestamp, `11` không hợp lệ); bit 60–56 là 5 bit dự trữ (`0x1f00_0000_0000_0000`) bắt buộc bằng `0`.
   - `Since::partial_cmp` trong `ckb-std` 1.1.0 (`since.rs:120-137`) **không gọi `flags_is_valid()`** và che bit dự trữ bằng `VALUE_MASK`, nên trả `Some(Equal)` cho `since` có bit 56 bật `[nguồn + đã chạy]`. Lock Script bắt buộc tự gọi `flags_is_valid()`.
   - Giá trị timestamp được node (`ckb-verification`) và `ckb-std` (`since.rs:84`) nhân `1000` (giây → ms) `[nguồn]`.
   - **Mempool proposal window `[nguồn: ckb-script 1.2.1 verify_env.rs, ckb-chain-spec TX_PROPOSAL_WINDOW = ProposalWindow(2, 10)]` `[đã chạy: s1.cjs]`**: Node kiểm tx vào mempool theo block dự kiến commit `tip + 1 + proposal_window.closest() = tip + 3`. Với relative block `since = N`, tx bị từ chối bằng `Immature(Inputs[0])` khi `tip - base <= N - 4`, được mempool nhận từ `tip = base + N - 3`, và commit sớm nhất ở block `base + N`.
   - **CCC viết lại `since` `[đã chạy: s1c.cjs]`**: `Since.from(x).toNum()` của CCC loại bỏ bit dự trữ và ném lỗi với metric `11`, nên các test tấn công `since` sai cờ phải tạo bằng `u64` thô trong `ckb-testtool` hoặc raw JSON-RPC.
   - **Hạn chế của `ckb-testtool` 1.1.1 `[nguồn: ckb-testtool-1.1.1/src/context.rs:433-455]`**: `verify_tx` chỉ chạy `OutputsDataVerifier` và các script với tip cố định `HeaderBuilder::default().number(0)`; nó **không chạy `SinceVerifier` và `CapacityVerifier`**. Do đó bắt buộc có integration test trên node devnet thật (W11) và dùng `checked_add`/`u128` khi cộng capacity.

2. **Mô hình thực thi Script, `hash_type` Meepo & Capacity `[nguồn: RFC 0022, RFC 0051, docs.nervos.org capacity]`**:
   - Lock Script **chỉ chạy cho inputs** (không bao giờ chạy khi tạo output); Type Script chạy cho cả inputs và outputs; các input có cùng script được gom thành một **Script Group** chạy một lần và nhìn thấy toàn bộ giao dịch `[nguồn: RFC 0022]`.
   - `hash_type` theo RFC 0051 (CKB Edition Meepo 2024, kích hoạt testnet epoch 9,690 ngày 2024-10-25, mainnet epoch 12,293 ngày 2025-07-01): `data` (`0x00`) → VM 0, `type` (`0x01`) → VM 2, `data1` (`0x02`) → VM 1, `data2` (`0x04`) → VM 2 `[nguồn: RFC 0051]` `[đã chạy: CCC Script.toBytes()]`.
   - Dung lượng chiếm dụng: `occupied_bytes = 8 (capacity) + (32 + 1 + lock.args.len()) + (type ? 32 + 1 + type.args.len() : 0) + data.len()`, tỷ lệ `1 CKB = 1 byte` (`1 CKB = 10^8 shannons`) `[nguồn: RFC 0022]`.

3. **xUDT (RFC 0052) & sUDT (RFC 0025) `[nguồn + đã chạy: xudt-vault/]`**:
   - 16 byte đầu của `cell_data` là `amount` kiểu `u128` little-endian; bytes sau byte 16 (tuỳ chọn) là `XudtData` cho extension scripts `[nguồn: RFC 0052]`.
   - Luật bảo toàn sUDT/xUDT cho phép **đốt token** (`sum(inputs) >= sum(outputs)`), chỉ từ chối lạm phát (mã lỗi `-52` trong binary xUDT devnet `[đã chạy: xudt-vault/]`).
   - `code_hash` & `hash_type` của xUDT khác nhau giữa các mạng `[nguồn: @ckb-ccc/core 1.24.0 clientPublicMainnet.advanced.ts:140-156, clientPublicTestnet.advanced.ts:140-162; week-5/src/simple-lock/deployment/system-scripts.json:79-97]`:
     - **Devnet (offckb 0.4.13)**: `0x1a1e4fef34f5982906f745b048fe7b1089647e82346074e0f32c2ece26cf6b1e`, `hash_type: "type"`.
     - **Testnet (Pudge)**: `0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb`, `hash_type: "type"`.
     - **Mainnet (Mirana)**: `0x50bd8d6680b8b9cf98b73f3c08faf8b2a21914311954118ad6609be6e78a1b95`, `hash_type: "data1"` (zero-lock bất biến theo RFC 0052).

4. **OmniLock (RFC 0042) & CCC 1.24.0 `[nguồn: RFC 0042, @ckb-ccc/core 1.24.0]` `[đã chạy: r5-offchain-checks.cjs, week-4/report.md]`**:
   - OmniLock lưu phương thức xác thực và các chế độ mở rộng ngay trong `args` dưới **cùng một `code_hash`** (`0xf329effd...7752cb` testnet, `0x9b819793...2b6f26` mainnet): `<21B auth: 1B flag + 20B content> <1B omnilock_flags> [optional mode args]`.
   - Cờ `omnilock_flags`: bit `0x01` = Administrator mode (AdminList cell mở khoá được không cần chủ ví, bỏ qua ACP/TimeLock/Supply), bit `0x02` = Anyone-Can-Pay (ACP, RFC 0026 — ai cũng có thể đưa cell vào input nếu hoàn lại >= số cũ), bit `0x04` = Time-lock, bit `0x08` = Supply mode `[nguồn: RFC 0042]`.
   - Auth flag `0x12` = Ethereum Personal Sign (`"CKB transaction: 0x" + hex(sighash_all)`); auth flag `0x01` = Ethereum cũ; auth flag `0xFC` = uỷ quyền qua `owner_lock` blake160 (mở khoá không cần chữ ký trực tiếp của chính OmniLock) `[nguồn: RFC 0042]`.
   - `SignerEvm.getAddressObjs()` (`signer/evm/signerEvm.ts:51-90`) trả 3 lock: OmniLock `0x12`, OmniLock `0x01`, và `PWLock`; `SignerCkbPublicKey.getAddressObjs()` (`signer/ckb/signerCkbPublicKey.ts:59-92`) trả `Secp256k1Blake160` và tối đa 10 lock `AnyoneCanPay` `[nguồn]`.
   - `Client` CCC 1.24.0 bật mặc định `ClientCacheMemory` (`client.ts:69`), `sendTransaction` đánh dấu input unusable & output chưa commit usable (`client.ts:1035`), `findCells` trả cell trong cache trước (`client.ts:558-561`), `getTransaction` luôn gọi RPC trước rồi **rơi về `ClientCacheMemory` nếu node trả `undefined`** (vd sau reorg/eviction, `client.ts:1060-1071`, nên `demo-api` & `waitForCommitAndIndexer` bắt buộc dùng `getTransactionNoCache`), `waitTransaction` mặc định timeout `60_000` ms và không dừng sớm khi `status === "rejected"` (`client.ts:1139-1181`), và không có hàm `getIndexerTip` (`undefined`) `[nguồn + đã chạy: r5-offchain-checks.cjs]`.
   - RocksDB indexer tích hợp trong CKB (`ckb/util/indexer/src/service.rs:473-545`) lọc `filter.block_range` bằng vòng lặp `continue` duyệt toàn bộ lịch sử key thay vì seek; `IndexerRange` là nửa mở `[start, end)` (`ckb-jsonrpc-types` 1.2.1 `indexer.rs:93-128`), và `filter.script` trên cell so khớp theo **tiền tố (prefix)** `[nguồn + đã chạy: r1-token-filter.cjs]`.

5. **Phiên bản chuỗi công cụ mục tiêu `[nguồn + đã chạy]`**:
   - Môi trường spike/devnet ghim: `ckb 0.208.0`, `offckb 0.4.13` (lưu ý: `offckb 0.5.0` đã có mặt và vẫn mặc định `defaultCKBVersion = '0.208.0'`, nhưng devnet của 0.5.0 thêm contract Fiber vào genesis nên cần sinh lại `system-scripts.json` nếu nâng), `@ckb-ccc/core 1.24.0`, `@ckb-ccc/shell 1.4.0`, `@ckb-ccc/connector-react 2.3.1`, `ckb-std 1.1.0`, `ckb-testtool 1.1.1`, `moleculec 0.9.2`, `ckb-debugger 1.1.2`, `cargo-mutants 27.1.0`.
   - CI theo `ckb-script-templates`: Rust `1.95.0` trên Ubuntu + `clang 18+` (máy ảo kiểm chứng dùng `Ubuntu clang 18.1.3` `[đã chạy]`; trên máy dev chạy spike gốc dùng clang 14 áp dụng workaround `CLANG=clang PATH=/usr/lib/llvm-14/bin:$PATH` `[đã chạy: capstone-spikes/README.md]`).

---

## 3. Kiến trúc Tổng thể (System Architecture)

### 3.1 Sơ đồ Kiến trúc Hệ thống

```mermaid
flowchart TB
    subgraph ClientZone["Vùng Tin cậy: Subscriber / Trình duyệt & CLI"]
        UI["Web UI (Next.js + CCC Connector)"]
        Wallet["Ví tự quản (MetaMask OmniLock 0x12 / Secp256k1)"]
        RescueCLI["CLI rescue (Độc lập)"]
        SDK["TypeScript SDK (@autopay/sdk)"]
        UI --> SDK
        UI --> Wallet
        RescueCLI --> SDK
    end

    subgraph ProviderZone["Vùng Dịch vụ: Provider"]
        DemoAPI["Demo API HTTP 402 (Nonce + HMAC + Verifier)"]
        Keeper["Keeper Bot (Sequential Collect/Close)"]
        ProviderKeys["Keeper Env (FEE_PRIVKEY, PROVIDER_PRIVKEY)"]
        Keeper --> ProviderKeys
        Keeper --> SDK
    end

    subgraph ChainZone["Vùng Đồng thuận: Nervos CKB L1 (Trustless)"]
        RPC["CKB Node JSON-RPC & Built-in Indexer"]
        LockBin["Autopay Vault Lock Script (RISC-V VM2, data2)"]
        VaultCore["Pure Core (vault-core no_std)"]
        XudtBin["xUDT Type Script (RFC 0052)"]
        VaultCell["Vault Cell (CKB / xUDT)"]
        LockBin --> VaultCore
        VaultCell -. "lock" .-> LockBin
        VaultCell -. "type (xUDT mode)" .-> XudtBin
        RPC --> VaultCell
    end

    UI -- "1. GET /premium (402 / 200)" --> DemoAPI
    SDK -- "2. Gửi tx & đọc trạng thái" --> RPC
    Keeper -- "3. raw get_cells / sendTransaction" --> RPC
    DemoAPI -- "4. findTransactions (desc) / getTransactionNoCache / get_indexer_tip" --> RPC
```

### 3.2 Ranh giới Tin cậy (Trust Boundaries)

1. **L1 Consensus Boundary (Không cần tin cậy ai — Trustless)**:
   - Mọi quy tắc bảo toàn tiền gốc (`amount`, `period_since`, `provider_lock_hash`, `owner_lock_hash`, bảo toàn xUDT, chống type/data griefing, chống double-counting xuyên group/xuyên deploy) được thực thi bởi **Autopay Vault Lock Script** (và **xUDT Type Script** khi dùng token) trên CKB-VM v2.
   - *Ranh giới giới hạn của L1*: Lock Script không chạy khi tạo output `[nguồn: RFC 0022]`, không kiểm chứng được bản chất code của `owner_lock` (chỉ thấy hash 32B) và không kiểm chứng được `type` của vault có thật là xUDT không có extension độc hại hay không. Các bảo vệ này nằm ở ranh giới SDK và Provider.
2. **Subscriber Wallet Boundary (Tự quản — Self-Custodial)**:
   - Khoá riêng của Subscriber không bao giờ rời ví (MetaMask hoặc CLI cục bộ). Mọi thao tác tạo vault, nạp thêm, rút, huỷ, cứu hộ và ký challenge 402 đều do Subscriber ký trực tiếp.
   - Người dùng tin cậy UI/SDK ở mức hiển thị đúng điều khoản offer và kiểm tra allowlist `owner_lock`; nếu muốn không tin UI, người dùng luôn có thể dùng CLI `rescue` độc lập trực tiếp tới một CKB RPC node bất kỳ.
3. **Keeper Boundary (Không cần tin cậy về tính đúng đắn, có vai trò Liveness)**:
   - Keeper không thể đánh cắp tiền, thu sớm, thu quá mức hay gửi payout mang type/data rác (bị L1 chặn).
   - Trong triển khai demo, Keeper của Provider giữ `FEE_PRIVKEY` (chỉ chứa CKB trả phí & tạo cell fallback) và `PROVIDER_PRIVKEY` (chỉ dùng để ký gộp cell xUDT `T` nhằm tiết kiệm 142–148 CKB capacity mỗi lần thu). Hai khoá này tách biệt hoàn toàn (`fee_lock != provider_lock`) để không làm fail netting ở chế độ CKB (Quyết định 7).
4. **Demo API Boundary (Bên xác minh cấp quyền của Provider)**:
   - Không tin bất kỳ trường nào client gửi lên (`message`, `Origin`/`Host` header, `signType` tuỳ ý, `vault_outpoint` tự khai). Tự dựng canonical message từ `DEMO_API_ORIGIN` tĩnh, kiểm chữ ký và tự truy vấn L1 xác minh giao dịch thanh toán đã `committed`.
5. **CKB Node / Indexer Boundary**:
   - Provider (Demo API & Keeper) nên trỏ tới CKB Full Node của chính mình hoặc RPC đáng tin cậy; lưu ý độ trễ giữa node tip (`get_tip_block_number`) và indexer tip (`get_indexer_tip`) cũng như khả năng reorg nông trên PoW.

### 3.3 Phân rã Thành phần & Cấu trúc Monorepo

| Thành phần | Đường dẫn đề xuất | Công nghệ | Trách nhiệm chính |
|---|---|---|---|
| **Molecule Schema** | `capstone/schema/vault.mol` | Molecule 0.9.2 | Nguồn chân lý duy nhất cho `VaultConfig` (88B), sinh code Rust `no_std` và TypeScript |
| **Pure Core** | `capstone/contracts/vault-core/` | Rust `#![no_std]` (`ckb-std` 1.1.0 `default-features = false`) | Hàm xác thực thuần trên struct dữ liệu (`check_since_and_amount`, `check_collect_*`, `check_close_*`); chạy unit test trên host & `cargo-mutants` 100% kill |
| **Lock Binary** | `capstone/contracts/autopay-vault-lock/` | Rust `#![no_std]` RISC-V (`riscv64imac-unknown-none-elf`) | Lớp syscall mỏng 0-heap đọc transaction fields, kiểm đếm vault inputs/outputs & netting, gọi `vault-core` |
| **Contract Tests** | `capstone/tests/` | Rust + `ckb-testtool` 1.1.1 + binary `xudt` thật | Bộ test happy path + ≥42 test tấn công & args cấu hình sai + `dump_tx` cho `ckb-debugger` |
| **TypeScript SDK & CLI** | `capstone/packages/sdk/` | TypeScript + `@ckb-ccc/core` 1.24.0 | Codec 88B, allowlist `owner_lock`, builder (`createVault`, `topUp`, `partialWithdraw`, `cancel`, `collect`, `close`, `listVaults*` qua raw `get_cells`), helper đồng bộ `get_indexer_tip`, CLI `rescue` |
| **Keeper Service** | `capstone/keeper/` | Node.js + `@ckb-ccc/shell` 1.4.0 | Vòng lặp tuần tự quét bằng raw `get_cells` (có `block_number`), xử lý gộp xUDT 2-signer + fallback, tra preimage `owner_lock` cho `close`, phục hồi RBF (`cache.clear()`) |
| **Demo API 402** | `capstone/demo-api/` | Node.js HTTP/Express + `@ckb-ccc/core` + Node `crypto` | Cổng `GET /premium` HTTP 402, CORS preflight, kho nonce chống flood (`429`), xác thực `CkbSecp256k1` & `EvmPersonal`, HMAC session, xác minh thanh toán L1 theo Quyết định 9 |
| **Web UI** | `capstone/app/` | Next.js + `@ckb-ccc/connector-react` 2.3.1 | Giao diện Subscriber (kết nối MetaMask OmniLock `0x12`, tạo/nạp/rút/huỷ vault, gọi API 402) & Provider dashboard |

---

## 4. Thiết kế On-chain & Mô hình Dữ liệu

### 4.1 Molecule Schema & Cấu trúc `VaultConfig` (88 byte)

**Quyết định 1 (Schema & Prefix Indexing):** Toàn bộ tham số của vault được đóng gói trong `lock.args` dưới dạng một Molecule `struct` cố định dài **88 byte**, với `provider_lock_hash` đứng đầu `[nguồn: docs/Capstone Roadmap.vi.md §3 QĐ 1]` `[đã chạy: docs/capstone-spikes/s6-molecule-nostd/, s23.cjs]`.

```mol
// schema/vault.mol
array Byte32 [byte; 32];
array Uint64 [byte; 8];
array Uint128 [byte; 16];

struct VaultConfig {
    provider_lock_hash: Byte32,
    owner_lock_hash: Byte32,
    amount: Uint128,
    period_since: Uint64,
}
```

| Offset (byte) | Độ dài | Trường | Kiểu & Mã hoá | Ý nghĩa & Cơ sở kiểm chứng |
|---|---|---|---|---|
| `0..32` | 32 B | `provider_lock_hash` | `Byte32` (blake2b-256 `Script.hash()`) | Đặt ở byte 0 để Keeper tìm mọi vault của Provider bằng indexer `scriptSearchMode: "prefix"` với `args = provider_lock_hash` `[đã chạy: s23.cjs]`. |
| `32..64` | 32 B | `owner_lock_hash` | `Byte32` (blake2b-256 `Script.hash()`) | Đặt liền sau provider để hỗ trợ tìm kiếm cặp `(provider, owner)` theo tiền tố 64B khi cần; xác định chủ sở hữu mở khoá Owner Mode và nhận tiền hoàn khi `close`. |
| `64..80` | 16 B | `amount` | `Uint128` little-endian | Khớp chính xác miền `u128` của xUDT (RFC 0052), cho phép thu token 18 chữ số thập phân lớn hơn `u64::MAX` (ví dụ `20 × 10^18`) `[đã chạy: s6-molecule-nostd/, xudt-vault/lock/]`. Ở chế độ CKB biểu diễn shannons (`1 CKB = 10^8 shannons`). |
| `80..88` | 8 B | `period_since` | `Uint64` little-endian (encoding RFC 0017) | Chu kỳ tối thiểu giữa hai lần thu: bit 63 = `1` (relative), bit 62–61 = `00` (block metric), bit 60–56 = `00000`, bit 55–0 = số block `N > 0` (ví dụ `100` block = `0x8000_0000_0000_0064`). |

- **Kiểm chứng build & layout `[đã chạy: scratch/s6-molecule-nostd]`**: `moleculec 0.9.2` sinh `VaultConfigReader::TOTAL_SIZE = 88`, biên dịch sạch cho target `riscv64imac-unknown-none-elf` (edition 2024, `molecule` `default-features = false`), `from_slice` từ chối mọi độ dài khác 88 byte, đọc chính xác `20 × 10^18` ở `[64..80]`.
- **Khẳng định kiểm thử bắt buộc**: Test Rust & TS xác nhận byte offset `0/32/64/80`, round-trip `20 × 10^18`, và từ chối độ dài 87B / 89B (`Error::BadArgs`).

### 4.2 Kinh tế học Capacity & Bảng Dung lượng Chiếm dụng

Theo RFC 0022 `[nguồn]` và kiểm chứng trực tiếp bằng `ccc.CellOutput.from(...).occupiedSize` của `@ckb-ccc/core` 1.24.0 `[đã chạy]`:
$$\text{occupied\_bytes} = 8 + (32 + 1 + |\text{lock.args}|) + \mathbf{1}_{\text{type}} \cdot (32 + 1 + |\text{type.args}|) + |\text{data}|$$

| Loại Cell | `lock.args` | `type.args` | `data` | Occupied Capacity (CKB) | Ghi chú |
|---|---:|---:|---:|---:|---|
| **Vault — CKB Mode** | 88 B (`VaultConfig`) | Không | 0 B | **129 CKB** | Khoản dự trữ cố định nằm lại trong successor cho tới khi `cancel`/`close` |
| **Vault — xUDT (32B args)** | 88 B (`VaultConfig`) | 32 B (issuer hash) | 16 B (`u128`) | **210 CKB** | Dự trữ CKB không đổi qua mọi lần `collect` |
| **Vault — xUDT (36B args)** | 88 B (`VaultConfig`) | 36 B (issuer + 4B flags) | 16 B (`u128`) | **214 CKB** | Chuẩn `issueToken` (`week-4/src/xudt/lib.ts:31`) |
| **Payout / Refund — Secp256k1 (CKB)** | 20 B (`blake160`) | Không | 0 B | **61 CKB** | Ngưỡng `amount` tối thiểu CKB mode cho Provider dùng Secp256k1 |
| **Payout / Refund — OmniLock `0x12` (CKB)** | 22 B (`0x12‖20B‖0x00`) | Không | 0 B | **63 CKB** | Ngưỡng `amount` tối thiểu CKB mode cho Provider dùng MetaMask OmniLock `0x12` |
| **Payout / Refund — Secp256k1 (xUDT 32B/36B)** | 20 B | 32 B / 36 B | 16 B | **142 / 146 CKB** | Capacity cần có nếu tạo payout cell `T` mới (gộp vào cell sẵn có tốn 0 CKB mới) |
| **Payout / Refund — OmniLock `0x12` (xUDT 32B/36B)** | 22 B | 32 B / 36 B | 16 B | **144 / 148 CKB** | Tương ứng cho ví MetaMask OmniLock `0x12` |

**Công thức số chu kỳ thu tối đa (hiển thị trên UI & kiểm trong SDK):**
- Chế độ CKB (nạp `C` shannons vào vault cell):
  $$\text{charges\_remaining} = \left\lfloor \frac{C - 129 \times 10^8}{\text{amount}} \right\rfloor \quad (\text{khi } C \ge 129 \times 10^8)$$
- Chế độ xUDT (nạp `T_init` đơn vị token vào vault cell có capacity `210` hoặc `214 CKB`):
  $$\text{charges\_remaining} = \left\lfloor \frac{T_{\text{init}}}{\text{amount}} \right\rfloor$$

### 4.3 Máy trạng thái Vault (State Machine)

```mermaid
stateDiagram-v2
    [*] --> Active: "Create Vault (Owner ky + tra ky 1)"

    Active --> Active: "Collect (Non-owner, since >= period, du so du)"
    Active --> Active: "Top-up / Partial Withdraw (Owner mode, reset dong ho since)"

    Active --> Closed: "Cancel / Rescue (Owner mode, rut 100% CKB & xUDT)"
    Active --> Closed: "Close (Non-owner, since >= period, so du < amount, hoan 100% ve Owner)"

    Closed --> [*]
```

*Ghi chú bất biến của máy trạng thái:*
- Trạng thái `Active` đại diện cho đúng một live cell mang `vault_lock` (tạo mới mỗi lần chuyển trạng thái vì Cell là bất biến theo UTXO).
- Không có chuyển trạng thái `Active → Active` bằng Owner Mode được phép tính là khoản thanh toán hợp lệ tại `demo-api` nếu không trả ròng `>= amount` cho Provider (Quyết định 9).
- Trạng thái `Collect` và `Close` là **loại trừ lẫn nhau hoàn toàn** (xem mục 4.5.2).

### 4.4 Đặc tả 6 Transaction Blueprints

Mọi blueprint dưới đây chỉ định chính xác thành phần giao dịch cần tạo off-chain và xác thực on-chain. Ký hiệu: `V` = vault lock (`code_hash = VAULT_DATA_HASH`, `hash_type = data2`, `args = VaultConfig`), `O` = `owner_lock`, `P` = `provider_lock`, `F` = `fee_lock` của Keeper (`F != P`), `T` = xUDT type script của offer.

#### BP-1: `Create Vault` (Chế độ CKB & xUDT — Quyết định 5, 9)

| Trường | Chế độ CKB | Chế độ xUDT |
|---|---|---|
| **Inputs** | `>= 1` cell **CKB thuần** của `O` (`since = 0`, đảm bảo preimage `O` trên chain cho `close`); thêm cell CKB thuần khác của Owner nếu cần đủ capacity + phí | `>= 1` cell **CKB thuần** của `O` (preimage `O`); `>= 1` cell xUDT `T` của Owner chứa `>= T_vault + amount` |
| **Outputs** | `[0]` Vault: `lock = V`, `type = None`, `cap = reserve(129) + k * amount`, `data = 0x`<br>`[1]` Kỳ 1: `lock = P`, `type = None`, `cap = amount`, `data = 0x`<br>`[2]` Change (nếu có): `lock = O`, `type = None`, `data = 0x` | `[0]` Vault: `lock = V`, `type = T`, `cap = 210/214 CKB`, `data = u128_le(k * amount)`<br>`[1]` Kỳ 1: `lock = P`, `type = T`, `cap = 142/146/148 CKB`, `data = u128_le(amount)`<br>`[2]` Token change (nếu dư token): `lock = O`, `type = T`, `data = u128_le(rem)`<br>`[3]` CKB change (nếu có): `lock = O`, `type = None`, `data = 0x` |
| **CellDeps** | Dep của lock `O` | Dep của lock `O` + Dep của `KnownScript.XUdt` |
| **Since** | `0` trên mọi input | `0` trên mọi input |
| **Witnesses** | Chữ ký của `O` (85B OmniLock / 65B Secp256k1) | Chữ ký của `O` |
| **Kiểm soát L1** | Lock `V` **không chạy** (output); chỉ lock `O` chạy | Lock `O` + Type `T` chạy (`sum_in(T) >= sum_out(T)`) |

#### BP-2: `Collect` — Chế độ CKB (Quyết định 2, 3, 4, 7)

| Trường | Quy cách bắt buộc |
|---|---|
| **Inputs** | `[0]` Vault cell live `V` (`type = None`, `data = 0x`, `cap = C_in >= 129 CKB + amount`) với **`since = period_since`** (hoặc `>= period_since`, cùng cờ relative block)<br>`[1..]` Cell CKB thuần của Keeper `F` (`F != P`, `since = 0`) để trả phí (và bù capacity nếu cần) |
| **Outputs** | **`[0]` Successor (bắt buộc ở index 0)**: `lock = V` (giống hệt `code_hash`, `hash_type`, `args`), `type = None`, `data = 0x`, `cap = C_in - amount`<br>`[1]` Payout: `lock = P`, `type = None`, `data = 0x`, `cap = amount` (`>= 61 / 63 CKB`)<br>`[2]` Fee change (nếu có): `lock = F`, `type = None`, `data = 0x`, `cap = C_fee_in - tx_fee` |
| **CellDeps** | `Vault Lock` (`depType: "code"`) + Dep của lock `F` |
| **Witnesses** | `[0]` `0x` (Vault Lock không đọc witness); `[1]` Chữ ký của `F` |
| **Ràng buộc đặc biệt** | `F` **bắt buộc khác `P`** (nếu lấy phí từ cell của `P`, netting `P_out - P_in = amount - fee < amount` → `Error::Underpaid` `[nguồn: Roadmap §2.3 #12]`). Không có input hay output vault nào khác trên toàn bộ giao dịch. |

#### BP-3: `Collect` — Chế độ xUDT (2 biến thể: Gộp 2-signer vs Fallback — Quyết định 7, 10)

| Trường | Biến thể A: Gộp vào cell `T` sẵn có của Provider (Mặc định) | Biến thể B: Fallback (Provider có 0 cell `T` sạch live hoặc Keeper bên thứ ba) |
|---|---|---|
| **Inputs** | `[0]` Vault cell `V` (`type = T`, `cap = C_v`, `data = u128(bal)` đúng 16B), **`since >= period_since`**<br>`[1]` Cell `T` sạch 16B của `P` (`type = T`, `len(data) == 16`, `cap = C_p`, `data = u128(p_bal)`), `since = 0`<br>`[2..]` Cell CKB thuần của `F` trả phí, `since = 0` | `[0]` Vault cell `V` (`type = T`, `cap = C_v`, `data = u128(bal)` đúng 16B), **`since >= period_since`**<br>`[1..]` Cell CKB thuần của `F` (đủ `142/146/148 CKB + tx_fee`), `since = 0` |
| **Outputs** | **`[0]` Successor**: `lock = V`, `type = T`, `cap = C_v`, `data = u128(bal - amount)` (đúng 16B)<br>`[1]` Payout gộp: `lock = P`, `type = T`, `cap = C_p`, `data = u128(p_bal + amount)` (đúng 16B)<br>`[2]` Fee change: `lock = F`, `type = None`, `data = 0x` | **`[0]` Successor**: `lock = V`, `type = T`, `cap = C_v`, `data = u128(bal - amount)` (đúng 16B)<br>`[1]` Payout mới: `lock = P`, `type = T`, `cap = 142/146/148 CKB`, `data = u128(amount)` (đúng 16B)<br>`[2]` Fee change: `lock = F`, `type = None`, `data = 0x` |
| **CellDeps** | `Vault Lock` (`code`) + `XUdt` + Dep của `P` + Dep của `F` | `Vault Lock` (`code`) + `XUdt` + Dep của `F` |
| **Witnesses** | `[0]` `0x`; `[1]` Chữ ký của `P` (`providerSigner`); `[2]` Chữ ký của `F` (`feeSigner`) | `[0]` `0x`; `[1]` Chữ ký của `F` (`feeSigner`) |

#### BP-4: `Top-up` / `Partial Withdraw` (Owner Mode — Quyết định 5, 9)

| Trường | Quy cách bắt buộc |
|---|---|
| **Inputs** | `[0]` Vault cell `V` (`since = 0`)<br>`[1]` **Ít nhất 1 cell CKB thuần của `O`** (kích hoạt Owner Mode)<br>`[2..]` (Chế độ xUDT `topUp`): cell `T` của Owner; thêm cell CKB thuần trả phí nếu cần |
| **Outputs** | `[0]` Vault cell mới `V`:<br>- CKB mode: `cap = C_new >= 129 CKB`, `data = 0x` (`partialWithdraw` cảnh báo nếu `C_new < 129 CKB + amount` vì vault sẽ đủ điều kiện bị `close` sau 1 chu kỳ).<br>- xUDT mode: giữ nguyên `cap = C_v` (`210/214 CKB`), `data = u128(bal_new)` (đúng 16B).<br>`[1..]` Nếu xUDT `topUp`: token change về `O` (bắt buộc tạo khi `inputs_udt > outputs_udt`). Nếu xUDT `partialWithdraw`: output rút `{ lock: O, type: T, cap: 142/146/148 CKB, data: u128(withdraw_tokens) }` (16B, lấy capacity CKB từ ví Owner). Cuối cùng là CKB change về `O` (`completeFeeChangeToLock`). |
| **CellDeps** | `Vault Lock` (`code`) + Dep của `O` (+ `XUdt` nếu chế độ xUDT) |
| **Lưu ý đồng hồ** | Tạo vault cell mới làm **reset đồng hồ `since`** về block commit `Bt`. Nếu `Bt - Bp > G`, quyền truy cập 402 sẽ gián đoạn `Bt - Bp - G` block (xem mục 5.3 & 5.4). |

#### BP-5: `Cancel` & `Rescue` (Owner Mode — Quyết định 3, 5, 6)

| Trường | Quy cách bắt buộc |
|---|---|
| **Inputs** | `[0..m-1]` Một hoặc **nhiều** vault cell thuộc cùng Owner `O` (`owner_lock_hash === O.hash()`, `since = 0`) — Owner Mode cho phép huỷ gộp nhiều vault trong 1 tx `[nguồn: QĐ 3]`<br>`[m]` **Ít nhất 1 cell CKB thuần của `O`** (kích hoạt Owner Mode; yêu cầu bắt buộc tối thiểu 1 cell sống `>= 61/63 CKB` tại `O`) |
| **Outputs** | **Không có output nào mang code vault**.<br>- Chế độ CKB: toàn bộ `sum(vault_caps) + auth_cap - tx_fee` trả về `O` (`type = None`, `data = 0x`).<br>- Chế độ xUDT (kể cả huỷ gộp nhiều vault thuộc nhiều token khác nhau): SDK gom tổng số token theo `type.hash()` và **chủ động tạo 1 output 16B `{ lock: O, type: T_i, data: u128(sum_i) }` cho mỗi token `T_i` có `sum_i > 0`** (bảo toàn 100% token, tránh `completeFeeChangeToLock` đốt token `[nguồn: Roadmap §2.3 #32]`) + CKB thừa về `O`; các vault `0` token chỉ trả CKB thuần rỗng data về `O`. |
| **CellDeps** | `Vault Lock` (`code`) + Dep của `O` (+ `XUdt` nếu có vault xUDT) |
| **CLI `rescue`** | Xây dựng chính xác BP-5 chỉ cần `RPC_URL`, `OWNER_PRIVKEY`, `VAULT_DEPLOYMENT_CONFIG` — hoàn toàn không gọi Keeper hay Demo API. |

#### BP-6: `Close` — Đóng Vault không cần quyền (Quyết định 2, 3, 11)

| Trường | Chế độ CKB (`C_in - occupied < amount`) | Chế độ xUDT (`bal_in < amount`) |
|---|---|---|
| **Inputs** | `[0]` Vault cell `V`, **`since >= period_since`**<br>`[1..]` Cell CKB thuần của Closer `F` (`F != O`), `since = 0` | `[0]` Vault cell `V` (`type = T`, `cap = C_in`, `len(data) >= 16`, `bal_in < amount`), **`since >= period_since`**<br>`[1..]` Cell CKB thuần của Closer `F` (`F != O`), `since = 0` |
| **Outputs** | **Không có output nào mang code vault**.<br>`[0]` Refund: `lock = O` (tra preimage từ tx sớm nhất), `type = None`, `data = 0x`, `cap >= C_in`<br>`[1]` Change của Closer: `lock = F`, `type = None`, `data = 0x`, `cap = C_fee_in - tx_fee` | **Không có output nào mang code vault**.<br>- Nếu `bal_in == 0`: `[0]` Refund: `lock = O`, **`type = None`, `data = 0x`**, `cap >= C_in` (không tạo cell xUDT rác 0 token `[đã chạy: xudt-vault/]`).<br>- Nếu `bal_in > 0`: `[0]` Refund: `lock = O`, `type = T`, `cap >= C_in`, `data = u128(bal_in)` (**đúng 16B**, hoặc tách `142/146/148 CKB` mang `T` đúng 16B + phần CKB dư mang `type = None, data = 0x`).<br>- `[last]` Change của Closer `F`. |
| **CellDeps** | `Vault Lock` (`code`) + Dep của `F` | `Vault Lock` (`code`) + `XUdt` + Dep của `F` |
| **Kiểm soát** | `O` **không xuất hiện ở bất kỳ input nào** (`owner_inputs == 0`). Nếu `O` có ở input → giao dịch đi vào Owner Mode. | Tương tự; Closer chịu toàn bộ phí giao dịch. |

### 4.5 Đặc tả Xác thực On-chain Chính thức (Formal Validation Specification)

#### 4.5.1 Luồng Phân nhánh Thực thi (4-Step Deterministic Dispatch)

Khi CKB-VM v2 kích hoạt một Script Group của Autopay Vault Lock, hàm `verify()` thực hiện nghiêm ngặt 4 bước tất định sau:

1. **Giải mã `VaultConfig` (88 byte)**:
   - Đọc `script = load_script()`, lấy `args = script.args().raw_data()`.
   - Gọi `VaultConfigReader::from_slice(&args)` (`TOTAL_SIZE == 88`). Sai độ dài → `Err(Error::BadArgs)`.
   - Trích xuất `provider_lock_hash: [u8; 32]`, `owner_lock_hash: [u8; 32]`, `amount: u128`, `period_since: u64`.
2. **Kiểm tra Owner Mode (Ưu tiên cao nhất — Quyết định 5)**:
   - Duyệt toàn bộ `Source::Input` bằng `QueryIter::new(load_cell_lock_hash, Source::Input)`.
   - Nếu tồn tại `>= 1` input có `lock_hash == owner_lock_hash` → trả về **`Ok(())`** ngay lập tức.
   - *Hệ quả*: Owner Mode không giới hạn số lượng vault input (cho phép batch-cancel), không kiểm `since`, và không yêu cầu successor. Giao dịch trộn 1 vault của Owner A (có input A) và 1 vault của Owner B (không có input B) vẫn bị **từ chối** khi nhóm của vault B chạy bước 3.
3. **Chế độ Non-owner (`owner_inputs == 0`) — Chống đa vault xuyên Group & xuyên Deploy (Quyết định 3)**:
   - Tập mã vault bị kiểm soát là `VAULT_CODES = { self_code_hash } ∪ PREVIOUS_DEPLOY_DATA_HASHES` (mảng hằng `const PREVIOUS_DEPLOY_DATA_HASHES: &[[u8; 32]] = &[];` ban đầu rỗng, chỉ bổ sung data hash cũ nếu có bản deploy lại trong tương lai; áp dụng cho **mọi `hash_type`**).
   - Đếm số input trên toàn bộ `Source::Input` có `lock.code_hash ∈ VAULT_CODES` (đọc `code_hash` không cấp phát heap bằng `[u8; 48]` qua `syscalls::load_cell_by_field(..., CellField::Lock)`, chấp nhận `Err(SysError::LengthNotEnough(n)) if n >= 48` vì mọi `Script` chuẩn đều `>= 53` byte, và kiểm offset bảng Molecule `buf[4..8] == 16 && buf[8..12] == 48`). Nếu `vault_input_count != 1` → `Err(Error::MultipleVaultInputs)`.
   - *Hệ quả*: Vừa bảo đảm `GroupInput` có đúng 1 cell (index `0`), vừa chặn hai vault khác args (khác group), khác `hash_type`, hoặc khác bản deploy dùng chung 1 payout hay 1 khoản hoàn tiền `[nguồn: Roadmap §2.3 #14, #16, §3 QĐ 3]`.
4. **Đếm Vault Outputs trên `VAULT_CODES` & Phân nhánh `Collect` vs `Close`**:
   - Đếm số output trên toàn bộ `Source::Output` có `lock.code_hash ∈ VAULT_CODES` (cùng hàm đọc stack `[u8; 48]`, kiểm cả `PREVIOUS_DEPLOY_DATA_HASHES` chứ không chỉ `self_code_hash`).
   - Đọc `input_since = load_input_since(0, Source::GroupInput)?` (bắt buộc `Source::GroupInput`, **tuyệt đối không** dùng `Source::Input` `[nguồn: Roadmap §2.3 #24]`).
   - Đọc `vault_type_hash = load_cell_type_hash(0, Source::GroupInput)?` (32B stack, không alloc).
   - Phân nhánh tất định:
     - `vault_output_count == 1` → **Collect Mode** (bắt buộc nằm tại `Output[0]` với `load_cell_lock_hash(0, Source::Output) == load_script_hash()`, khoá chặt đồng thời `code_hash + hash_type + args`):
       - `vault_type_hash == None` → `verify_collect_ckb(...)`
       - `vault_type_hash == Some(t_hash)` → `verify_collect_udt(..., t_hash)`
     - `vault_output_count == 0` → **Close Mode**:
       - `vault_type_hash == None` → `verify_close_ckb(...)`
       - `vault_type_hash == Some(t_hash)` → `verify_close_udt(..., t_hash)`
     - `vault_output_count >= 2` → `Err(Error::MultipleVaultOutputs)`.

#### 4.5.2 Đặc tả Lớp Logic Thuần (`vault-core` — `#![no_std]`)

`vault-core` không phụ thuộc vào syscall của CKB-VM, biên dịch với `ckb-std` (`default-features = false`) để chạy trực tiếp `cargo test` và `cargo mutants` trên máy chủ x86_64 `[đã chạy: scratch/vault-core-mutants, 39/39 test, 30/30 mutants caught]`.
*Ghi chú siết chặt so với nguyên mẫu spike `vault-core-mutants/`*: Bản thiết kế chính thức bổ sung thêm (a) từ chối `amount == 0` (`Error::ZeroAmount`) ở cả `collect` lẫn `close` để chặn kẻ lạ xoay outpoint vault liên tục mỗi chu kỳ (nhất quán với `period_since == 0`; chỉ Owner mới `cancel`/`rescue` được), và (b) kiểm `input_cap.saturating_sub(occupied) >= amount` ngay trong `check_collect_ckb` để `collect` và `close` loại trừ toán học tuyệt đối cả trong `ckb-testtool` nơi `CapacityVerifier` không chạy.

1. **Hàm dùng chung `check_since_and_amount(period_since: u64, input_since: u64, amount: u128)` (Quyết định 2)**:
   - Nếu `amount == 0` → `Err(Error::ZeroAmount)`.
   - `p = Since::new(period_since)`, `s = Since::new(input_since)`.
   - Phải thoả đồng thời:
     1. `p.flags_is_valid()` (bit 60–56 == 0 và metric != `11`)
     2. `p.is_relative()` (bit 63 == 1)
     3. `matches!(p.extract_lock_value(), Some(LockValue::BlockNumber(pv)) if pv > 0)` (ghim block metric và cấm `period = 0`)
     4. `s.flags() == p.flags()` (ép `input_since` mang đúng 8 bit cờ `0x80` hợp lệ)
     5. Nếu vi phạm (1)–(4) → `Err(Error::BadSince)`.
     6. Nếu `input_since < period_since` → `Err(Error::TooEarly)`.

2. **`check_collect_ckb(ctx: &CollectCkbInput)` (Quyết định 4)**:
   - Gọi `check_since_and_amount(ctx.period_since, ctx.input_since, ctx.amount)?`.
   - Kiểm `ctx.input_data_empty == true`, ngược lại → `Err(Error::BadInputData)` (giữ `collect` và `close` loại trừ nhau ngay cả khi vault CKB bị tạo kèm data khác rỗng `[đã chạy: vault-core-mutants]`).
   - Kiểm cấu trúc `Output[0]` (successor): `succ_lock_matches` (`load_cell_lock_hash(0, Output) == load_script_hash()`), `succ_type_none` (`load_cell_type_hash(0, Output) == None`), `succ_data_empty` (`load_data_len(0, Output) == 0`); sai → `Err(Error::BadSuccessor)`.
   - Kiểm bảo toàn capacity & loại trừ với `close`: `u128::from(ctx.input_cap.saturating_sub(ctx.occupied)) >= ctx.amount` **và** `u128::from(ctx.input_cap).checked_sub(ctx.amount) == Some(u128::from(ctx.successor_cap))`; sai → `Err(Error::BadSuccessor)`.
   - Kiểm thanh toán ròng cho Provider: `paid = ctx.provider_out_ckb.checked_sub(ctx.provider_in_ckb)` với `provider_out_ckb` chỉ cộng các output có `lock_hash == provider_lock_hash && type == None && data_len == 0` (chặn type script độc hại và data ẩn cell CCC `[nguồn: Roadmap §2.3 #4, #30]`), còn `provider_in_ckb` cộng mọi input có `lock_hash == provider_lock_hash`. Nếu `paid.is_none_or(|p| p < ctx.amount)` → `Err(Error::Underpaid)`.

3. **`check_collect_udt(ctx: &CollectUdtInput)` (Quyết định 10 — Plain xUDT 16B Zero-Heap)**:
   - Gọi `check_since_and_amount(ctx.period_since, ctx.input_since, ctx.amount)?`.
   - Yêu cầu dữ liệu vault input **đúng 16 byte** (`Ok(16)` hợp lệ; `Ok(<16)` → `Err(Error::DataShort)`; `Err(LengthNotEnough(_))` → `Err(Error::BadInputData)` — đối xứng với `input_data_empty` ở chế độ CKB và loại bỏ hoàn toàn heap allocation trên `in_data`).
   - Kiểm `Output[0]` (successor):
     - `succ_lock_matches` → sai trả `Err(Error::BadSuccessor)`
     - `succ_type_matches_t` (`load_cell_type_hash(0, Output) == Some(t_hash)`) → sai trả `Err(Error::SuccessorType)`
     - `ctx.successor_cap == ctx.input_cap` (giữ nguyên 210 / 214 CKB dự trữ) → sai trả `Err(Error::SuccessorCapacity)`
     - Đọc `successor_tokens`: `Ok(16)` hợp lệ; `Ok(<16)` → `Err(Error::DataShort)`; `Err(LengthNotEnough(_))` → `Err(Error::SuccessorTail)`.
     - `ctx.input_tokens.checked_sub(ctx.amount) == Some(ctx.successor_tokens)` (chặn đốt token ở successor và tràn số) → sai trả `Err(Error::SuccessorAmount)`.
   - Kiểm thanh toán ròng cho Provider bằng token `T` (bất đối xứng có chủ ý để vừa chặn rác output vừa không bao giờ đếm thiếu input):
     - `provider_out_tokens` = tổng `u128` (`checked_add`) các output có `lock_hash == provider_lock_hash && type_hash == Some(t_hash)` **và `data.len() == 16`** (`Ok(16)` mới cộng; cả `Ok(<16)` lẫn `Err(LengthNotEnough(_))` đều **skip / cộng `0`** để nếu tổng sạch thiếu sẽ trả `Underpaid` nhất quán với CKB mode).
     - `provider_in_tokens` = tổng `u128` (`checked_add`) **mọi** input có `lock_hash == provider_lock_hash && type_hash == Some(t_hash)` với **`data.len() >= 16`** (`load_amount_16_prefix` chấp nhận `Ok(16) | Err(LengthNotEnough(_))`, trả `Err(Error::DataShort)` ngay nếu `Ok(<16)` — đảm bảo không bao giờ đếm thiếu input của Provider nếu Provider có cell `T` >16B!).
     - Nếu `provider_out_tokens.checked_sub(provider_in_tokens).is_none_or(|net| net < ctx.amount)` → `Err(Error::Underpaid)`.

4. **`check_close_ckb(ctx: &CloseCkbInput)` (Quyết định 11)**:
   - Gọi `check_since_and_amount(ctx.period_since, ctx.input_since, ctx.amount)?`.
   - Kiểm điều kiện cạn tiền: nếu `u128::from(ctx.input_cap.saturating_sub(ctx.occupied)) >= ctx.amount` → `Err(Error::BalanceSufficient)`.
   - Kiểm hoàn trả cho Owner: `owner_refund_ckb` = tổng capacity (`u128` với `checked_add`) các output có `lock_hash == owner_lock_hash && type == None && data_len == 0` (vì không ở Owner Mode nên `owner_inputs == 0`). Nếu `owner_refund_ckb < u128::from(ctx.input_cap)` → `Err(Error::RefundMissing)`.

5. **`check_close_udt(ctx: &CloseUdtInput)` (Quyết định 11)**:
   - Gọi `check_since_and_amount(ctx.period_since, ctx.input_since, ctx.amount)?`.
   - Đọc `input_tokens` từ vault input bằng `load_amount_16_prefix(0, Source::GroupInput)` (`Ok(<16)` → `Err(Error::DataShort)`, chỉ Owner rescue được; `Ok(16) | Err(LengthNotEnough(_))` vẫn cho đóng sạch về 16B `T` hoặc CKB thuần nếu số dư `< amount`).
   - Kiểm điều kiện cạn token: nếu `ctx.input_tokens >= ctx.amount` → `Err(Error::BalanceSufficient)`.
   - Kiểm hoàn trả cho Owner:
     - `owner_refund_ckb`: tổng capacity (`u128` với `checked_add`) các output có `lock_hash == owner_lock_hash` thoả **`(type == None && data_len == 0) || (type == Some(t_hash) && data_len == 16)`** (output `T` có `data.len() != 16` bị **skip / cộng `0`**; chặn mọi type script lạ `H != T`, chặn CKB thuần mang data rác, và chặn closer nhồi >16B data rác vào cell hoàn xUDT của Owner; vẫn cho phép vault 0 token hoàn thẳng CKB thuần sạch `[đã chạy: xudt-vault/]`).
     - `owner_refund_tokens`: tổng `u128` (`checked_add`) các output có `lock_hash == owner_lock_hash && type == Some(t_hash)` và **`data_len == 16`** (cả `Ok(<16)` lẫn `Err(LengthNotEnough(_))` đều **skip / cộng `0`**).
     - Nếu `owner_refund_ckb < u128::from(ctx.input_cap) || owner_refund_tokens < ctx.input_tokens` → `Err(Error::RefundMissing)`.

#### 4.5.3 Mẫu Syscall Zero-Heap Tuyệt đối & Ma trận Đọc xUDT 16 Byte (`ckb-std` 1.1.0)

`ckb-std` 1.1.0 cảnh báo trực tiếp rằng `high_level::load_cell_data` có thể gây panic OOM nếu dữ liệu cell quá lớn `[nguồn: ckb-std-1.1.0/src/high_level.rs:485-489]`. Toàn bộ luồng thực thi của Autopay Vault Lock đạt **0 cấp phát heap (trừ `load_script()` cho chính lock script 141B của vault)**:

| Thao tác | Mẫu Syscall Zero-Heap | Cơ sở & Bằng chứng |
|---|---|---|
| Đọc `since` của vault | `load_input_since(0, Source::GroupInput)` | Bắt buộc `Source::GroupInput` để tránh kẻ tấn công đặt cell cũ ở `Inputs[0]` và vault mới ở `Inputs[1]` `[nguồn: ckb-std high_level.rs:443]` `[đã chạy: xudt-vault/lock/]`. |
| Đọc `type_hash` cell | `load_cell_type_hash(i, source)` | Dùng buffer stack `[u8; 32]`, không cấp phát `Vec<u8>` `[nguồn: ckb-std high_level.rs:302-312]`. |
| Đọc `code_hash` của `lock` mọi cell (Quyết định 3) | `syscalls::load_cell_by_field(&mut buf, 0, i, source, CellField::Lock)` với `buf = [0u8; 48]`. Chấp nhận `Ok(48) \| Err(SysError::LengthNotEnough(n)) if n >= 48` (mọi `Script` chuẩn ≥53B); kiểm `off0 = u32::from_le_bytes(buf[4..8]) == 16 && off1 = u32::from_le_bytes(buf[8..12]) == 48`, lấy `&buf[16..48]`. | Molecule `table Script` chuẩn có header 16B (`off0=16`, `off1=48`, `off2=49`) và `code_hash` tại `[16..48]`, tránh OOM nếu cell lạ có `args` hàng trăm KB `[nguồn: ckb-gen-types 1.1.2 blockchain.rs:6643-6648]` `[đã chạy: CCC Script.toBytes()]`. |
| Kiểm tra data rỗng | `syscalls::load_cell_data(&mut [0u8; 1], 0, i, source)` trả `Ok(0)` | 0 cấp phát heap; phát hiện ngay >=1 byte rác trên vault/successor/payout/refund CKB. |
| Đọc amount xUDT (`syscalls::load_cell_data(&mut buf16, 0, i, source)`) | Dùng 1 syscall trên stack `[u8; 16]`, xử lý tường minh theo **Ma trận 4 vị trí** ngay bên dưới | 0 heap; chặn hoàn toàn tail data >16B trên output, đồng thời không bao giờ đếm thiếu input `T` >16B; nguyên mẫu đạt **58,372 / 66,059 cycles** `[đã chạy: xudt-vault/lock/]`. |
| Cộng dồn Capacity & Token | Dùng `u128::checked_add` cho mọi tổng capacity CKB và tổng token xUDT | Tránh tràn số im lặng (`wrapping_add`) đặc biệt khi `ckb-testtool` bỏ qua `CapacityVerifier` `[nguồn: week-6/src/ckb-udt/contracts/simple-udt/src/main.rs:119]`. |

**Ma trận hành vi đọc 16 byte xUDT tại 4 vị trí (`syscalls::load_cell_data(&mut [0u8; 16], ...)`):**

| Vị trí đọc | `Ok(16)` | `Ok(n < 16)` | `Err(SysError::LengthNotEnough(_))` |
|---|---|---|---|
| **1. Vault input (`collect`)** | Hợp lệ (`u128`) | Trả ngay `Err(Error::DataShort)` | Trả ngay `Err(Error::BadInputData)` |
| **2. Successor `Output[0]` (`collect`)** | Hợp lệ (`u128`) | Trả ngay `Err(Error::DataShort)` | Trả ngay `Err(Error::SuccessorTail)` |
| **3. Vòng lặp cộng output (`provider_out_tokens`, `owner_refund_tokens`, `owner_refund_ckb` xUDT)** | Cộng vào tổng sạch | **Skip (cộng `0`)** → nếu tổng sạch thiếu sẽ trả `Underpaid` / `RefundMissing` | **Skip (cộng `0`)** → nếu tổng sạch thiếu sẽ trả `Underpaid` / `RefundMissing` |
| **4. Input netting của Provider (`collect`) & Vault input (`close`)** | Hợp lệ (`u128`) | Trả ngay `Err(Error::DataShort)` (không bao giờ đếm thiếu input) | Hợp lệ (`u128` từ 16B đầu — không bỏ sót input `T` >16B) |

#### 4.5.4 Bảng Đăng ký Mã lỗi On-chain (Complete Error Code Registry)

Mọi nhánh từ chối trả về mã `i8` duy nhất (giá trị `1..=30`, chuẩn `#[repr(i8)]`) để mỗi test tấn công khẳng định chính xác nguyên nhân từ chối:

| Mã (`i8`) | Tên Enum (`Error`) | Tầng phát sinh | Điều kiện kích hoạt |
|---:|---|---|---|
| `0` | *(Success)* | — | Giao dịch hợp lệ (Owner Mode, Collect, hoặc Close) |
| `1` | `BadArgs` | Syscall / Schema | `lock.args` không đúng 88 byte hoặc lỗi giải mã `VaultConfigReader::from_slice` |
| `2` | `MultipleVaultInputs` | Syscall (QĐ 3) | Non-owner mode có `!= 1` input mang `code_hash ∈ VAULT_CODES` (kể cả khác group, khác `hash_type`, hoặc bản deploy cũ) |
| `3` | `MultipleVaultOutputs` | Syscall (QĐ 3, 4, 11) | Non-owner mode có `> 1` output mang `code_hash ∈ VAULT_CODES` |
| `4` | `BadScriptLayout` | Syscall (QĐ 3) | Lock của một cell có header Molecule `Script` không chuẩn (`off0 != 16`, `off1 != 48`, hoặc độ dài `< 48B`) |
| `9` | `ZeroAmount` | `vault-core` (QĐ 2, 7) | Cấu hình `VaultConfig.amount == 0` ở cả `collect` lẫn `close` (chỉ Owner `cancel`/`rescue` được) |
| `10` | `BadSince` | `vault-core` (QĐ 2) | `period_since` sai cờ / không relative / không phải block metric / `value == 0`, hoặc `input_since.flags() != period_since.flags()` |
| `11` | `TooEarly` | `vault-core` (QĐ 2) | `input_since < period_since` (chưa đủ chu kỳ thu hoặc chưa hết ân hạn `close`) |
| `12` | `Underpaid` | `vault-core` (QĐ 4, 10) | Số nhận ròng của Provider `< amount` (CKB: thiếu tiền, payout có type/data, hoặc phí trừ từ cell Provider; xUDT: thiếu token `T`, payout `T` có `data.len() != 16` bị skip, hoặc tái sử dụng cell `T` của Provider) |
| `13` | `BadSuccessor` | `vault-core` / Syscall (QĐ 4, 10) | `Output[0]` không khớp `script_hash` của vault, hoặc ở chế độ CKB: có type script, có data khác rỗng, `successor_cap != input_cap - amount`, `amount > u64::MAX`, hay `input_cap.saturating_sub(occupied) < amount` |
| `14` | `BalanceSufficient` | `vault-core` (QĐ 11) | Gọi `close` khi số dư khả dụng vẫn `>= amount` (CKB: `input_cap - occupied >= amount`; xUDT: `input_tokens >= amount`) |
| `15` | `RefundMissing` | `vault-core` (QĐ 11) | Gọi `close` nhưng Owner không nhận đủ `>= input_cap` (hoặc `>= input_tokens` ở xUDT) trên các output sạch (`type == None && data == empty`, hoặc ở xUDT thêm `type == T && data.len() == 16`; mọi output `T` có `data.len() != 16` bị skip) |
| `16` | `BadInputData` | `vault-core` / Syscall (QĐ 4, 10) | Gọi `collect` trên vault CKB mang data khác rỗng hoặc vault xUDT mang `> 16B` data (buộc đóng qua `close` hoặc `cancel`) |
| `17` | `SuccessorType` | Syscall / `vault-core` (QĐ 10) | Chế độ xUDT `collect`: `Output[0]` không có type script hoặc `type_hash != vault_type_hash` |
| `18` | `SuccessorCapacity` | `vault-core` (QĐ 10) | Chế độ xUDT `collect`: `successor_cap != input_cap` (làm thay đổi CKB dự trữ của vault) |
| `19` | `SuccessorAmount` | `vault-core` (QĐ 10) | Chế độ xUDT `collect`: `successor_tokens != input_tokens - amount` (đốt hoặc sai số dư token) hoặc `input_tokens < amount` |
| `20` | `SuccessorTail` | Syscall / `vault-core` (QĐ 10) | Chế độ xUDT `collect`: `Output[0]` mang `> 16B` data (chặn trong 1 syscall stack `[u8; 16]`) |
| `21` | `DataShort` | Syscall (QĐ 10, 11) | Cell xUDT bắt buộc đọc (`vault input` ở `collect`/`close`, `successor Output[0]`, hoặc `input T` của Provider trong netting) có `data.len() < 16` |
| `22` | `Overflow` | Syscall / `vault-core` | Tràn số `u128::checked_add` khi cộng capacity CKB hoặc số lượng token xUDT |
| `30` | `SyscallError` | Syscall | Lỗi `ckb_std::error::SysError` ngoài dự kiến (`IndexOutOfBound`, `Encoding`, v.v.) |

### 4.6 Chính sách Bất biến, Triển khai & Nâng cấp / Di cư (Quyết định 8)

- **Devnet (phát triển cục bộ)**: Có thể dùng `offckb deploy --network devnet --type-id` để lặp nhanh mà không đổi địa chỉ Type ID; *lưu ý kỹ thuật*: khi dùng `--type-id`, `hash_type = "type"` tham chiếu hash của Type ID thay vì data hash của binary `[nguồn: docs/Capstone Roadmap.vi.md §2.3 #33]`.
- **Testnet & Mainnet (bất biến hoàn toàn)**: Triển khai bằng `offckb deploy --network testnet --target <bin> -o ./deployment --privkey-file <path> -y` **không có cờ `--type-id`**. `offckb` (cả 0.4.13 và 0.5.0) ghi `hashType: "data2"` (CKB-VM v2 theo RFC 0051) và `depType: "code"` vào `scripts.json` `[đã chạy: S5]`.
- **Cơ sở bất biến**: Tài liệu chính thức `docs.nervos.org` (*Upgrade Scripts*, `script-upgrade-workflow`) ghi rõ việc dùng Type ID dưới lock mở được cho phép thay code bất kỳ lúc nào trừ khi chuyển sang lock không mở được (zero-lock), và quyền chọn tham chiếu theo data hash hay Type ID thuộc về nhà phát triển dApp `[nguồn]`. Cả xUDT mainnet (RFC 0052 zero-lock) lẫn iCKB (*"The deployed code is immutable"*, `[nguồn: Talk #10225]`) đều chọn tính bất biến cho hợp đồng giữ tiền.
- **Chính sách di cư khi phát hiện lỗi (Migration)**:
  1. Build bản vá mới → sinh `data_hash_v2` mới.
  2. Biên dịch bản v2 với `PREVIOUS_DEPLOY_DATA_HASHES = &[DATA_HASH_V1]` để **từ chối mọi tx collect/close trộn vault v1 + vault v2** (Quyết định 3).
  3. Deploy v2 bằng `data2`; công bố mã hash mới cho SDK/Keeper/Demo API; Owner tự `cancel` vault v1 và tạo lại vault v2.

---

## 5. Thiết kế Off-chain (SDK, Keeper, Demo API HTTP 402, Web UI)

### 5.1 TypeScript SDK (`packages/sdk`) & CLI `rescue`

#### 5.1.1 Giao diện Công khai (Public API)

```ts
export interface VaultConfig {
  providerLockHash: ccc.Hex; // 32 bytes
  ownerLockHash: ccc.Hex;    // 32 bytes
  amount: bigint;            // uint128 (> 0; >= providerLock.occupiedSize in CKB mode)
  periodSince: bigint;       // uint64 relative block-metric (value > 0)
}

export interface VaultOffer {
  offerId: string;
  providerLock: ccc.ScriptLike;
  tokenType?: ccc.ScriptLike | null; // undefined/null => CKB mode; Script => xUDT T
  amount: bigint;
  periodBlocks: bigint;              // SDK enforces >= 100n for offers
  vaultCodeCellDep: ccc.CellDepLike;
  vaultCodeHash: ccc.Hex;
  vaultHashType: ccc.HashTypeLike;   // "data2" on testnet/mainnet
}

export interface VaultCellInfo {
  cell: ccc.Cell;
  blockNumber: bigint;       // Đọc trực tiếp từ raw JSON-RPC get_cells (IndexerCell.block_number)
  config: VaultConfig;
}

export interface AutopaySdk {
  encodeVaultConfig(cfg: VaultConfig): ccc.Hex;         // 88 bytes exact
  decodeVaultConfig(args: ccc.HexLike): VaultConfig;
  validateOwnerLock(client: ccc.Client, lock: ccc.Script): Promise<void>; // Allowlist (QĐ 5)
  validateOffer(offer: VaultOffer, opts?: { allowShortPeriodDevnet?: boolean }): void;

  createVault(signer: ccc.Signer, params: CreateVaultParams): Promise<{ txHash: ccc.Hex; vaultLock: ccc.Script; warnings: string[] }>;
  topUp(signer: ccc.Signer, params: TopUpParams): Promise<{ txHash: ccc.Hex; warning?: string }>;
  partialWithdraw(signer: ccc.Signer, params: WithdrawParams): Promise<{ txHash: ccc.Hex; warning?: string }>;
  cancel(signer: ccc.Signer, vaultCells: ccc.Cell[]): Promise<{ txHash: ccc.Hex }>;
  collect(feeSigner: ccc.Signer, params: CollectParams): Promise<{ txHash: ccc.Hex }>;
  close(closerSigner: ccc.Signer, params: CloseParams): Promise<{ txHash: ccc.Hex }>;
  listVaultsByProvider(client: ccc.Client, offer: VaultOffer): AsyncGenerator<VaultCellInfo>;
  listVaultsByOwner(client: ccc.Client, vaultScriptPrefix: ccc.ScriptLike, ownerLockHash: ccc.Hex): AsyncGenerator<VaultCellInfo>;
  resolveOwnerLockPreimage(client: ccc.Client, vaultLock: ccc.Script, ownerLockHash: ccc.Hex): Promise<ccc.Script | undefined>;
  waitForCommitAndIndexer(client: ccc.Client, txHash: ccc.Hex, opts?: { timeoutMs?: number; pollMs?: number }): Promise<{ blockNumber: bigint }>;
}
```

#### 5.1.2 Allowlist `owner_lock` & Quy tắc Bảo mật SDK (Quyết định 5, 7, 12)

1. **Allowlist `owner_lock` chặt (Code Hash + Luật trên `args`) & Ràng buộc `provider_lock`**:
   - **Mục 1 — `KnownScript.Secp256k1Blake160`**: `code_hash` & `hash_type` khớp `client.getKnownScript(KnownScript.Secp256k1Blake160)` **và** `args.length == 20` byte `[nguồn: CCC signerCkbPublicKey.ts:47-53]`.
   - **Mục 2 — `KnownScript.OmniLock` (MetaMask EVM Personal)**: `code_hash` & `hash_type` khớp `client.getKnownScript(KnownScript.OmniLock)` **và** `args.length == 22` byte **và** `args[0] === 0x12` **và** `args[21] === 0x00` `[nguồn: RFC 0042, CCC signerEvm.ts:76-82]`.
   - **Từ chối tuyệt đối**: `AnyoneCanPay` (RFC 0026), OmniLock có `args[21] !== 0x00` (bật bất kỳ cờ nào trong Admin `0x01` / ACP `0x02` / TimeLock `0x04` / Supply `0x08`), OmniLock auth `0xFC` (delegation) hoặc `0x01` (old EVM), `PWLock`, hay mọi lock không rõ nguồn gốc. *Lý do loại JoyID/Passkey khỏi MVP*: cần kiểm toán quy tắc args và thêm `SignerSignType.JoyId` ánh xạ riêng trong `demo-api` (Quyết định 5 & 12).
   - **Ràng buộc `provider_lock`**: `provider_lock` trong offer cũng bắt buộc là lock yêu cầu chữ ký (không dùng ACP) và dành riêng cho Autopay (không dùng chung với giao thức thanh toán ngoài).
2. **Chọn Auth Input CKB Thuần cho Signer Đa Địa chỉ & Đích Tiền Thối `ownerLock`**:
   - Cả `SignerEvm` (trả `0x12`, `0x01`, `PWLock`) và `SignerCkbPublicKey` (trả `Secp256k1Blake160` + `AnyoneCanPay`) đều có thể kéo nhầm cell từ lock khác khi gọi `completeFeeBy`, và `client.findCellsByLock` không đặt bộ lọc type/data (kéo nhầm cell xUDT/Spore sẽ đốt sạch token dưới `completeFeeBy`) `[nguồn: CCC signerEvm.ts:51-90, signerCkbPublicKey.ts:59-92, client.ts:608-628, transaction.ts:2622-2629]`.
   - **Giải pháp bắt buộc**: Trong `createVault`, `cancel`, `topUp` và `partialWithdraw`, trước khi hoàn tất phí, SDK kiểm tra `tx.inputs` đã chứa cell mang `owner_lock` chưa; nếu chưa, truy vấn chính xác một live cell **CKB thuần** tại `owner_lock`:
     ```ts
     client.findCells({
       script: ownerLock,
       scriptType: "lock",
       scriptSearchMode: "exact",
       filter: { scriptLenRange: [0, 1], outputDataLenRange: [0, 1] },
     })
     ```
     Nếu không có cell nào → ném lỗi rõ ràng yêu cầu nạp tối thiểu `61 / 63 CKB` vào địa chỉ `owner_lock` khuyến nghị (đã gặp thực tế ở `week-4/report.md:39-40` `[đã chạy]`).
   - Sử dụng **`tx.completeFeeChangeToLock(signer, ownerLock, rate)`** (`@ckb-ccc/core` `ckb/transaction.ts:2599-2677` `[nguồn]`) thay vì `completeFeeBy(signer, rate)` để mọi tiền thối CKB thuần luôn quay về đúng `ownerLock`, duy trì cell CKB thuần sống chống deadlock 0-cell.
   - Đưa input `owner_lock` vào `createVault` đảm bảo **preimage `owner_lock` luôn có mặt trên chain** ở giao dịch sớm nhất của vault để `close` tra cứu được (Quyết định 11 `[đã chạy: r5-offchain-checks.cjs]`).
3. **Bảo toàn 100% Token xUDT ở `createVault`, `topUp` & `cancel`, và Chống Deadlock 0-Cell**:
   - **Bắt buộc tạo UDT Change Output sau `completeInputsByUdt`**: Trong CCC 1.24.0, `tx.completeInputsByUdt(signer, T)` **chỉ thu thêm input** chứ không tạo output thối UDT (`ckb/transaction.ts:2306-2364` `[nguồn]`), còn `completeFeeChangeToLock` chỉ tạo output thối CKB thuần; vì xUDT cho phép `sum(inputs) >= sum(outputs)` (RFC 0025), bỏ qua output thối UDT sẽ **đốt âm thầm toàn bộ token dư của Subscriber**! Do đó cả `createVault` và `topUp` (chế độ xUDT) bắt buộc tính:
     ```ts
     const udtChange =
       (await tx.getInputsUdtBalance(signer.client, tokenType)) -
       tx.getOutputsUdtBalance(tokenType);
     if (udtChange > 0n) {
       tx.addOutput({ lock: ownerLock, type: tokenType }, ccc.numLeToBytes(udtChange, 16));
     }
     ```
     (đúng mẫu đã xác minh tại `week-4/src/xudt/lib.ts:97-111` `[nguồn]`) trước bước hoàn tất CKB & phí.
   - Khi `cancel` một hoặc nhiều vault: SDK kiểm tra trước mọi vault đều có `config.ownerLockHash === ownerLock.hash()` (từ chối ngay nếu có vault thuộc chủ khác). Với các vault xUDT, SDK gom nhóm số dư theo `type.hash()` (`Map<Hex, { type: Script; total: bigint }>`) và **chủ động tạo 1 output 16B `{ lock: ownerLock, type: T_i, data: numLeToBytes(total_i, 16) }` cho mỗi token `T_i` có `total_i > 0n`** trước `completeFeeChangeToLock`; các vault có `0` token hoặc vault CKB thuần chỉ hoàn CKB thuần rỗng data về `ownerLock`.
   - Trước khi ký `createVault`, SDK đếm số cell CKB thuần hiện có tại `owner_lock` và kiểm xem giao dịch có tạo output change CKB thuần về `owner_lock` hay không. Nếu sau giao dịch sẽ còn **0 cell CKB thuần sống** tại `owner_lock`, SDK trả về cảnh báo mạnh (và UI hiển thị hộp thoại xác nhận) rằng người dùng sẽ không thể `cancel`/`rescue` cho tới khi nạp thêm `>= 61/63 CKB` vào `owner_lock`.
4. **Kiểm soát Giá trị Tối thiểu Động & Offer**:
   - CKB mode: `amount >= BigInt(CellOutput.from({ capacity: 0n, lock: providerLock }).occupiedSize) * 100_000_000n` (**61 CKB** với Secp256k1, **63 CKB** với OmniLock `0x12` `[đã chạy]`).
   - xUDT mode: `amount > 0n`.
   - Tổng nạp vào vault khi `createVault`: bắt buộc đủ ít nhất 1 lần thu (`C_vault >= 129 CKB + amount` cho CKB; `tokens_vault >= amount` cho xUDT) để vault không bị `close` ngay sau 1 chu kỳ.
   - `periodBlocks >= 100n` mặc định cho offer sản xuất/testnet (tham chiếu CadencePay `[nguồn]`), chỉ cho phép override tường minh bằng flag devnet test (`allowShortPeriodDevnet: true`).
5. **Đồng bộ Commit & Indexer (`waitForCommitAndIndexer`)**:
   - Không dùng trực tiếp `client.waitTransaction` với mặc định `60_000` ms vì dễ timeout trên testnet và không thoát sớm khi `status === "rejected"` `[nguồn: CCC client.ts:1139-1181]`.
   - Helper vòng lặp `client.getTransactionNoCache(txHash)` (mặc định `timeoutMs = 180_000` trên testnet, `pollMs = 2_000`):
     - Nếu `res?.status === "rejected"` → ném lỗi `TransactionRejectedError(res.reason)` ngay lập tức.
     - Khi `res?.status === "committed"` và có `res.blockNumber`, gọi raw JSON-RPC **`get_indexer_tip`** (vì CCC 1.24.0 không có `client.getIndexerTip` `[đã chạy: r5-offchain-checks.cjs]`) cho tới khi `BigInt(indexerTip.block_number) >= res.blockNumber`.
6. **CLI `rescue` (Quyết định 6)**:
   - Thực thi độc lập `autopay-rescue --rpc <url> --network <devnet|testnet> --vault-code <hash> --outpoint <txHash:idx>` (khoá riêng nạp qua `OWNER_PRIVKEY` hoặc file, không truyền qua argv lộ trong `ps`).
   - Help text và README ghi rõ điều kiện tiên quyết: địa chỉ `owner_lock` phải có ít nhất 1 live cell CKB thuần `>= 61/63 CKB` để kích hoạt Owner Mode.

### 5.2 Keeper Service (`keeper/`)

#### 5.2.1 Vòng lặp Thu tiền Tuần tự & Quét On-chain bằng Raw `get_cells` (Quyết định 7, 10, 11)

Để triệt tiêu đồng thời xung đột UTXO phí/provider, lỗi `ClientCacheMemory` nhiễm bẩn sau RBF, vault ảo chưa commit trong `findCells` `[nguồn + đã chạy: r5-offchain-checks.cjs]`, và việc `findCellsOnChain` của CCC 1.24.0 vứt bỏ trường `block_number` dù RPC `get_cells` có trả về `[nguồn: CCC client/jsonRpc/transformers.ts:285-306, ckb-jsonrpc-types 1.2.1 indexer.rs:17-28]`:

1. **Khởi đầu chu kỳ poll nhàn rỗi**: Nếu không có tx in-flight, gọi `await client.cache.clear()` để bảo đảm bộ đệm sạch trước mỗi lượt quét mới.
2. **Quét danh sách Vault chỉ trên chain bằng raw JSON-RPC `get_cells`** (vừa lấy `IndexerCell.block_number` trong 1 RPC call không cần N lệnh `get_transaction`, vừa hoàn toàn bỏ qua `ClientCacheMemory`):
   - `script_search_mode: "prefix"`, `script = { code_hash: offer.vaultCodeHash, hash_type: offer.vaultHashType, args: providerLockHash }`.
   - Nếu chế độ xUDT, gắn thêm `filter: { script: offer.tokenType }`.
   - **Lọc chặt phía client** (vì `filter.script` chỉ so khớp theo tiền tố, ví dụ `T` 32B khớp cả `T36` 36B `[đã chạy: r1-token-filter.cjs]`):
     - CKB mode: chỉ giữ cell có `type == null` và `output_data === "0x"` (hoặc `output_data !== "0x"` chỉ cho nhánh `close`).
     - xUDT mode: chỉ giữ cell có `type.eq(offer.tokenType) === true` và `len(output_data) == 16` cho `collect` (hoặc `>= 16` cho `close`).
     - Decode `VaultConfig` 88B: chỉ giữ vault có `cfg.amount === offer.amount && cfg.periodSince === offer.periodSince` (bỏ qua vault không khớp offer, Quyết định 12).
3. **Tính toán Điều kiện Đủ hạn & Quyết định Hành động**:
   - Đọc `tip = await client.getTip()` (`get_tip_block_number` `[nguồn: CCC client.ts:175]`) và lấy trực tiếp `baseBlock = BigInt(cell.block_number)` từ kết quả `get_cells`.
   - Nhớ rằng mempool chấp nhận từ `tip >= baseBlock + N - 3` (nhờ `ProposalWindow(2, 10)` `[đã chạy: S1]`), nên Keeper kích hoạt khi `tip >= baseBlock + N - 3` (hoặc bảo thủ hơn `baseBlock + N - 2`).
   - Idempotency key trong phiên: `${outPoint.txHash}:${outPoint.index}:${cfg.periodSince}`.
   - So sánh số dư khả dụng:
     - **Đủ 1 lần thu** (CKB: `data === "0x" && cap - 129 CKB >= amount`; xUDT: `len(data) == 16 && tokens >= amount`) → Thực thi **`collect`**.
     - **Không đủ 1 lần thu** (CKB: `cap - occupied < amount`; xUDT: `len(data) >= 16 && tokens < amount`) → Thực thi **`close`** (tra preimage `owner_lock`; nếu không tìm thấy trên chain → log cảnh báo `NO_OWNER_PREIMAGE_ON_CHAIN` và bỏ qua vault này, không làm dừng vòng lặp).
4. **Thực thi Tuần tự (Max 1 Tx In-Flight)**:
   - Xây dựng, ký và gửi từng giao dịch một; chờ `waitForCommitAndIndexer` trả về `committed` hoặc `rejected` trước khi sang vault tiếp theo.

#### 5.2.2 Thứ tự `prepareTransaction` 2-Signer cho Gộp xUDT & Nhánh Fallback (Quyết định 7)

Ở chế độ xUDT, gộp khoản thu vào một cell `T` sẵn có của Provider giúp tránh chi phí `142/146/148 CKB` mỗi lần thu. Tuy nhiên `tx.completeFeeBy(feeSigner, rate)` chỉ gọi `feeSigner.prepareTransaction(tx)`, bỏ sót witness placeholder và `cellDeps` của `providerSigner` — dẫn đến thiếu phí tối thiểu (`531 → 616` shannons) và sai `tx.hash()` nếu thêm `cellDep` sau khi `feeSigner` đã ký `[nguồn + đã chạy: r5-offchain-checks.cjs]`.

**Thứ tự bắt buộc trong Keeper khi gộp xUDT:**
1. Tìm đúng một cell `T` sạch 16 byte của Provider qua `findCellsOnChain` (hoặc raw `get_cells`):
   - `script: providerLock`, `scriptType: "lock"`, `scriptSearchMode: "exact"`, `filter: { script: offer.tokenType, outputDataLenRange: [16, 17] }`, lọc lại `cell.cellOutput.type?.eq(offer.tokenType)`.
2. **Nếu tìm thấy cell `providerCell`**:
   - Dựng `tx` gồm `inputs = [{ previousOutput: vault.outPoint, since: cfg.periodSince }, { previousOutput: providerCell.outPoint }]`, `outputs = [successor, mergedProviderCell]`, `outputsData = [succData16, mergedData16]`.
   - Bước A: `tx.addCellDeps(offer.vaultCodeCellDep)` và `await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt)`.
   - Bước B: **`tx = await providerSigner.prepareTransaction(tx)`** (chèn witness placeholder 65B/85B và `cellDeps` của `providerSigner` TRƯỚC khi tính phí!).
   - Bước C: `await tx.completeFeeBy(feeSigner, feeRate)` (bổ sung input/change của `feeSigner` và tính phí trên kích thước đã có đủ witness + `cellDeps` của cả hai signer).
   - Bước D: `tx = await providerSigner.signOnlyTransaction(tx)`.
   - Bước E: `tx = await feeSigner.signOnlyTransaction(tx)`.
   - Bước F: `await client.sendTransaction(tx)`.
3. **Nhánh Fallback (0 cell `T` sạch live tại Provider)**:
   - Dựng `tx` chỉ có `inputs = [vault]`, `outputs = [successor, newProviderPayoutCell(142/146/148 CKB)]`, `outputsData = [succData16, amount16]`.
   - Chỉ `feeSigner` trả capacity + phí (`addCellDeps` → `completeInputsByCapacity(feeSigner)` → `completeFeeBy(feeSigner, feeRate)` → `feeSigner.sendTransaction(tx)`).

#### 5.2.3 Tra cứu Preimage `owner_lock` cho `close` (Quyết định 11)

Do `VaultConfig` chỉ lưu `owner_lock_hash` (32B) và các giao dịch `collect` kế tiếp không còn chứa `owner_lock` `[đã chạy: r5-offchain-checks.cjs]`, Keeper (và SDK `close`) thực hiện:
1. Kiểm tra cache cục bộ `Map<owner_lock_hash, Script>` (an toàn lưu vĩnh viễn vì `blake2b-256(Script)` là bất biến).
2. Nếu miss, gọi `client.findTransactions({ script: vaultLock, scriptType: "lock", scriptSearchMode: "exact", groupByTransaction: true }, "asc", 1)` để lấy giao dịch sớm nhất (chính là `createVault`).
3. Lấy nội dung giao dịch qua `client.getTransactionNoCache(earliestTxHash)`, quét mọi `outputs[].lock` và resolve mọi `inputs[].previousOutput` để tìm `Script` có `script.hash() === owner_lock_hash`.
4. Nếu tìm thấy → lưu cache và dùng làm `lock` của output hoàn tiền. Nếu không tìm thấy (vault tạo tay ngoài SDK không có input/change từ `owner_lock`) → log cảnh báo có cấu trúc và bỏ qua (Owner vẫn tự `cancel`/`rescue` được).

#### 5.2.4 Máy trạng thái Xử lý Lỗi RPC & Bảo mật Vận hành

| Mẫu lỗi quan sát (`[đã chạy: s1.cjs, race.cjs, s23.cjs]`) | Nguyên nhân | Hành động của Keeper |
|---|---|---|
| `Immature(Inputs[0])` | Đánh giá `tip` lệch hoặc block vừa reorg nhẹ; chưa đến `base + N - 3` | Không clear cache lỗi, không tăng phí; chờ chu kỳ poll sau (backoff theo block) |
| `TransactionFailedToResolve ... Unknown(OutPoint(...))` | Vault đã bị Owner `cancel`/`topUp` hoặc bị Keeper khác thu/đóng; hoặc input phí đã bị tiêu | Gọi **`client.cache.clear()`**; log tách bạch `VAULT_SPENT` vs `FEE_CELL_SPENT`; bỏ qua vault ở chu kỳ này |
| `PoolRejectedRBF ... expect it to >= ...` | Có tx xung đột đang nằm trong mempool (Owner `cancel` hoặc tự xung đột UTXO) | Gọi **`client.cache.clear()`**; kiểm tra tx đang chờ có dùng cùng vault outpoint không để log tách bạch `OWNER_OR_PEER_CONFLICT` vs `SELF_CONFLICT`; **không** tự động đấu giá RBF chống lại Owner |
| `Max fee rate exceeded limit 10000000` | Phí mạng vượt ngưỡng bảo vệ mặc định `10,000,000 shannons/KB` của CCC `[nguồn: CCC]` | Dừng gửi, phát cảnh báo vận hành; cấu hình `MAX_FEE_RATE` (mặc định `<= 100_000` shannons/KB trên testnet) |
| `status === "rejected"` sau khi gửi | Bị RBF thay thế hoặc evicted khỏi mempool | Gọi **`client.cache.clear()`**, ghi log lý do từ chối và đánh giá lại ở chu kỳ sau |
| Lỗi RPC timeout / HTTP 5xx | Node tạm ngắt | Exponential backoff (2s → 4s → 8s → tối đa 30s) |

*Lưu ý vận hành*: `FEE_PRIVKEY` chỉ nạp đủ CKB cho chi phí gas + dự phòng fallback (1–2 cell `148 CKB`), giám sát số dư định kỳ và tách hoàn toàn với `PROVIDER_PRIVKEY`.

### 5.3 Demo API — Cổng Truy cập HTTP 402 (`demo-api/`)

#### 5.3.1 Sơ đồ Tuần tự Luồng HTTP 402

```mermaid
sequenceDiagram
    autonumber
    participant C as "Client (Web UI / CLI)"
    participant W as "Wallet (MetaMask / Secp256k1)"
    participant API as "Demo API (HTTP 402)"
    participant RPC as "CKB Node & Indexer"

    C->>API: "GET /premium (chua co auth)"
    API-->>C: "402 Payment Required { offer, nonce, expiresAt, origin }"

    Note over C,RPC: "Neu chua co vault dang tra tien:"
    C->>W: "Ky tx createVault (Vault + tra ky 1 + UDT change + input owner_lock)"
    W-->>C: "Signed tx"
    C->>RPC: "send_transaction -> wait committed + get_indexer_tip >= blockNumber"
    RPC-->>C: "Committed & Indexed"

    C->>API: "GET /premium (lay nonce moi neu can)"
    API-->>C: "402 { offer, nonce, expiresAt, origin }"
    C->>W: "signMessage(canonicalMessage(origin, nonce, expiresAt))"
    W-->>C: "Signature { signature, identity, signType }"

    C->>API: "GET /premium + Header X-Autopay-Auth (nonce + Signature)"
    Note over API: "1. Atomic pop(nonce) truoc moi await"
    Note over API: "2. Server tu dung expectedMessage tu DEMO_API_ORIGIN tinh"
    Note over API: "3. Regex identity + 65B sig + Signer.verifyMessage trong try/catch"
    API->>RPC: "get_tip_block_number + get_indexer_tip -> effectiveTip = min(nodeTip, indexerTip)"
    API->>RPC: "findTransactions(offer_vault_lock exact, desc, limit=10)"
    RPC-->>API: "Danh sach tx moi nhat"
    API->>RPC: "getTransactionNoCache + output-first + immutable body LRU (input caps)"
    RPC-->>API: "Xac nhan khoan tra trong (effectiveTip - (N+G), effectiveTip]"
    API-->>C: "200 OK { data, sessionToken, expiresAtBlock }"

    C->>API: "GET /premium + Authorization: Bearer sessionToken"
    Note over API: "Kiem HMAC (length check + timingSafeEqual) + kiem lai cua so N+G tren chain"
    API-->>C: "200 OK (hoac 402 neu da het han N+G)"
```

#### 5.3.2 Đặc tả Endpoints, Headers, CORS & Payload Schemas

- **Headers bảo mật bắt buộc trên mọi response `402`/`200`/`401`/`429`**: `Cache-Control: no-store`, `Content-Type: application/json`.
- **Giới hạn kích thước đầu vào**: Header xác thực (`X-Autopay-Auth` / `Authorization`) bắt buộc `<= 4 KB` (vượt ngưỡng trả **`431 Request Header Fields Too Large`** hoặc `400 Bad Request`); nếu có endpoint `POST` nhận JSON body thì giới hạn body `<= 4 KB` (vượt ngưỡng trả `413 Payload Too Large`).
- **Cấu hình CORS Preflight (cho Web UI gọi chéo origin)**:
  - Phân tách rõ **`DEMO_API_ORIGIN`** (origin định danh cố định của API, dùng để dựng canonical challenge message — không bao giờ lấy từ header client) với **`DEMO_API_CORS_ORIGINS`** (danh sách origin frontend được phép truy cập, ví dụ `https://autopay-ui.example.com`).
  - Vì `GET /premium` kèm custom header `X-Autopay-Auth` / `Authorization` sẽ kích hoạt trình duyệt gửi CORS preflight **`OPTIONS /premium`**, server bắt buộc xử lý `OPTIONS` và chỉ phản hồi `Access-Control-Allow-Origin: <origin>` khi `Origin` khớp chính xác một mục trong `DEMO_API_CORS_ORIGINS`, cùng `Access-Control-Allow-Methods: GET, OPTIONS`, `Access-Control-Allow-Headers: X-Autopay-Auth, Authorization, Content-Type`, `Vary: Origin`.
- **Khởi động an toàn (Fail-fast)**: Kiểm tra `DEMO_API_ORIGIN` hợp lệ, `DEMO_API_CORS_ORIGINS` không chứa wildcard `*` khi kèm credentials, `DEMO_API_HMAC_SECRET` có độ dài `>= 32` byte (thoát ngay khi khởi động nếu thiếu hoặc ngắn), và `provider_lock` không phải ACP và dành riêng cho Autopay.

1. **`GET /premium`** (Không có auth hoặc auth không đủ quyền thanh toán → `402 Payment Required`):
   - **Response `402`**:
     ```json
     {
       "error": "payment_required",
       "origin": "https://autopay-demo.example.com",
       "offer": {
         "offerId": "premium-api-v1",
         "providerLock": { "codeHash": "0x...", "hashType": "type", "args": "0x..." },
         "tokenType": null,
         "amount": "6100000000",
         "periodBlocks": "100",
         "graceBlocks": "15",
         "vaultCodeHash": "0x...",
         "vaultHashType": "data2"
       },
       "challenge": {
         "nonce": "32-byte-hex-from-crypto-randomBytes",
         "expiresAt": "2026-12-08T16:20:00.000Z"
       }
     }
     ```
   - **Response `429 Too Many Requests`**: Trả về khi kho nonce đạt giới hạn tối đa `MAX_ACTIVE_NONCES` (ví dụ `10_000`) ngay cả sau khi đã dọn toàn bộ nonce hết hạn — **tuyệt đối không** đuổi nonce còn hạn kiểu FIFO/LRU để ngăn kẻ tấn công flood đá văng người dùng thật đang ký MetaMask (Quyết định 12 `[nguồn: Roadmap §2.3 #28]`).
2. **`GET /premium` với xác thực chữ ký một lần** (header JSON base64url `X-Autopay-Auth` chứa `{ nonce, signature, identity, signType }`):
   - **Response `200 OK`**:
     ```json
     {
       "status": "ok",
       "resource": { "message": "Premium payload unlocked by CKB Autopay Vault" },
       "access": {
         "ownerLockHash": "0x...",
         "lastPaymentTxHash": "0x...",
         "lastPaymentBlock": "12345678",
         "expiresAtBlock": "12345793"
       },
       "sessionToken": "<base64url(payload)>.<base64url(hmac_sha256)>"
     }
     ```
     *(Ghi chú ngữ nghĩa biên: `expiresAtBlock = lastPaymentBlock + N + G` là **cận trên loại trừ (exclusive)** — truy cập hợp lệ khi và chỉ khi `effectiveTip < expiresAtBlock`, tức `effectiveTip ∈ [12345678, 12345792]`; tại block `12345793` yêu cầu sẽ nhận `402`.)*
   - **Response `401 Unauthorized`**: Sai/hết hạn/dùng lại nonce, sai định dạng `identity`/`signature`/`signType`, chữ ký không khớp, hoặc `sessionToken` sai độ dài/sai HMAC/hết hạn.
   - **Response `402 Payment Required`**: Chữ ký hợp lệ chứng minh quyền sở hữu `owner_lock_hash`, nhưng không có khoản thanh toán hợp lệ cho `offer_vault_lock` của caller trong cửa sổ `(effectiveTip - (N + G), effectiveTip]`.

#### 5.3.3 Xác thực Nonce, Canonical Message, Đa Chữ ký & Session Token (Quyết định 12)

1. **Canonical Message dựng hoàn toàn phía server**:
   ```text
   CKB Autopay Vault Login
   Origin: <DEMO_API_ORIGIN>
   Offer: <offerId>
   Nonce: <nonce>
   Expires-At: <stored.expiresAt>
   ```
   - `DEMO_API_ORIGIN` được đọc từ biến môi trường cấu hình tĩnh lúc khởi động server; **tuyệt đối không** lấy từ header `Origin` hay `Host` của request.
   - Client **không** gửi chuỗi `message` lên để server verify; server tự dựng lại `expectedMessage` từ `(DEMO_API_ORIGIN, offerId, nonce, stored.expiresAt)`.
2. **Atomic Nonce Consumption (Chống Race Condition `async`)**:
   - Sinh nonce tối thiểu 128-bit (`crypto.randomBytes(32).toString("hex")` = 256-bit).
   - Kho nonce là `Map<string, { expiresAtMs: number; expiresAtIso: string }>` với TTL = **5 phút** (`300_000` ms) và sức chứa tối đa `MAX_ACTIVE_NONCES`.
   - Khi xác thực: thực hiện đồng bộ (trước mọi `await`) `const rec = nonceStore.get(nonce); nonceStore.delete(nonce);` — đảm bảo hai request gửi song song cùng một nonce chỉ có đúng một request đi qua được bước kiểm tra `[nguồn: Roadmap §2.3 #20]`.
   - Kiểm tra `rec !== undefined && Date.now() <= rec.expiresAtMs`.
3. **Xác thực Đa Chữ ký & Ánh xạ 1:1 sang `owner_lock`**:
   - Kiểm tra `signature` khớp `/^0x[0-9a-fA-F]{130}$/` (đúng 65 byte hex).
   - Chỉ chấp nhận đúng 2 giá trị `signType`:
     - **`CkbSecp256k1`**: kiểm `identity` khớp `/^0x(02|03)[0-9a-fA-F]{64}$/` (compressed secp256k1 pubkey 33 byte, khắc phục việc `verifyMessageCkbSecp256k1` trong CCC 1.24.0 không tự kiểm độ dài `[nguồn: CCC secp256k1Signing.ts:36-48]`); dựng `ownerLock = Script.fromKnownScript(client, KnownScript.Secp256k1Blake160, hashCkbShort(identity))`.
     - **`EvmPersonal`**: kiểm `identity` khớp `/^0x[0-9a-fA-F]{40}$/` (địa chỉ EVM 20 byte); dựng `ownerLock = Script.fromKnownScript(client, KnownScript.OmniLock, hexFrom([0x12, ...bytesFrom(identity), 0x00]))` `[nguồn: CCC signerEvm.ts:76-82, evm/verify.ts:7-19]`.
   - Bọc `await ccc.Signer.verifyMessage(expectedMessage, new ccc.Signature(signature, identity, signType))` trong `try/catch`: mọi ngoại lệ giải mã/đường cong đều chuyển thành `401`, không bao giờ để rò rỉ `500`.
4. **Session Token HMAC-SHA256**:
   - Payload JSON: `{ ownerLockHash, offerId, exp }` với `exp <= now + 3600s` (1 giờ).
   - Xác minh chữ ký HMAC bằng Node `crypto.createHmac("sha256", DEMO_API_HMAC_SECRET)`: **bắt buộc kiểm `actualBuf.length === expectedBuf.length` trước khi gọi `crypto.timingSafeEqual(actualBuf, expectedBuf)`** (tránh crash `ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH` `[đã chạy: r5-offchain-checks.cjs]`).
   - **Quan trọng**: Session token chỉ thay thế bước ký ví cho các request lặp lại trong 1 giờ; mọi request `GET /premium` **vẫn phải chạy bước 5.3.4 kiểm cửa sổ thanh toán on-chain**, nên huỷ vault không bao giờ bị kéo dài quyền vượt quá khung đã trả `N + G`.

#### 5.3.4 Thuật toán Xác minh Thanh toán On-chain (Quyết định 9)

Cho caller có `owner_lock_hash` đã xác thực và cấu hình `offer` (`providerLock`, `tokenType`, `amount`, `periodBlocks = N`, `graceBlocks = G`):

1. **Dựng `offer_vault_lock` chính xác 88 byte** cho chính caller:
   `args = provider_lock_hash ‖ owner_lock_hash ‖ u128_le(offer.amount) ‖ u64_le(0x8000_0000_0000_0000n | N)`.
2. **Xác định mốc `effectiveTip` chống Indexer Lag**:
   - Đọc `nodeTip = await client.getTip()` (`get_tip_block_number`, nhẹ hơn `getTipHeader()` `[nguồn: CCC client.ts:175]`) và `indexerTip = BigInt((await rawRpc("get_indexer_tip")).block_number)`.
   - Đặt **`effectiveTip = nodeTip < indexerTip ? nodeTip : indexerTip`** và cận dưới cửa sổ `minValidBlock = effectiveTip + 1n > (N + G) ? effectiveTip - (N + G) + 1n : 0n` (cửa sổ bao hàm `[minValidBlock, effectiveTip]`, tương đương `(effectiveTip - (N + G), effectiveTip]`), tránh từ chối nhầm khi indexer trễ vài block so với node tip.
3. **Truy vấn lịch sử giao dịch theo thứ tự giảm dần (O(1) trước spam cũ)**:
   - Gọi `client.findTransactions({ script: offerVaultLock, scriptType: "lock", scriptSearchMode: "exact", groupByTransaction: true }, "desc", 10)` — **KHÔNG truyền `filter.blockRange` trên RocksDB indexer tích hợp** vì RocksDB không seek theo `block_range` mà duyệt bỏ qua bằng `continue` `[nguồn: ckb/util/indexer/src/service.rs:473-545]`.
   - *(Ghi chú mở rộng)*: Nếu sau này chuyển sang `rich-indexer` (SQL/indexed `block_range`), truyền khoảng nửa mở đã kẹp chống underflow `[numToHex(minValidBlock), numToHex(effectiveTip + 1n)]` `[nguồn: ckb-jsonrpc-types indexer.rs:93-128]` `[đã chạy: r5-offchain-checks.cjs]`.
   - Khởi tạo biến đếm `scanned = 0`, `rpcResolves = 0`. Duyệt từng bản ghi `txRec`:
     - Nếu `scanned >= MAX_TXS_PER_CHECK` (mặc định `50`) hoặc `rpcResolves >= MAX_RPC_RESOLVES_PER_CHECK` (mặc định `100`) → dừng, trả `false` (402).
     - Nếu `txRec.blockNumber < minValidBlock` → **dừng sớm ngay lập tức** (vì thứ tự `"desc"`), trả `false`.
     - Nếu `txRec.blockNumber > effectiveTip || effectiveTip - txRec.blockNumber < MIN_CONFIRMATIONS` → bỏ qua (`continue`; bảo vệ cả trường hợp `MIN_CONFIRMATIONS === 0` khi `nodeTip < indexerTip`).
4. **Kiểm tra Tx bằng `getTransactionNoCache` — Lọc `outputs` trước (Short-circuit)**:
   - **Bắt buộc gọi `txRes = await client.getTransactionNoCache(txRec.txHash)`** (tuyệt đối không dùng `client.getTransaction` vì nó rơi về `ClientCacheMemory` nếu node trả `null` sau reorg/eviction `[nguồn: CCC client.ts:1060-1071]`). Nếu `txRes?.status !== "committed"` hoặc `txRes.blockNumber == null` hoặc `txRes.blockNumber < minValidBlock` hoặc `txRes.blockNumber > effectiveTip` hoặc `effectiveTip - txRes.blockNumber < MIN_CONFIRMATIONS` → bỏ qua.
   - Đếm mọi output mang code trong `VAULT_CODES`: phải có **đúng 1 output vault**, khớp chính xác `offerVaultLock` (`lock.eq(offerVaultLock)`) và khớp chế độ type (`type == null && data === "0x"` cho CKB; `type?.eq(T) && bytesFrom(data).length === 16` cho xUDT). Không đạt → bỏ qua ngay **không resolve input**.
   - Tính tổng `provider_out`:
     - CKB mode: tổng `capacity` các output có `lock.hash() === providerLockHash && type == null && data === "0x"`.
     - xUDT mode: tổng `u128` các output có `lock.hash() === providerLockHash && type?.eq(T) && bytesFrom(data).length === 16` (siết đúng 16 byte khớp filter `[16, 17]` của Keeper và Lock).
   - Nếu `provider_out < offer.amount` → bỏ qua ngay **không resolve input**.
   - Kiểm trần số input: nếu `tx.inputs.length > MAX_INPUTS_PER_TX` (mặc định `32`) → bỏ qua (chặn tấn công phóng đại RPC bằng hàng trăm input rác).
5. **Resolve Inputs qua Immutable Body LRU Cache & Chống Sybil Cancel+Create**:
   - **Phạm vi LRU Cache (`MAX_TX_CACHE_ENTRIES = 2_000`)**: Chỉ lưu **`txHash → { outputs, outputsData }`** (nội dung thân tx bất biến theo `blake2b-256`, hoàn toàn miễn nhiễm reorg) để tra cứu cell gốc của `inputs[].previousOutput`; **KHÔNG** cache `status === "committed"` hay `blockNumber` cho các tx kiểm tra ở bước 4. Mỗi cache miss gọi `getTransactionNoCache(prev.txHash)` và tăng `rpcResolves` (dừng ngay nếu vượt `MAX_RPC_RESOLVES_PER_CHECK`).
   - Đếm mọi input mang code trong `VAULT_CODES`:
     - Nếu `vaultInputs.length > 1` → bỏ qua.
     - Nếu `vaultInputs.length === 1`: bắt buộc `vaultInputs[0].lock.eq(offerVaultLock)` và khớp chế độ type (`None` hoặc `T`). **Luật này chặn triệt để tấn công Sybil `cancel vault_A + create vault_B` dùng chung 1 lần trả** `[đã chạy: r5-offchain-checks.cjs]`.
   - Tính `provider_in` tương ứng (CKB: mọi input mang `providerLockHash`; xUDT: mọi input mang `providerLockHash && type?.eq(T) && bytesFrom(data).length >= 16`).
   - Nếu `provider_out - provider_in >= offer.amount` → **Hợp lệ! Trả về `{ txHash, blockNumber: txRes.blockNumber, expiresAtBlock: txRes.blockNumber + N + G }`** (exclusive: hợp lệ khi `effectiveTip < expiresAtBlock`)!
6. **Tham số ân hạn `G` cấu hình được**:
   - **Testnet**: `G = keeper_poll_blocks + 10` (phủ đầu xa của `ProposalWindow(2, 10)` để Keeper trễ nhẹ không gây đứt quyền).
   - **Devnet (test với `N = 10`)**: đặt `G < N` (ví dụ `G = 3`) để kiểm thử được cả biên `N + G - 1` (hợp lệ) / `N + G` (`402`) lẫn cảnh báo nạp thêm `Bt - Bp > G` `[nguồn: Roadmap §2.3 #28]`.

### 5.4 Web UI (`app/`)

- **Tích hợp ví**: Tái sử dụng khung Next.js + `@ckb-ccc/connector-react` 2.3.1 từ `week-4/src/ccc-next-app`, ghim địa chỉ Owner của MetaMask về địa chỉ khuyến nghị `OmniLock 0x12` (`args = [0x12, ...20B_evm, 0x00]`) `[nguồn: CCC signerEvm.ts:76-82]`. *Lưu ý devnet*: nếu test `SignerEvm` trên devnet, cần đăng ký thêm `KnownScript.PWLock` trong script map của `ClientPublicTestnet` vì `SignerEvm.prepareTransaction` luôn gọi `getKnownScript(KnownScript.PWLock)` `[nguồn: CCC signerEvm.ts:121-128]`.
- **Các hàng rào bảo vệ UX bắt buộc**:
  1. **Màn hình xác nhận Offer trước khi ký**: Hiển thị rõ `amount`, `period` (block & ước lượng phút), token `T` (nếu xUDT), số lần thu trả được (`floor((C - 129)/amount)` hoặc `floor(tokens/amount)`), và phần dự trữ `129 / 210 / 214 CKB` sẽ nằm lại trong vault cho tới khi `cancel`/`close`.
  2. **Cảnh báo nạp cell cho `owner_lock` & Deadlock 0-cell**: Kiểm tra số dư CKB thuần tại địa chỉ `OmniLock 0x12` (không chỉ tổng số dư ví vì MetaMask có thể giữ tiền ở `0x01`/`PWLock` `[đã chạy: week-4/report.md:39-40]`); cảnh báo nếu giao dịch sắp tiêu sạch cell CKB thuần cuối cùng.
  3. **Cảnh báo thời điểm `topUp` / `partialWithdraw` (`Bt - Bp > G`)**: Tính khoảng cách từ block khoản trả cuối `Bp` đến `tip` hiện tại; nếu `tip - Bp <= G` cho phép nạp ngay; nếu `tip - Bp > G`, hiển thị rõ số block quyền truy cập 402 sẽ bị gián đoạn (`tip - Bp - G` block) và gợi ý nạp ngay sau lần thu tiếp theo `[nguồn: Roadmap §2.3 #18]`.
  4. **Đếm ngược chu kỳ & Trạng thái đồng bộ minh bạch**: Đọc `block_number` của vault cell trực tiếp từ raw JSON-RPC `get_cells` để hiển thị số block còn lại đến kỳ thu kế tiếp (do `findCellsOnChain` của CCC bỏ qua `block_number` `[nguồn: CCC transformers.ts:285-306]`). Sau khi gửi `createVault`, hiển thị tiến trình `Pending → Proposed → Committed → Indexer Synced (get_indexer_tip)` trước khi kích hoạt nút gọi `GET /premium` ký bằng `EvmPersonal`.
  5. **Trang Provider**: Liệt kê các vault đang hoạt động theo prefix Provider (raw `get_cells`), đánh dấu vault sắp đến hạn / sắp cạn tiền cần `close`, và tổng hợp doanh thu theo từng loại tài sản (CKB / xUDT `T`).

---

## 6. Mô hình Đe doạ & Phân tích Bảo mật (Threat Model & Security Matrix)

### 6.1 Ma trận Đe doạ Toàn diện

#### A. Các vector tấn công On-chain (L1)

| ID | Vector tấn công | Kẻ tấn công | Biện pháp giảm thiểu | Rủi ro tồn dư / Giới hạn | Test kiểm chứng |
|---|---|---|---|---|---|
| **T-01** | Thu sớm hoặc dùng `since` sai cờ (bit 56 bật, absolute, metric `11`/epoch/timestamp, `period = 0`) hoặc cấu hình `amount = 0` để xoay outpoint vault liên tục | Keeper xấu | `check_since` kiểm `flags_is_valid()`, `is_relative()`, `LockValue::BlockNumber(v)` với `v > 0`, `s.flags() == p.flags()`, `input_since >= period_since` (QĐ 2); từ chối `amount == 0` (`ZeroAmount`) ở cả `collect` lẫn `close`; node chạy `SinceVerifier` | `ckb-testtool` không chạy `SinceVerifier` → bù bằng E2E devnet | `vault-core` tests + `ckb-testtool` raw `u64` + devnet `s1` |
| **T-02** | Đặt cell cũ đủ hạn ở `Inputs[0]` và vault mới ở `Inputs[1]` để vượt khoá thời gian | Keeper xấu | Luôn gọi `load_input_since(0, Source::GroupInput)` và `load_cell_capacity(0, Source::GroupInput)` (QĐ 2, 4, 10) | Không còn | `ckb-testtool`: vault tại `Inputs[1]` + đột biến tay syscall `GroupInput → Input` |
| **T-03** | Gộp nhiều vault (cùng group, khác group, khác `hash_type`, hoặc bản deploy cũ + mới) dùng chung 1 payout hoặc 1 khoản hoàn `close` | Keeper / Closer xấu | Non-owner mode đòi đúng 1 input và `<= 1` output mang `code_hash ∈ VAULT_CODES` trên toàn bộ tx (QĐ 3) | Không chặn được script của *dự án bên ngoài* cũng đếm theo `provider_lock_hash` → Provider phải dùng lock nhận tiền riêng cho Autopay | `ckb-testtool`: 6 test đa vault (collect, close, cross-deploy, cross-`hash_type`, mixed owner+collect) |
| **T-04** | Gắn Type Script độc hại (`output-only`) lên successor, payout CKB hoặc tiền hoàn `close` để khoá vĩnh viễn cell | Keeper / Closer xấu | CKB collect/close yêu cầu `type == None` trên successor, payout và tiền hoàn; xUDT đòi đúng `type == T` (hoặc `type == None` cho tiền hoàn CKB ở `close`) (QĐ 4, 10, 11) | Không còn (đã chứng minh lỗ hổng tương ứng trên CadencePay v3 `[đã chạy]`) | `ckb-testtool`: payout/successor/refund mang type lạ |
| **T-05** | Đính >=1 byte data rác vào payout/refund CKB (ẩn khỏi CCC `[0, 1]`) hoặc đính >16B data rác vào payout/refund xUDT (ẩn khỏi filter `[16, 17]` của Keeper) | Keeper / Closer xấu | CKB đòi `data_len == 0` (1-byte probe) trên input vault, successor, payout và refund; plain xUDT đòi **chính xác 16 byte** (`Ok(16)`) trên vault `collect`, successor, payout `T` và refund `T` (trong khi input netting vẫn đếm mọi input `T` `>= 16B`) (QĐ 4, 10, 11) | Extension script xUDT cần `XudtData` >16B nằm ngoài phạm vi MVP | `ckb-testtool` + `vault-core` (`BadInputData`, `SuccessorTail`, `Underpaid`, `RefundMissing`) |
| **T-06** | Tái sử dụng cell có sẵn của Provider làm payout giả (recycling attack), kể cả cell `T` có `> 16B` data | Keeper xấu | Tính ròng (netting): `sum(provider_outputs) - sum(provider_inputs) >= amount` cho cả CKB và xUDT `T`; phía input xUDT đếm mọi cell `T` có `len >= 16` (`Ok(16) \| LengthNotEnough`) để không bao giờ đếm thiếu input của Provider (QĐ 4, 10) | Ở chế độ CKB, Keeper không được trả phí từ cell của Provider (QĐ 7) | `ckb-testtool`: provider recycle CKB & xUDT (gồm cell `T` 17B ở input) + fee từ cell provider (`Underpaid`) |
| **T-07** | Đốt token xUDT trên successor hoặc payout (xUDT RFC 0025/0052 cho phép đốt) | Keeper xấu | Lock kiểm chính xác `succ_tokens == in_tokens - amount`, `succ_cap == in_cap`, `out_data.len() == 16`, và `net_provider_tokens >= amount` (QĐ 10) | Không còn | `xudt-vault/lock/` (11 cases với xUDT thật) + W10 suite |
| **T-08** | Gây OOM heap CKB-VM bằng cell lạ có `lock.args` lớn hoặc cell xUDT data quá khổ | Keeper xấu | **0 heap allocation** trên toàn bộ luồng nóng: đọc `code_hash` bằng stack `[u8; 48]` (`LengthNotEnough(n) if n >= 48`), `load_cell_type_hash` 32B stack, `load_amount_16_exact` / `load_amount_16_prefix` 16B stack, không gọi `high_level::load_cell_data` hay `load_cell_lock` | Không còn trên luồng thực thi Lock Script | `xudt-vault/lock/`: `successor extra tail data rejected before alloc` + kiểm toán 0-heap W10 |
| **T-09** | Tràn số nguyên khi cộng capacity/token hoặc trừ `input_cap - amount` với `amount > u64::MAX` | Kẻ cấu hình sai / Attacker | `u128::checked_add` và `u128::checked_sub` trên mọi phép tính số dư | Không còn | `vault-core`: `amount_above_u64_max`, `amount_above_cap` |
| **T-10** | Trộn CKB vault mang data khác rỗng (hoặc `cap < occ + amount` trong `ckb-testtool`) để chồng lấn `collect` và `close` | Người tạo vault sai | `check_collect_ckb` đòi `input_data_empty == true` (`BadInputData`) **và** `input_cap.saturating_sub(occupied) >= amount` (`BadSuccessor`), loại trừ toán học tuyệt đối với `close` | Không còn | `vault-core`: `close_ok_and_collect_rejected_when_ckb_vault_has_data`, `collect_rejected_below_occupied` |
| **T-11** | Đóng sớm (`close`) ngay sau lần thu cuối để phá vault trước khi Owner kịp nạp thêm | Closer xấu | `close` bắt buộc `check_since` (ân hạn trọn 1 chu kỳ) và hoàn 100% về `owner_lock_hash` (QĐ 11) | Nếu Owner không nạp thêm trong suốt 1 chu kỳ sau lần thu cuối, vault có thể bị đóng (đúng thiết kế) | `vault-core`: `close_grace_not_over` + devnet `Immature` |
| **T-12** | Dùng `owner_lock` hoặc `provider_lock` không cần chữ ký (ACP RFC 0026, OmniLock cờ `0x02`/`0x01`, auth `0xFC`) | Attacker | Allowlist nghiêm ngặt trong SDK cho `owner_lock` (`Secp256k1Blake160` 20B và `OmniLock 0x12` cờ `0x00` 22B) và cấm ACP cho `provider_lock` (QĐ 5) | **Giới hạn L1**: Lock chỉ thấy hash 32B nên không chặn được vault tạo tay ngoài SDK với `owner_lock` yếu | SDK unit tests từ chối ACP, OmniLock cờ ≠ 0, auth `0xFC`/`0x01` |
| **T-13** | Vault giả mạo token (`T` giả có type từ chối mọi lần tiêu) để bẫy 142–148 CKB payout của Keeper | Owner / Attacker | Provider chỉ định đúng 1 token `T` (toàn bộ script); Keeper dùng `filter.script = T` + `type.eq(T)` phía client (QĐ 10) | **Giới hạn L1**: Lock không kiểm `code_hash` xUDT; bảo vệ nằm ở Keeper/SDK/Provider | `r1-token-filter.cjs` + Jest devnet test bỏ qua `T36` & token giả |
| **T-14** | Owner bị Deadlock 0-cell ở `owner_lock` hoặc bị **đốt token xUDT dư** khi `createVault`/`topUp`/`cancel` | Lỗi ví / SDK | SDK lọc plain-CKB auth cell (`scriptLenRange: [0,1]`, `outputDataLenRange: [0,1]`), **chủ động tạo output thối UDT** sau `completeInputsByUdt` ở `createVault`/`topUp` và output trả toàn bộ token khi `cancel`, dùng `completeFeeChangeToLock(signer, ownerLock, rate)`, và cảnh báo trước khi tiêu hết cell cuối (QĐ 5) | Owner tiêu hết cell ở ngoài SDK vẫn phải nạp `>= 61/63 CKB` vào `owner_lock` để `cancel`/`rescue` | SDK tests cho plain-CKB auth selection, xUDT change conservation ở `createVault`/`topUp`/`cancel` |

#### B. Các vector tấn công Off-chain (Demo API 402, Keeper, Kinh tế & Vận hành)

| ID | Vector tấn công | Kẻ tấn công | Biện pháp giảm thiểu | Rủi ro tồn dư / Giới hạn | Test kiểm chứng |
|---|---|---|---|---|---|
| **T-15** | Nạp thêm định kỳ mỗi `period - 1` block để reset đồng hồ `since` và dùng dịch vụ miễn phí | Subscriber gian lận | Cấp quyền theo **khoản thanh toán đã commit** trong `(effectiveTip - (N+G), effectiveTip]`, không theo sự tồn tại của vault (QĐ 9) | Owner trung thực nạp thêm khi `Bt - Bp > G` sẽ đứt quyền tạm thời → UI/SDK cảnh báo | `demo-api` test: top-up không gia hạn quyền |
| **T-16** | Sybil `cancel vault_A + create vault_B` trả đúng `1 × amount` để mở quyền cho cả A và B | Subscriber Sybil | Quyết định 9: đòi đúng 1 output vault của chính caller và `0` hoặc `1` input vault khớp chính caller | Không còn | `r5-offchain-checks.cjs` + `demo-api` test |
| **T-17** | Phishing ký nonce trần từ site độc hại / giả header `Origin`/`Host` / replay nonce song song | Attacker | Server tự dựng canonical message từ `DEMO_API_ORIGIN` tĩnh + `stored.expiresAt`; atomic `get+delete` trước mọi `await`; `Cache-Control: no-store` (QĐ 12) | Không còn | `demo-api` tests: sai origin, giả `Origin`/`Host`, 2 request đồng thời cùng nonce |
| **T-18** | Flood `GET /premium` để đẩy nonce còn hạn của người dùng thật khỏi bộ nhớ hoặc gửi payload quá lớn | Attacker DoS | Dọn mục hết hạn rồi trả **`429`** nếu vẫn đạt `MAX_ACTIVE_NONCES` (không đuổi nonce còn hạn); giới hạn kích thước request body `<= 4 KB` (QĐ 12) | Kẻ tấn công có thể gây từ chối tạm thời yêu cầu mới → khuyến nghị thêm rate-limit theo IP ở reverse proxy | `demo-api` test: kho nonce đầy trả `429` và giữ nguyên nonce còn hạn |
| **T-19** | Crash `demo-api` bằng identity/signature sai định dạng hoặc HMAC token sai độ dài (`timingSafeEqual`) | Attacker | Regex chặt (`CkbSecp256k1` 33B / `EvmPersonal` 20B / sig 65B), `try/catch` bọc `verifyMessage`, kiểm `a.length === b.length` trước `timingSafeEqual`, fail-fast nếu `DEMO_API_HMAC_SECRET < 32B` | Không còn | `r5-offchain-checks.cjs` + `demo-api` fuzz/negative tests |
| **T-20** | Làm timeout RPC / phóng đại RPC trên `demo-api` bằng spam lịch sử cũ hoặc tx chứa hàng trăm input rác | Attacker DoS | `order: "desc"` + dừng sớm ở `blockNumber < minValidBlock` (không `blockRange` trên RocksDB) + `MAX_TXS_PER_CHECK` + lọc `outputs` trước + trần **`MAX_INPUTS_PER_TX`** & **`MAX_RPC_RESOLVES_PER_CHECK`** + bounded LRU body cache | Spam > `MAX_TXS_PER_CHECK` tx mới trên chính `offer_vault_lock` trong cửa sổ tốn phí L1 cho kẻ spam | `demo-api` tests: early-stop, `MAX_TXS_PER_CHECK`, `MAX_INPUTS_PER_TX`, output-first |
| **T-21** | Reorg nông làm vô hiệu hoá tx 0-conf hoặc indexer lag làm thu hồi nhầm quyền | PoW Reorg / Indexer Lag | Dùng **`client.getTransactionNoCache`** cho `status === "committed"` & `blockNumber`; LRU chỉ cache **tx body bất biến** (`txHash → { outputs, outputsData }`); tính cửa sổ theo `effectiveTip = min(nodeTip, indexerTip)`; `MIN_CONFIRMATIONS` cấu hình được | Với `MIN_CONFIRMATIONS = 0` trên demo, 1 request có thể lọt trong vài giây reorg rồi bị cắt ngay ở request kế tiếp | `demo-api` unit tests cho reorg fallback & indexer lag |
| **T-22** | Provider xấu ra offer `period = 1` block để rút cạn vault trong vài giây | Provider xấu | SDK từ chối offer `< 100` block (trừ devnet flag); UI hiển thị rõ số block & số lần thu trước khi ký (QĐ 12) | Lock L1 chỉ ép `period > 0` (không ép `>= 100`) để devnet chạy nhanh | SDK unit tests + UI checklist |
| **T-23** | RBF race khi Owner `cancel` thay tx `collect` đang chờ, làm bẩn `ClientCacheMemory` của Keeper | Owner / Mạng | Keeper quét bằng raw JSON-RPC `get_cells` (có `block_number`, bỏ qua cache), chạy tuần tự 1 tx in-flight, gọi `client.cache.clear()` khi lỗi hoặc đầu vòng poll nhàn rỗi (QĐ 7) | Trễ tối đa 1 chu kỳ poll sau RBF | `r5-offchain-checks.cjs` + devnet RBF recovery test |
| **T-24** | Keeper gộp xUDT 2-signer lỗi thiếu phí hoặc hỏng chữ ký `feeSigner`, hoặc kẹt khi Provider có 0 cell `T` | Lỗi vận hành | Gọi `providerSigner.prepareTransaction` trước `completeFeeBy(feeSigner)`; lọc cell `T` 16B sạch; tự fallback tạo cell `T` mới bằng fee key (QĐ 7) | Fallback tốn tạm `142/146/148 CKB` từ fee key (tiền vẫn thuộc về Provider) | `r5-offchain-checks.cjs` + devnet 2-signer & 0-cell fallback test |
| **T-25** | Dịch vụ của Provider / Keeper chết hoàn toàn — người dùng bị kẹt tiền | Sự cố vận hành | CLI `rescue` độc lập gửi trực tiếp tới CKB RPC công cộng hoặc node cá nhân (QĐ 6) | Yêu cầu tối thiểu 1 cell CKB thuần tại `owner_lock` | Acceptance test `rescue` khi Keeper tắt |

### 6.2 Tổng hợp Giới hạn đã Biết (Known Limits)

Mọi giới hạn cố hữu của thiết kế được công khai minh bạch (đưa nguyên văn vào mục *Known Limits* của README):
1. **Truy vấn góc nhìn Subscriber**: Do `provider_lock_hash` đứng đầu `args`, view Subscriber quét theo prefix `code_hash` rồi lọc phía client (S2); không tối ưu nếu số vault toàn mạng rất lớn.
2. **Đồng hồ tương đối & nạp thêm**: Relative `since` khởi động lại sau mỗi lần thu muộn hoặc nạp thêm/rút một phần; nạp thêm ngoài `G` block sau khoản trả gần nhất sẽ làm gián đoạn quyền truy cập `Bt - Bp - G` block.
3. **Chỉ hỗ trợ block metric & plain xUDT (16B)**: Không hỗ trợ epoch/timestamp metric và không hỗ trợ extension script xUDT yêu cầu `XudtData` >16B trên payout/vault `collect`.
4. **Không kiểm cấu hình lúc tạo trên L1**: Lock Script không chạy trên output nên không ngăn được vault tạo tay với `args` xấu (nhưng `collect`/`close` sẽ từ chối `period_since` xấu hoặc `amount == 0`, và Owner luôn `cancel` được).
5. **Giới hạn Allowlist & 402**: Chỉ hỗ trợ `Secp256k1Blake160` (20B) + `CkbSecp256k1` và MetaMask `OmniLock 0x12` cờ `0x00` (22B) + `EvmPersonal`.
6. **Điều kiện Owner Mode 1 cell CKB thuần**: `cancel`, `rescue`, `topUp` cần tối thiểu 1 cell sống CKB thuần `>= 61/63 CKB` tại `owner_lock`.
7. **Preimage `owner_lock` cho `close`**: Đảm bảo 100% với vault tạo bởi SDK; vault tạo tay ngoài SDK mà `owner_lock` chưa từng xuất hiện trên chain sẽ bị Keeper bỏ qua khi `close` (Owner vẫn tự `cancel` được).
8. **Thời gian ân hạn sau khi huỷ**: Owner huỷ vault vẫn giữ quyền truy cập tới hết block `Bp + N + G - 1` (hết hạn tại `expiresAtBlock = Bp + N + G`, tức tối đa thêm `G` block sau chu kỳ `N` đã trả).
9. **Kiểm định loại token off-chain**: Bản chất token `T` được bảo vệ ở tầng Provider/Keeper/SDK, không phải Lock Script.
10. **Cách ly địa chỉ nhận của Provider**: Provider phải dùng một `provider_lock` yêu cầu chữ ký (không ACP) dành riêng cho Autopay để tránh kịch bản script bên thứ ba dùng chung payout theo `lock_hash`.
11. **Kinh tế Keeper bên thứ ba ở chế độ xUDT**: Keeper không giữ khoá Provider phải tự ứng `142/146/148 CKB` cho mỗi payout cell `T` mới.
12. **Bất biến (không nâng cấp in-place)**: Sửa lỗi Lock đòi hỏi deploy `data2` mới và Owner tự di cư.

---

## 7. Chiến lược Kiểm thử, Xác minh & Vận hành

### 7.1 Tháp Kiểm thử (Test Pyramid)

| Tầng | Công cụ | Phạm vi & Mục tiêu định lượng | Trạng thái hiện tại |
|---|---|---|---|
| **1. Pure Core Unit & Mutation Tests** | `cargo test` + `cargo-mutants` 27.1.0 trên host | `vault-core` (`#![no_std]`): **mỗi điều kiện 1 test riêng**, gồm args cấu hình sai (`amount == 0`, `period == 0`, metric lạ, bit dự trữ, `successor_cap < occupied`); mục tiêu **100% mutant killed (0 missed)** | Nguyên mẫu `vault-core-mutants/` đạt **39/39 tests, 30/30 mutants caught** `[đã chạy]` (bổ sung tests `ZeroAmount` & `occupied` ở W9) |
| **2. On-chain Adversarial Tx Suite** | `ckb-testtool` 1.1.1 + binary `xudt` thật (`devnet/specs/xudt`) | Happy paths + **≥ 22 tấn công CKB** + **≥ 11 tấn công xUDT** (gồm payout/refund >16B & provider input >16B netting) + **≥ 9 tấn công `close`** + **Args cấu hình sai** (mỗi test assert đúng mã lỗi `Error`); + **bảng đột biến tay M1–M8** cho lớp syscall (xoá từng check & đổi `Source::GroupInput → Source::Input`) | Nguyên mẫu `xudt-vault/lock/` qua **11/11 cases** (**58,372 / 66,059 cycles** trên Rust 1.100.0 + Clang 18.1.3 `[đã chạy]`) |
| **3. Cycle Profiling & Replay** | `dump_tx` + `ckb-debugger` 1.1.2 (`-f`) + `offckb debug --tx-hash` | Replay tx bị từ chối bằng `ckb-debugger -f`; đo cycles thực tế của `collect` CKB & xUDT trên testnet | Quy trình đã xác minh từ Tuần 6 (`week-6/report.md:6`) `[nguồn]` |
| **4. Off-chain Unit Tests (SDK & Demo API)** | Jest / Node test runner | Allowlist `owner_lock`, plain-CKB auth selection, xUDT change conservation (`createVault`/`topUp`/`cancel` đa token), `completeFeeChangeToLock`, `CkbSecp256k1` & `EvmPersonal` auth, nonce atomic consume & `429`, `DEMO_API_ORIGIN` & CORS preflight, `timingSafeEqual` length guard, Sybil cancel+create, `getTransactionNoCache`, `effectiveTip`, `MAX_INPUTS_PER_TX` / `MAX_RPC_RESOLVES_PER_CHECK`, early-stop `desc`, biên `N + G - 1` / `N + G` | 6 kiểm tra nền tảng đã xanh trong `r5-offchain-checks.cjs` `[đã chạy]` |
| **5. Devnet E2E & Chaos/RBF Tests** | Jest + `offckb` devnet (hoặc chain cô lập) | Đủ vòng đời CKB & xUDT (kèm `issueToken`), `Immature` thật từ node, raw `get_cells` đọc `block_number`, thu tuần tự 2 vault, gộp xUDT 2-signer + fallback 0 cell `T`, RBF cancel → `cache.clear()` phục hồi, `close` tra preimage + hoàn 0-token CKB thuần, bỏ qua `T36`/token giả, `rescue` khi Keeper tắt | Spikes S1–S3, `race.cjs`, `r1-token-filter.cjs` đã xanh `[đã chạy]` |
| **6. Testnet Live Proof** | Pudge Testnet (`offckb deploy` `data2`) | Bằng chứng tx hash công khai cho deploy, create, collect, cancel, close (cả CKB & xUDT) kèm `VERIFY.md` | Kế hoạch W10–W12 |

### 7.2 Ma trận Truy vết (Traceability Matrix)

| Quyết định / Đe doạ | Thành phần áp dụng | Bằng chứng kiểm chứng | Test Case bắt buộc |
|---|---|---|---|
| **QĐ 0** (xUDT + Close trong lõi) | Toàn hệ thống | `[nguồn: Roadmap §2.4, §3]` `[đã chạy: cadencepay-probe/, xudt-vault/]` | Testnet E2E cả CKB & xUDT |
| **QĐ 1** (`VaultConfig` 88B, `Uint128`) | `vault.mol`, Lock, SDK | `[đã chạy: s6-molecule-nostd/, s23.cjs]` | `layout` 88B, `20e18`, prefix search `s23` |
| **QĐ 2 / T-01, T-02** (`check_since` block > 0, `ZeroAmount`, `GroupInput`) | `vault-core`, Lock | `[nguồn: RFC 0017, ckb-std since.rs]` `[đã chạy: s1.cjs, s1c.cjs, vault-core-mutants]` | Unit tests + `ZeroAmount` + `cargo mutants` 100% + `Inputs[1]` test + devnet `Immature` |
| **QĐ 3 / T-03, T-08** (1 vault input & `<= 1` vault output toàn tx, stack `[u8; 48]`) | Lock (syscall) | `[nguồn: RFC 0022, ckb-gen-types]` `[đã chạy: CCC Script.toBytes()]` | 6 test đa vault + cross-deploy + cross-`hash_type` + owner batch-cancel |
| **QĐ 4 / T-04, T-05, T-06, T-10** (CKB collect, type/data rỗng, `occupied`, netting) | `vault-core`, Lock | `[nguồn: RFC 0022, CCC client.ts:953]` `[đã chạy: cadencepay-probe/, vault-core-mutants]` | ≥ 22 CKB attack tests (`Underpaid`, `BadSuccessor`, `BadInputData`) |
| **QĐ 5 / T-12, T-14** (Owner mode, allowlist, plain-CKB auth, UDT change & cancel, `completeFeeChangeToLock`) | Lock, SDK, UI | `[nguồn: RFC 0026, RFC 0042, CCC signerEvm.ts, signerCkbPublicKey.ts, transaction.ts:2306-2677]` `[đã chạy: week-4/report.md]` | SDK allowlist + plain-CKB auth + UDT change conservation ở `createVault`/`topUp`/`cancel` + 0-cell warning |
| **QĐ 6 / T-25** (CLI `rescue` độc lập) | SDK / CLI | `[nguồn: FiberPass review]` | Acceptance test `rescue` khi Keeper tắt |
| **QĐ 7 / T-06, T-23, T-24** (Min amount, fee key riêng, raw `get_cells`, tuần tự, `cache.clear()`, 2-signer merge) | SDK, Keeper | `[nguồn: CCC transaction.ts:2509, transformers.ts:285-306, ckb-jsonrpc-types indexer.rs:17-28]` `[đã chạy: r5-offchain-checks.cjs, race.cjs]` | `Underpaid` khi phí từ Provider + devnet 2-vault sequential + RBF recovery + 2-signer merge & 0-cell fallback |
| **QĐ 8** (Bất biến `data2`, không Type ID) | Deployment | `[nguồn: RFC 0051, docs.nervos.org script-upgrade-workflow, iCKB]` `[đã chạy: S5]` | Xác minh `scripts.json` (`hashType: "data2"`, `depType: "code"`) |
| **QĐ 9 / T-15, T-16, T-20, T-21** (402 theo chu kỳ trả, chống Sybil, `desc` early-stop, `getTransactionNoCache`, `effectiveTip`, input caps, `get_indexer_tip`) | Demo API, SDK, UI | `[nguồn: ckb indexer/service.rs:473-545, CCC client.ts:175,758-875,1060-1181]` `[đã chạy: r5-offchain-checks.cjs]` | Sybil cancel+create, top-up & post-cancel access, early-stop `desc`, `MAX_TXS_PER_CHECK`, `MAX_INPUTS_PER_TX`, `effectiveTip`, `getTransactionNoCache`, `get_indexer_tip` |
| **QĐ 10 / T-05, T-07, T-08, T-13** (xUDT collect, 0-heap 16B exact outputs, `>= 16B` input netting, `type.eq(T)`) | Lock, `vault-core`, Keeper, SDK | `[nguồn: RFC 0052, RFC 0025, ckb-std high_level.rs:302,485]` `[đã chạy: xudt-vault/, r1-token-filter.cjs]` | ≥ 11 xUDT attack tests (gồm payout/refund 17B & input 17B netting) + devnet lọc `T` vs `T36`/fake |
| **QĐ 11 / T-11** (Permissionless `close`, ân hạn 1 kỳ, 0-token CKB thuần, 16B `T` refund, preimage `owner_lock`) | `vault-core`, Lock, Keeper, SDK | `[nguồn: CadencePay end()]` `[đã chạy: vault-core-mutants, xudt-vault/, r5-offchain-checks.cjs]` | ≥ 9 close attack tests + 0-token plain-CKB refund + 17B refund rejected + preimage recovery từ `createVault` |
| **QĐ 12 / T-17, T-18, T-19, T-22** (Offer min 100b, `DEMO_API_ORIGIN`, CORS preflight, atomic nonce/`429`, `EvmPersonal`/`CkbSecp256k1`, HMAC, `no-store`) | Demo API, SDK, UI | `[nguồn: Owl Pilot, CCC signer/index.ts, secp256k1Signing.ts, evm/verify.ts]` `[đã chạy: r5-offchain-checks.cjs]` | `CkbSecp256k1` & `EvmPersonal`, concurrent nonce, `429` full store, forged `Origin`/`Host`, CORS `OPTIONS`, bad length HMAC `401`, header limit `431`, biên `N+G-1`/`N+G` |

### 7.3 CI/CD & Checklist Sẵn sàng Testnet / Mainnet

**CI/CD (GitHub Actions — đồng bộ `ckb-script-templates` `[nguồn]`):**
- Ghim Rust `1.95.0` trong `rust-toolchain.toml`, cài target `riscv64imac-unknown-none-elf` + `clang 18+`.
- Pipeline bắt buộc xanh trên mọi PR:
  1. `moleculec` schema drift check (so sánh file sinh ra với file commit).
  2. `cargo test` + `cargo clippy -- -D warnings` + `cargo fmt --check` cho `vault-core` và `tests`.
  3. `cargo mutants` trên `vault-core` (fail nếu `missed > 0`).
  4. `make build` binary RISC-V release (`-C target-feature=+zba,+zbb,+zbc,+zbs -C passes=lower-atomic`) + chạy toàn bộ bộ test `ckb-testtool`.
  5. `pnpm test` + `pnpm typecheck` cho `packages/sdk`, `keeper`, `demo-api`, `app`.
- Bật Dependabot (học từ Trickle `[nguồn]`).

**Checklist Sẵn sàng Testnet (W10–W12):**
- [ ] Xác nhận Quyết định 0 với Neon trước 2026-12-13.
- [ ] `vault-core` 0 mutant sót; lớp syscall hoàn tất bảng đột biến tay M1–M8; toàn bộ ≥42 test tấn công `ckb-testtool` xanh.
- [ ] Nạp CKB từ `faucet.nervos.org` cho tài khoản deployer, fee key, owner test (cả Secp256k1 và MetaMask OmniLock `0x12`), phát hành xUDT test.
- [ ] Deploy Lock binary lên Pudge Testnet bằng `offckb deploy --network testnet` (**không** `--type-id`), xác nhận `hashType: "data2"`, `depType: "code"`.
- [ ] Ghi đầy đủ tx hashes lên `VERIFY.md` (deploy, create/collect/cancel/close cho cả CKB & xUDT) + đo cycles bằng `offckb debug --tx-hash <hash> --network testnet`.
- [ ] Cấu hình `DEMO_API_ORIGIN`, `DEMO_API_CORS_ORIGINS`, `DEMO_API_HMAC_SECRET` ngẫu nhiên ≥ 32B (fail-fast khi thiếu), `G = keeper_poll_blocks + 10`, `MAX_ACTIVE_NONCES`, `MAX_TXS_PER_CHECK`, `MAX_INPUTS_PER_TX`, `MAX_RPC_RESOLVES_PER_CHECK`, và tách riêng `FEE_PRIVKEY` ≠ `PROVIDER_PRIVKEY` (dùng `provider_lock` không ACP dành riêng cho Autopay).

**Checklist Bổ sung trước Mainnet (Sau Capstone):**
- [ ] Kiểm toán bảo mật độc lập (external audit) toàn bộ Lock Script & `vault-core`.
- [ ] Nâng `MIN_CONFIRMATIONS` (ví dụ `6–24` block) trên `demo-api` phù hợp giá trị kinh tế thực.
- [ ] Chuyển khoá Keeper sang HSM/KMS hoặc ví nóng giới hạn hạn mức nạp tự động, bổ sung reverse-proxy rate limiting + cảnh báo Prometheus/Grafana cho số dư fee key và độ trễ indexer.
- [ ] Đảm bảo `xUDT` trỏ đúng deployment Mainnet (`hashType: "data1"`, `0x50bd8d66...8a1b95` `[nguồn: CCC clientPublicMainnet.advanced.ts:140-156]`).

---

## 8. Bảng Tra cứu Nguồn & Bằng chứng đã Kiểm chứng

### 8.1 Danh mục Nguồn Sơ cấp (`[nguồn]`)

| Mã | Nguồn sơ cấp | Nội dung đã kiểm chứng |
|---|---|---|
| **S-RFC17** | [RFC 0017: Transaction Valid Since](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0017-tx-valid-since/0017-tx-valid-since.md) | Bit layout `since` (bit 63 relative, bit 62–61 metric, bit 60–56 reserved = 0), mốc relative là block commit input |
| **S-RFC22** | [RFC 0022: Transaction Structure](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0022-transaction-structure/0022-transaction-structure.md) | Lock chỉ chạy cho inputs, Type chạy cả inputs/outputs, script group, công thức capacity |
| **S-RFC25** | [RFC 0025: Simple UDT](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0025-simple-udt/0025-simple-udt.md) | Luật 4: `sum(inputs) >= sum(outputs)` (cho phép đốt token) |
| **S-RFC26** | [RFC 0026: Anyone-Can-Pay Lock](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0026-anyone-can-pay/0026-anyone-can-pay.md) | Mở khoá không chữ ký khi trả lại `>=` CKB/UDT (luật 2.e–2.g) |
| **S-RFC28** | [RFC 0028: Change Since Relative Timestamp](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0028-change-since-relative-timestamp/0028-change-since-relative-timestamp.md) | Mốc timestamp relative là header block commit |
| **S-RFC42** | [RFC 0042: Omnilock](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0042-omnilock/0042-omnilock.md) | Cấu trúc `<21B auth> <omnilock_args>`, auth flags `0x00`/`0x01`/`0x12`/`0xFC`, mode flags Admin `0x01`/ACP `0x02`/TimeLock `0x04`/Supply `0x08` |
| **S-RFC51** | [RFC 0051: CKB Edition Meepo (2024)](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0051-ckb-meepo-2024/0051-ckb-meepo-2024.md) | Ánh xạ `data`→VM0, `data1`→VM1, `data2`/`type`→VM2; lịch kích hoạt testnet/mainnet |
| **S-RFC52** | [RFC 0052: Extensible UDT (xUDT)](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0052-extensible-udt/0052-extensible-udt.md) | 16B đầu `u128` LE + `XudtData` tuỳ chọn, extension scripts, owner mode, triển khai zero-lock bất biến |
| **S-CKB** | `ckb-verification` 1.2.1 (`SinceVerifier::verify`), `ckb-script` 1.2.1 (`verify_env.rs`), `ckb/util/indexer/src/service.rs:473-545`, `ckb-jsonrpc-types` 1.2.1 (`indexer.rs:17-28,93-128,183,244-249`), `ckb-types` 1.1.4 (`core/cell.rs:158-160`), `ckb-gen-types` 1.1.2 (`blockchain.rs:6643-6648`) | `InvalidSince`/`Immature`, `ProposalWindow(2, 10)`, `IndexerCell.block_number`, RocksDB `block_range` duyệt `continue`, `IndexerRange` nửa mở `[start, end)`, `filter.script` prefix match, offset bảng Molecule `Script` |
| **S-STD** | `/opt/cargo/registry/.../ckb-std-1.1.0/src/since.rs:8-137`, `high_level.rs:242-312,443-489` | `flags_is_valid`, `is_relative`, `extract_lock_value` (`value * 1000`), `partial_cmp` bỏ qua bit dự trữ, `load_cell_type_hash` 32B stack, cảnh báo OOM của `load_cell_data` |
| **S-TEST** | `ckb-testtool` 1.1.1 (`context.rs:433-455`) | `verify_tx` chỉ chạy `OutputsDataVerifier` + scripts ở tip `number(0)`, bỏ qua `SinceVerifier` & `CapacityVerifier` |
| **S-CCC** | `week-4/src/ccc-next-app/node_modules/@ckb-ccc/core/src/`: `client/client.ts:175,498-628,758-879,947-957,1060-1181`, `client/jsonRpc/transformers.ts:285-306`, `ckb/transaction.ts:2250-2364,2509-2677`, `signer/signer/index.ts:106-150`, `signer/evm/signerEvm.ts:51-147`, `signer/evm/verify.ts:7-19`, `signer/ckb/signerCkbPublicKey.ts:47-92`, `signer/ckb/secp256k1Signing.ts:36-94`, `client/clientPublicTestnet.advanced.ts:32-330`, `client/clientPublicMainnet.advanced.ts:32-330` | `getTip`, `ClientCacheMemory`, `findCells`/`findCellsOnChain` (bỏ `block_number`), `findTransactions`, `getTransaction` fallback cache vs `getTransactionNoCache`, `waitTransaction`, `completeInputsByUdt` (không tạo UDT change), `completeFeeChangeToLock`, `SignerEvm` (`0x12`, `0x01`, `PWLock`), `SignerCkbPublicKey`, `verifyMessage`, và `KnownScript` hashes testnet/mainnet |
| **S-DOCS** | [docs.nervos.org Capacity](https://docs.nervos.org/docs/tech-explanation/capacity), [Type ID](https://docs.nervos.org/docs/script/type-id), [Upgrade Scripts](https://docs.nervos.org/docs/script/script-upgrade-workflow), [ckb-script-templates rust.yml](https://github.com/nervosnetwork/ckb-script-templates/blob/main/.github/workflows/rust.yml) | Công thức capacity, chính sách đóng băng Type ID, cấu hình CI Rust 1.95.0 + clang 18+ |
| **S-REPO** | `docs/Capstone Roadmap.vi.md`, `docs/CKBuilder Syllabus.md`, `docs/CKB Builder Handbook.md`, `week-4/src/xudt/lib.ts`, `week-4/report.md`, `week-5/src/simple-lock/deployment/system-scripts.json`, `week-6/src/ckb-udt/contracts/simple-udt/src/main.rs` | Yêu cầu Capstone, devnet system scripts, `issueToken` 36B xUDT args & mẫu UDT change (`lib.ts:97-111`), mẫu `checked_add`, thực nghiệm MetaMask OmniLock `0x12` |
| **S-PRIOR** | CadencePay (`Linnnetteseven/ckbuilders` `8cd6705`), CapKey (`TeeYml/capkey`), FiberPass (`buidlLabs3/fiberpassbackend`), ServiceSeal (`DegenerateAlchemist/service-seal`), Clasp (`Enoch208/Clasp`), Trickle (`LusoCryptoLabs/trickle`), CKAutomata (`Hallab7/ckb-automata`), Owl Pilot (`Birdmannn/owl`), iCKB Audit (`Talk #10225`) | Đối chiếu tính năng, bài học bảo mật & phản hồi cộng đồng/Spark |

### 8.2 Danh mục Bằng chứng Thực thi (`[đã chạy]`)

| Mã | Lệnh / Script thực thi | Kết quả quan sát đã xác minh |
|---|---|---|
| **E-S1** | `node docs/capstone-spikes/s1.cjs` & `s1c.cjs` (chain cô lập `ckb 0.208.0`) | `Immature(Inputs[0])` cho `tip - base = 0..6`, ACCEPTED tại `tip - base = 7`, commit tại `base + 10`; bit 56 và metric `0b11` trả `InvalidSince(Inputs[0])` |
| **E-S23** | `node docs/capstone-spikes/s23.cjs` | Prefix search theo `provider` (limit=2 paging) trả đúng 2/3 vault; `findCellsByLock` (exact) trả 0; Keeper trả phí thu thành công (`depType: "code"`) |
| **E-RACE** | `node docs/capstone-spikes/race.cjs` | Outpoint đã tiêu trả `Unknown(OutPoint(...))`; tx xung đột cùng phí trả `PoolRejectedRBF ... expect it to >= 1000364`; phí cao hơn thay thế thành công |
| **E-S6** | `moleculec --language rust --schema-file vault.mol > src/generated.rs && cargo test && cargo build --release --target riscv64imac-unknown-none-elf` (tái hiện 2026-12-08 trong scratch) | `VaultConfigReader::TOTAL_SIZE = 88`, `test t::layout ... ok`, biên dịch RISC-V release thành công với `20 × 10^18` |
| **E-MUT** | `cargo test && cargo mutants` trên `vault-core-mutants/` 39 test (tái hiện 2026-12-08 trong scratch) | **`39 passed; 0 failed`**; **`30 mutants tested in 17s: 30 caught (0 missed)`** |
| **E-CAD** | `docs/capstone-spikes/cadencepay-probe/` trên CadencePay v3 (`8cd6705`) | 46 test upstream xanh + probe xác nhận payout mang `output-only` được chấp nhận (`ACCEPTED`) và không tiêu được (`error code 66`) |
| **E-XUDT** | `xudt-vault/` + `xudt-vault/lock/` cùng binary xUDT devnet (`sha256 e9b92e57…8239349`, 33,696B; tái hiện 2026-12-08 trong scratch với Rust 1.100.0 + Clang 18.1.3) | `6 passed; 0 failed`: xUDT thật chấp nhận burn (1000→900+50, 21,752 cycles) & 0-token close về CKB thuần (20,648 cycles), từ chối mint (`-52`); `vault-udt-proto` chặn đủ 8 tấn công, đạt **58,372 cycles** (chia chuẩn & `Inputs[1]`, 58,636 trên Rust 1.98.1) và **66,059 cycles** (gộp vào cell `T` của Provider, 66,345 trên Rust 1.98.1) |
| **E-R1** | `node docs/capstone-spikes/r1-token-filter.cjs` | `filter.script = T` khớp cả `T` (32B) và `T36` (36B); thêm `type.eq(T)` phía client chỉ giữ `T` |
| **E-R5** | `node docs/capstone-spikes/r5-offchain-checks.cjs` (tái hiện 2026-12-08 với `@ckb-ccc/core` 1.24.0) | 6/6 PASS: `ClientCacheMemory` poisoning + `clear()`, `numToHex(-1n)` throw + half-open `[start, tip+1)`, Sybil cancel+create rejected + junk-data payout rejected, `getIndexerTip === undefined` + `timingSafeEqual` throw sai độ dài, 2-signer witness nâng min fee `531 → 616` shannons & `addCellDeps` đổi `tx.hash()`, khôi phục preimage `owner_lock` từ `createVault` |
| **E-CAP** | Script Node với `@ckb-ccc/core` 1.24.0 `CellOutput.occupiedSize` & `Script.toBytes()` (chạy 2026-12-08) | Occupied: Vault CKB `129`, Vault xUDT 32B/36B `210`/`214`, Secp256k1 `61`/`142`/`146`, OmniLock `0x12` `63`/`144`/`148`; `Script` Molecule offsets `off0=16, off1=48, off2=49`, `hashType`: `data=0, type=1, data1=2, data2=4` |
| **E-ENV** | Kiểm tra toolchain máy ảo (chạy 2026-12-08) | `node v22.23.5`, `rustc 1.100.0`, `offckb 0.5.0`, `Moleculec 0.9.2`, `ckb-debugger 1.1.2`, `Ubuntu clang 18.1.3`, `@ckb-ccc/core 1.24.0` |
