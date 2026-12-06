# Lộ trình Capstone — CKB Autopay Vault (Tuần 9–12)

> Bản tiếng Anh: [Capstone Roadmap.en.md](Capstone%20Roadmap.en.md) (cùng nội dung, khớp từng mục).
> Soạn ngày 2026-12-06, review lại cùng ngày. Độc lập với [CKBuilder Syllabus](CKBuilder%20Syllabus.md): dựa trên nguồn gốc (RFC, mã nguồn node và thư viện, code của các dự án liên quan) và các spike chạy trên máy này, không lặp lại tuần-theo-tuần của Syllabus.
> Giả định: **10h+/tuần**, stretch ưu tiên là **vault giữ xUDT**.

**Quy tắc của tài liệu: không có mục nào chưa kiểm chứng.** Mỗi dữ kiện mang một trong hai nhãn:
- **[nguồn]** = đã đọc tại nguồn gốc (có link hoặc đường dẫn file);
- **[đã chạy]** = đã tái hiện trên máy này ngày 2026-12-06; lệnh và output nằm trong [capstone-spikes/README.md](capstone-spikes/README.md), script để cạnh.

Lựa chọn thiết kế mang nhãn **Quyết định**. Quyết định là một lựa chọn, không phải một khẳng định; mỗi quyết định ghi rõ các dữ kiện đã kiểm chứng làm cơ sở và test sẽ buộc phần cài đặt tuân theo. Điều gì không kiểm chứng được thì đã bị xoá, không để lại kèm chú thích.

## 1. Capstone là gì

**CKB Autopay Vault**: một vault cell có Lock Script riêng. *Bất kỳ ai* (keeper) có thể thu tối đa `amount` mỗi `period` về ví **provider** cố định; **owner** (subscriber) huỷ và rút tiền bất cứ lúc nào mà không cần ai khác.

CKB không có `approve/allowance`, nên thu tiền định kỳ thường đòi ví ký lại mỗi lần, hoặc đưa khoá cho một dịch vụ. Vault cho phép nạp sẵn tiền và để luật (cap, chu kỳ, người nhận) nằm **trong script trên L1**, không nằm trong backend của ai.

Ngày nộp report (đều là Chủ nhật **[đã chạy]** `date -d`): W9 = 2026-12-27, W10 = 2027-01-03, W11 = 2027-01-10, W12 = 2027-01-17.

## 2. Kết quả research

### 2.1 Cơ chế nền tảng

- **Cấu trúc `since` [nguồn]** RFC 0017 (Status: Active): 8 bit cao là cờ, 56 bit thấp là value; bit 63 = relative; bit 62–61 = metric (`00` block, `01` epoch, `10` timestamp, `11` không hợp lệ); "5 bit kế tiếp dành riêng … phải bằng 0". Mốc của relative since là block commit của tx tạo ra input cell. RFC 0028 (Status: Active) đổi mốc timestamp thành timestamp trong header của block commit.
- **Hành vi node [nguồn + đã chạy]** `ckb-verification` 1.2.1 `SinceVerifier::verify`: since khác 0 mà sai cờ → `InvalidSince`; nếu không, since chưa đủ điều kiện → `Immature`. Thấy trên node thật (ckb 0.208.0): `Immature(Inputs[0]): the transaction is immature because of the since requirement` và `InvalidSince(Inputs[0]): the since field is invalid`.
- **Khi nào mempool nhận tx có khoá thời gian [nguồn + đã chạy]** Mempool kiểm tx theo block mà nó dự kiến được commit, `tip + 1 + proposal_window.closest()` (`ckb-script` 1.2.1 `verify_env.rs`; `TX_PROPOSAL_WINDOW = ProposalWindow(2, 10)`). Với relative block since = 10: bị từ chối khi tip − base = 0…6, được nhận khi tip − base = 7, commit ở block base + 10. Vậy **một lần thu commit sớm nhất ở `base + N`**, và keeper có thể gửi trước 3 block.
- **Đơn vị timestamp [nguồn]** Node nhân giá trị timestamp của since với 1000 (`value.checked_mul(1000)`) rồi mới so với thời gian header tính bằng ms, nên **giá trị tính bằng giây**. `extract_lock_value` của `ckb-std` 1.1 làm y hệt. Test vector của RFC 0028 ("600,000 (10 minutes)") đọc như ms, dễ gây hiểu nhầm.
- **ckb-std 1.1 [nguồn + đã chạy]** `Since` có `is_relative`, `flags_is_valid`, và `PartialOrd`. `partial_cmp` trả `None` khi so absolute với relative hoặc khác metric, nhưng **không kiểm bit dự trữ**: nó trả `Some(Equal)` cho since có bit 56 bật. `high_level::load_input_since` đọc since của một input. Crate build và test được trên host với `default-features = false`.
- **ckb-testtool 1.1.1 [nguồn]** `verify_tx` chỉ chạy `OutputsDataVerifier` và các script, với tip cố định `HeaderBuilder::default().number(0)`; nó không bao giờ chạy `SinceVerifier`. Set since bằng `CellInput::new_builder().since(..)` (ckb-gen-types 1.1.2). `dump_tx` ghi tx giả lập cho `ckb-debugger -f` (đã dùng ở Tuần 6, `week-6/report.md` dòng 6).
- **Script nào chạy [nguồn]** RFC 0022: lock script chỉ chạy cho input ("A lock script is only executed for inputs"); type script chạy cho cả input và output; input được gom theo script và mỗi nhóm chạy một lần. Vậy lock của output không bao giờ chạy, còn type script của một cell sẽ chạy khi cell đó bị tiêu.
- **Dung lượng chiếm dụng [nguồn + đã chạy]** Capacity của cell phải phủ 8 + lock (32 + 1 + args) + type + data byte, 1 CKB mỗi byte (RFC 0022; docs.nervos.org `capacity.md`). Tính bằng CCC `occupiedSize`: vault với args 80 byte = **121 CKB**, payout secp256k1 = **61 CKB**, vault xUDT = **202 CKB**, payout xUDT về secp256k1 = **142 CKB**.
- **`hash_type` [nguồn]** RFC 0051: `data` → VM 0, `data1` → VM 1, `data2` → VM 2, `type` → VM 2.
- **OffCKB [đã chạy]** 0.4.13 (và 0.5.0, bản mới nhất trên npm): `offckb deploy --network devnet|testnet --target <bin> -o ./deployment [--type-id] [--privkey <k> | --privkey-file <path>] [-y]`. Không có `--type-id` thì ghi `hashType: 'data2'` và `depType: 'code'` vào `scripts.json` (mã nguồn cả hai bản); còn ghi `<network>/<name>/deployment.toml` và `migrations/*.json`. `offckb debug --tx-hash` chỉ chạy với tx đã lên chain.
- **Template CI [nguồn]** `rust.yml` của ckb-script-templates ghim Rust 1.95.0 trên Ubuntu và chạy `make build test check clippy`; README yêu cầu "clang 18+".
- **Audit iCKB [nguồn]** "CKB doesn't run output locks"; "of the 231 planted bugs that still compiled, the tests catch 229"; "every reachable corner tested"; "The deployed code is immutable."
- **Type ID [nguồn]** docs.nervos.org "Type ID for Upgradable Scripts": Type ID làm type script là duy nhất; ai mở khoá được code cell thì thay được code ("Type ID alone does not imply that the stored code is mutable — the Lock Script also plays a critical role").
- **xUDT [nguồn]** RFC 0052 (Status: Proposal): data bắt đầu bằng amount, u128 little-endian; mọi luật sUDT vẫn áp dụng. Luật 4 của RFC 0025: tổng input **≥** tổng output (cho phép đốt token).

### 2.2 Kết quả spike (cả sáu đã có câu trả lời ngày 2026-12-06)

| # | Câu hỏi | Trả lời | Nhãn |
|---|---|---|---|
| S1 | Node trả lời gì khi collect sớm, và khi nào thì qua? | `Immature(Inputs[0])` cho tới khi tip = base + N − 3; commit ở block base + N. Sai cờ thì `InvalidSince(Inputs[0])`. | [đã chạy] `s1.cjs`, `s1c.cjs` |
| S2 | Keeper có tìm được "mọi vault trả cho provider P"? | Được: `client.findCells({script: {codeHash, hashType, args: P}, scriptType: "lock", scriptSearchMode: "prefix"})` trả đúng hai vault trả cho P và bỏ vault thứ ba; phân trang `limit = 2` chạy. `findCellsByLock` dùng `"exact"` (0 kết quả với prefix). `args: "0x"` + prefix trả mọi vault của code hash. | [đã chạy] `s23.cjs`, [nguồn] CCC `client/client.ts` |
| S3 | Keeper có thêm tay input vault rồi tự trả phí được không? | Được: `inputs: [{previousOutput, since}]`, rồi `completeInputsByCapacity(keeper)` (tính cả input đã có) và `completeFeeBy(keeper, rate)` thêm một input của keeper và một output thối; được nhận và commit. Một binary đơn dùng `depType: "code"`. | [đã chạy] `s23.cjs`, [nguồn] CCC `ckb/transaction.ts` |
| S4 | Client devnet? `Script.hash()`? since trong ckb-testtool? | `new ccc.ClientPublicTestnet({url, scripts})` chạy (tuỳ chọn `url` bị đánh dấu deprecated ở 1.24.0 nhưng vẫn chạy; signer cần cả mục AnyoneCanPay). `Script.hash()` có (`Entity.Base`). testtool: `CellInput::new_builder().since(..)`. | [đã chạy] mọi spike, [nguồn] |
| S5 | `offckb deploy` trên testnet, data1 hay data2? | Cờ như trên; key qua `--privkey-file`; bản ghi là `data2` + `depType: code`. Tiền lấy từ cell của chính key đó (faucet testnet: faucet.nervos.org, "Nervos Pudge Faucet", HTTP 200). | [đã chạy] `offckb deploy --help`, mã nguồn offckb |
| S6 | Code Molecule sinh ra có build được trong contract `no_std`? | Được: `VaultConfig` sinh bởi moleculec 0.9.2 build cho `riscv64imac-unknown-none-elf` (edition 2024, `molecule` với `default-features = false`); `TOTAL_SIZE = 80`, các trường ở 0/32/64/72, `from_slice` từ chối mọi độ dài khác. | [đã chạy] `s6-molecule-nostd/` |

### 2.3 Những điều bản nháp đầu bỏ sót (phát hiện khi review)

1. **CCC viết lại `since` [đã chạy]** `Since.from(x).toNum()` bỏ bit dự trữ và ném lỗi với metric `11`, nên since sai cờ **không gửi được qua CCC**. Test tấn công sai cờ phải làm trong ckb-testtool (`u64` thô), hoặc qua RPC thô như `s1c.cjs`.
2. **Lock phải tự gọi `flags_is_valid()` [đã chạy]** (xem 2.1). Node đã từ chối sai cờ, nên đây là lớp thứ hai, và giữ cho test ckb-testtool trung thực vì testtool không chạy kiểm tra của node.
3. **Mỗi lần thu khởi động lại đồng hồ [nguồn + đã chạy]** Relative since đếm từ block commit của cell bị tiêu, mà successor là cell mới. Vậy một lần thu muộn đẩy lùi mọi lần sau, và **owner nạp thêm cũng khởi động lại đồng hồ**. Owner nạp thêm mỗi `period − 1` block sẽ giữ được vault sống mà không bao giờ bị thu. Nếu provider cấp quyền chỉ vì vault tồn tại, owner đó dùng dịch vụ miễn phí. → Quyết định 9.
4. **Phá hoại bằng type script trên payout [nguồn]** Type script chạy khi cell bị tiêu (RFC 0022). Nếu Lock tính mọi output mang lock của provider là tiền trả, keeper xấu có thể gắn type script luôn fail vào payout. Owner mất tiền, còn provider không bao giờ tiêu được cell. → Quyết định 4.
5. **RBF đang bật [đã chạy]** Một tx xung đột phí cao hơn đã thay tx đang chờ (`PoolRejectedRBF … expect it to >= 1000364` khi cùng phí, được nhận khi phí cao hơn). Lệnh huỷ của owner có thể thay một lần thu đang chờ của keeper; chiều ngược lại chỉ xảy ra khi lần thu đã đến hạn. → Threat model và cách keeper xử lý lỗi.
6. **Chuỗi lỗi chính xác cho keeper [đã chạy]** chưa đến hạn: `Immature`; vault đã bị tiêu: `TransactionFailedToResolve … Unknown(OutPoint(..))`; xung đột đang chờ: `PoolRejectedRBF`; chặn phía client: `Max fee rate exceeded limit 10000000` (mặc định CCC từ chối fee rate trên 10,000,000 shannon/KB).
7. **121 CKB cuối nằm lại trong vault [nguồn]** Successor phải giữ ít nhất 121 CKB, nên vault nạp `C` thu được `floor((C − 121 CKB) / amount)` lần, và 121 CKB trả lại khi huỷ. Nếu `amount` < 61 CKB, payout cell cần keeper bù thêm capacity.
8. **Replay tx bị từ chối [đã chạy]** `offckb debug` cần tx hash có trên chain. Tx bị từ chối được replay từ file `dump_tx` của ckb-testtool bằng `ckb-debugger -f <file>`, như Tuần 6.
9. **Kế hoạch `validate()` thuần + `cargo-mutants` chạy được [đã chạy]** cargo-mutants 27.1.0 trên nguyên mẫu `no_std` có 10 test: 12 mutant, bắt 10, **sót 2**, vì mỗi test since-sai vi phạm hai điều kiện cùng lúc. Bài học cho W10: mỗi điều kiện một test.
10. **Phiên bản [đã chạy + nguồn]** máy: ckb 0.208.0 (đi kèm offckb 0.4.13), CCC 1.24.0 (mới nhất), ckb-std 1.1.0 và ckb-testtool 1.1.1 (mới nhất), Rust 1.98.1, Node 26.13.0. Upstream mới nhất: ckb v0.210.0 (2026-09-17), offckb 0.5.0 (2026-11-30), `@ckb-ccc/connector-react` 2.3.1, `@ckb-ccc/shell` 1.4.0.

### 2.4 Prior art (đã đọc code hoặc bài gốc, 2026-12-06)

| Dự án | Giới hạn thực thi ở đâu | Period | Người nhận cố định trên chain | Keeper bên thứ ba | Đã đọc gì và trạng thái |
|---|---|---|---|---|---|
| [CapKey](https://github.com/TeeYml/capkey) | Lock L1: cap mỗi tx + ngân sách trọn đời; `spent = input − output[0]` gồm cả fee | Không (không dùng `since`; "CapKey does not claim expiry") | Không ("The recipient is not restricted") | Không (cần input mang `delegate_lock_hash`) | **[nguồn]** `contracts/capkey-lock/src/main.rs`, README, 12 `#[test]`; successor ở output 0, không có type. Tạo 2026-11-17, 5 commit. Spark 2026-11-28: "does not fall within the scope" |
| [FiberPass](https://github.com/buidlLabs3/fiberpassbackend) | Sổ cái backend. Lock chỉ kiểm auth input (owner refund / operator payout / operator rebalance), vault id và nonce tăng dần; **không bao giờ đọc capacity hay lock của output** | Off-chain | Off-chain | Operator | **[nguồn]** `lockscripts/fiberpass-vault-lock/src/main.rs`; lock không có test ("draft script"). Spark 2026-09-10: trùng Clasp, dựng trên Lumos đã deprecated |
| [ServiceSeal](https://github.com/DegenerateAlchemist/service-seal) | **Repo không có contract** (chỉ TypeScript); code kiểm một chữ ký terminal mỗi lần trừ. Type script hai chữ ký mới chỉ là kế hoạch | Không | Không (trừ credit unit, không chuyển CKB) | Không | **[nguồn]** cây repo, `src/session.ts`, bài đăng. Spark 2026-11-28: "lacks general reference value", "less practical than simply using CKB directly" |
| [Clasp](https://github.com/Enoch208/Clasp) | Policy engine off-chain trong server SQLite (`packages/wallet-core/src/engine.ts`, 10 bước); thanh toán qua Fiber; **không có script on-chain** | Rate limit off-chain | Danh sách người nhận off-chain | n/a | **[nguồn]** toàn bộ cây, README, `REAL_VS_MOCKED.md`; đếm được 179 lời gọi `it(` (README ghi 178; chưa chạy). Giải overall + hạng 1 Wallet & Payment UX, "Gone in 60ms" (2026-08-30) |
| [Trickle](https://github.com/LusoCryptoLabs/trickle) | Session phía payer: `AllowanceSession.tick()` từ chối tick vượt `maxRate`/`maxTotal`, ngay tại máy; grant là object ký off-chain | `maxRate` theo cửa sổ 1 giây, phía client | Payee trong grant | Không | **[nguồn]** `packages/stream/src/session.ts`, README; phần on-chain duy nhất là một lock custody M-of-N. 5 commit, MIT |
| [Fiber Offers](https://github.com/nervosnetwork/fiber/discussions/1833) | Offer ký bởi merchant + resolver off-chain; "nothing in this format lets a merchant or resolver take a payment"; "A resolver does not enforce the interval" | `recurrence.interval`, off-chain | Merchant | Không (payer tự khởi tạo mọi lần trả) | **[nguồn]** thảo luận (2026-12-04, 0 phản hồi) + `docs/spec-v1.md` §11, §15 |
| [CadencePay](https://talk.nervos.org/t/11137) (capstone CKBuilders) | **Type script L1** sau Input Type Proxy Lock: "claim — anyone; header ≥ next_claim, pays exactly `amount` to the recipient, next_claim += interval"; người nhận, amount, interval cố định trong cell data; subscriber nạp thêm / huỷ được; "close — anyone, only when balance < amount" | Có: `load_header(0, HeaderDep)` so với `next_claim_block` (lịch tuyệt đối, tối thiểu 100 block) | **Có** (`recipient_lock_hash`, số nhận được trừ đi input của chính người nhận) | **Có** | **[nguồn]** `experiments/time-lock-script/contracts/cadencepay/src/main.rs` (v3, 296 dòng), 46 `#[test]` trong `tests/src/cadencepay_v3.rs`; không hỗ trợ UDT. Bài đăng 2026-11-06; xin review tại [CKBuilder-projects #52](https://github.com/Nervos-Community-Catalyst/CKBuilder-projects/issues/52), đang mở |
| [CKAutomata](https://talk.nervos.org/t/11255) | `job-lock-v3` + `recurring-policy-v2` trên L1: trả `amount` cố định cho `recipient_lock_hash` mỗi `interval_blocks`; `load_input_since(0, GroupInput)` phải bằng `not_before` hoặc `not_after` | Có (`since`) | Có | Sau một khoảng chờ takeover; executor lấy phần thưởng cố định từ job cell | **[nguồn]** `contracts/recurring-policy-v2/src/main.rs` (Hallab7/ckb-automata). Spark 2026-11-28: "does not fall within the scope" |
| [QuotaCell](https://talk.nervos.org/t/11002) | Cap on-chain + người nhận được duyệt cho từng delegate; owner thu hồi | Không | Theo delegate | Không (delegate ký) | **[nguồn]** topic Talk (hoạt động tới 2026-11-20) |
| FiberStream Pay ([11430](https://talk.nervos.org/t/11430)), Fiber Weir ([10723](https://talk.nervos.org/t/10723)), validating-fiber-signer ([11426](https://talk.nervos.org/t/11426)), FiberVPN ([11300](https://talk.nervos.org/t/11300)) | Đều off-chain (middleware 402, state machine off-chain — "On-chain Lock Script — NOT BUILT", signer kênh, daemon quota VPN) | Không | Không | Không | **[nguồn]** bốn topic và repo của chúng; không có script on-chain riêng. Spark từ chối Fiber Weir (2026-09-30) và FiberVPN (2026-12-04) vì trùng lặp |
| **Autopay Vault** | **Lock script L1** | `since` mỗi period | `provider_lock_hash` trong args | **Có, permissionless** | — |

**Định vị (thay đổi sau khi quét lại).**
- **Autopay không phải đầu tiên.** CadencePay, một capstone khác của chính khoá CKBuilders này, đã thực thi period + người nhận cố định + keeper không cần quyền trên L1, có 46 test, và đang xin review ở CKBuilder-projects #52. CKAutomata làm thanh toán định kỳ dựa trên since tới người nhận cố định, với executor mở sau một khoảng chờ.
- **Khác biệt đã kiểm chứng so với CadencePay:** (1) **lock** riêng dùng trường `since` của input, nên không cần proxy lock hay header dep; (2) thu **tối đa** `amount`, không phải đúng `amount`; (3) period **tương đối**, nên keeper đến muộn không thu liền nhiều chu kỳ quá hạn được (`next_claim += interval` của CadencePay cho phép thu bù); (4) **xUDT** (CadencePay không có code UDT); (5) cấp quyền theo chu kỳ đã trả trong demo 402 (Quyết định 9).
- **Quyết định 0 (ngày đầu W9, do bạn cùng Neon): tiếp tục với các khác biệt này, hay đổi hướng.** Dù chọn gì, README phải trích dẫn CadencePay và CKAutomata và ghi công các ý tưởng lấy từ họ.
- **README phải trả lời** các lần Spark từ chối ý tưởng chi tiêu on-chain (FiberPass, CapKey, ServiceSeal, CKAutomata, 09–11/2026), nhất là câu "less practical than simply using CKB directly" dành cho ServiceSeal. Chuyển CKB thường không làm được: **thu định kỳ không cần ký lại, cap và người nhận cứng trên chain, huỷ bất cứ lúc nào mà không cần ai khác**, cho một người dùng cụ thể (provider API/SaaS, minh hoạ bằng demo 402).

**Học được gì.**
- **CadencePay:** tính tiền provider nhận theo kiểu netting, trừ đi input của chính provider ("Netting stops someone counting the receiver's own recycled cell as a payment") → Quyết định 4; interval tối thiểu (100 block); "close" mà ai cũng chạy được khi số dư không còn đủ một chu kỳ, hoàn toàn bộ cho subscriber (cách xử lý 121 CKB dự trữ, 2.3 mục 7).
- **CapKey:** successor ở output 0, không có type script; guard `spent > 0`; mỗi test từ chối một error code chính xác; mục Limits. *Tránh:* ngân sách trọn đời thay cho period; tính fee là chi tiêu.
- **FiberPass:** câu hỏi của người review "người dùng rút tiền thế nào nếu dịch vụ chết" → đường **rescue** không cần keeper. *Tránh:* lock không giới hạn gì trong khi backend giữ luật; Lumos (deprecated, theo phản hồi Spark).
- **Clasp:** các mục README "Verify it yourself", "Real testnet proof", "What's real vs mocked" (`docs/REAL_VS_MOCKED.md`).
- **Trickle:** code on-chain và off-chain ở package riêng; có Dependabot và CI (4 commit cuối, 2026-11-02).
- **ServiceSeal:** hội đồng so nó với "simply using CKB directly". Câu trả lời của Autopay phải cụ thể và thể hiện trong demo, không chỉ lập luận.

**Ngoài lộ trình.** Hackathon Fiber "Show me the use case" ([Talk 11371](https://talk.nervos.org/t/show-me-the-use-case-fiber-network-product-hackathon-announcement/11371)) đóng "Friday 18 December 23:59 UTC", trước khi Capstone bắt đầu; "Only new projects are eligible"; "Infrastructure-focused projects are not eligible"; yêu cầu "a user-facing product on Fiber Network" → không phù hợp, bỏ qua. Opportunity map ([Talk 10665](https://talk.nervos.org/t/ai-machine-payments-and-fiber-in-2026-an-opportunity-map-for-ckb-and-fiber-developers/10665)): 3 phản hồi, đều ngày 2026-08-26, không nêu dự án thanh toán định kỳ nào. [PR #1301](https://github.com/nervosnetwork/fiber/pull/1301) Fiber x402 vẫn là draft đang mở (cập nhật cuối 2026-06-04). **[nguồn]**

## 3. Thiết kế chốt

1. **Quyết định: args = `VaultConfig { provider_lock_hash: Byte32, owner_lock_hash: Byte32, amount: Uint64, period_since: Uint64 }`, struct Molecule 80 byte, provider đứng đầu.** Cơ sở: indexer tìm vault theo prefix args (S2), layout struct cố định (S6). View subscriber dùng prefix code hash rồi lọc phía client (S2); ghi giới hạn này trong README.
2. **Quyết định: `period_since` giữ nguyên encoding since (relative, block metric).** Lock chỉ nhận collect nếu since của input vault: (a) `flags_is_valid()`, (b) là relative, (c) cùng metric với `period_since`, (d) `partial_cmp(period) ∈ {Equal, Greater}`; mọi trường hợp khác bị từ chối với error code riêng. Cơ sở: ckb-std ở 2.1, nguyên mẫu trong `vault-core-mutants`. Dùng block, không dùng timestamp: đơn vị nay đã rõ (giây), nhưng block cho test chính xác và tất định trên devnet (biên S1 ở base + N).
3. **Quyết định: trong cả transaction chỉ đúng một input mang code vault (cùng `code_hash` + `hash_type`), không chỉ một trong group.** Cơ sở: mỗi script group chạy một lần và thấy toàn bộ tx (RFC 0022), nên hai vault khác args tạo thành hai group. Thiếu luật này, cả hai group có thể cùng tính một output payout, và keeper giữ phần chênh. Test: "hai vault, khác group, chung một payout" phải fail với đúng mã lỗi.
4. **Quyết định: output ở chế độ collect.** Output 0 là successor: cùng lock (code + args), capacity `== input − amount` (fee không được lấy từ vault), **không type script, data rỗng**. Không output nào khác mang code vault. Số provider nhận **ròng** `≥ amount`: capacity các output có `lock_hash == provider_lock_hash` **và không có type script**, trừ capacity các input mang lock hash đó (netting lấy từ `net_received` của CadencePay). Cơ sở: lock của output không bao giờ chạy, nên chỉ các kiểm tra này bảo vệ owner (RFC 0022, iCKB); type script trên successor hoặc payout có thể làm cell không tiêu được (2.3 mục 4); successor ở output 0 theo code CapKey. Netting ngăn một cell của provider bị tiêu rồi tạo lại trong cùng tx được tính là tiền trả; Quyết định 3 ngăn hai vault dùng chung một payout.
5. **Quyết định: chế độ owner = có input với `lock_hash == owner_lock_hash`.** Lock của chính input đó kiểm chữ ký. Cơ sở: cùng mẫu trong CapKey (`input_with_lock_exists(&args.delegate_lock_hash)`) và FiberPass (`has_auth_input`) [nguồn].
6. **Quyết định: rescue.** `cancel` dựng được chỉ với RPC endpoint và khoá của owner: CLI `rescue` độc lập, có acceptance test chạy khi keeper đã tắt.
7. **Quyết định: giá trị tối thiểu.** SDK từ chối `amount < 61 CKB` (payout cell phải tự đứng được, 2.1) và cảnh báo 121 CKB nằm lại trong vault tới khi huỷ (2.3 mục 7).
8. **Quyết định: deploy testnet pin binary theo data hash, `data2` (VM 2), `depType: code`, không Type ID.** Cơ sở: đây là thứ `offckb deploy` không có `--type-id` ghi lại (S5); Type ID để lại đường thay code trong một lock giữ tiền (docs Type ID, iCKB "deployed code is immutable"). Type ID chỉ dùng để lặp nhanh trên devnet.
9. **Quyết định: provider cấp quyền theo chu kỳ đã trả, không phải vì vault tồn tại.** Tx tạo vault trả luôn chu kỳ đầu cho provider (một output bình thường, owner ký); mỗi lần keeper thu kéo dài quyền thêm một chu kỳ tính từ block commit của nó (đọc bằng `get_transaction`, đã dùng trong mọi spike). Nạp thêm khởi động lại đồng hồ vault (2.3 mục 3) nhưng không mua thêm quyền. Demo 402 thực thi luật này. *Phương án loại:* lịch tuyệt đối lưu trong cell data (không trôi, không reset). Nó cần kiểm data ở mọi chế độ và cho keeper đến muộn thu liền nhiều chu kỳ quá hạn; không đáng cho MVP.

## 4. Lộ trình

Mỗi tuần ~10h. Mỗi tuần có **exit criteria**; chưa đạt thì cắt phạm vi, không trượt sang tuần sau. Các spike dự kiến cho W9 đã xong (mục 2.2), 4h đó chuyển sang logic lõi.

### Tuần 9 (report 2026-12-27) — Design, skeleton, logic lõi
- (0.5h) **Quyết định 0** (mục 2.4): đọc contract và test của CadencePay, rồi chốt với Neon tiếp tục với các khác biệt đã nêu hay đổi hướng. Ghi câu trả lời vào `design.md`.
- (1.5h) `capstone/docs/design.md`: threat model (subscriber, provider, keeper, attacker; gồm RBF và việc nạp thêm reset đồng hồ), cell layout, 4 flow (create / collect / cancel / top-up) bằng mermaid, invariant I1–I9 = Quyết định 2–9, và đoạn trả lời "vì sao không chuyển CKB thường".
- (0.5h) Chép `docs/capstone-spikes/` vào `capstone/docs/spikes/`. Chạy lại `s1.cjs` một lần trên các version đã ghim để kiểm kết quả vẫn đúng.
- (3h) Skeleton: `capstone/{contracts,schema,packages/sdk,keeper,app,demo-api}`; cargo workspace từ ckb-script-templates; pnpm workspace; contract stub; CI chạy `make build test check clippy` trên Rust 1.95.0 (bản template ghim); Dependabot; ghim ckb 0.208.0 / offckb 0.4.13 / Node 26 / Rust trong `VERSIONS.md` (các version spike đã chạy; chỉ nâng sau khi chạy lại spike).
- (3.5h) Lib crate `vault-core` (`no_std`, test trên host): chuyển nguyên mẫu sang, thêm chế độ owner và các kiểm tra output của Quyết định 4 dưới dạng hàm thuần trên struct thường, **mỗi điều kiện một test**, `cargo mutants` không sót mutant nào.
- (1h) Kiểm build cục bộ với workaround clang 14 trong memory; ghi lại `make build` có qua không.
- **Exit:** design + diagram, CI xanh, `vault-core` xanh và 0 mutant sót.

### Tuần 10 (report 2027-01-03) — On-chain
- (3h) Binary Lock: lớp syscall mỏng (`load_script`, `load_input_since`, `QueryIter` trên input và output) điền struct rồi gọi `vault-core`.
- (4h) Test ckb-testtool, mỗi test assert đúng error code: happy (owner huỷ, rút một phần, collect đúng hạn, collect muộn) và **ít nhất 20 test tấn công**: since = 0 / absolute / metric epoch / metric timestamp / bit dự trữ / nhỏ hơn period (`u64` thô, vì CCC không dựng được); hai vault trong một group; hai vault khác group chung một payout; input của vault khác; provider sai lock; payout có type script; payout nhỏ hơn `amount`; cell của provider lấy lại từ input bị tính là tiền trả; successor khác lock/args, không ở output 0, có type script, có data, capacity ≠ input − amount (fee lấy từ vault); output vault thứ hai; thiếu output vault; owner lock chỉ ở output; tràn `u64` ở `input − amount`.
- Mutation test: `cargo mutants` trên `vault-core` (0 sót) + bảng M1–M6 làm tay cho lớp syscall (xoá từng check, test phải đỏ), như Tuần 6.
- (1h) Deploy: devnet với `--type-id` để lặp nhanh; testnet với `offckb deploy --network testnet --target <bin> -o ./deployment --privkey-file <file> -y` (không `--type-id`, ghi `data2`), sau khi nạp tiền cho deployer từ faucet.nervos.org. Ghi code_hash và tx hash.
- (1h) Replay một tx bị từ chối: `dump_tx` → `ckb-debugger -f <file>`; đo cycles của một collect đã commit bằng `offckb debug --tx-hash <hash> --network testnet`.
- **Exit:** test xanh, kết quả mutation, script trên testnet, tx hash.

### Tuần 11 (report 2027-01-10) — Off-chain và tích hợp (MVP chạy hết tuần này)
- (3h) `packages/sdk`: `createVault` (kèm khoản trả chu kỳ đầu, Quyết định 9), `topUp`, `cancel`, `collect`, `listVaults`; codec TypeScript cho `VaultConfig` từ cùng schema `.mol` với Rust.
- (1.5h) Integration test devnet bằng jest (mẫu: `week-5/src/simple-lock/jest.devnet.config.cjs`): create → collect khi tip < base + N − 3 bị từ chối với `Immature` → chờ → collect commit ở block ≥ base + N → cancel; test `rescue` khi keeper tắt; test nạp thêm cho thấy đồng hồ khởi động lại.
- (2.5h) Keeper: vòng lặp Node (`@ckb-ccc/shell`, `SignerCkbPrivateKey`), `findCells` theo prefix provider (S2), input vault + `completeFeeBy` (S3); idempotency key = outpoint + since; phân loại lỗi theo 2.3 mục 6; log có link explorer; key chỉ trong `.env`.
- (2h) Next.js (`@ckb-ccc/connector-react`): trang subscriber (tạo / nạp thêm / huỷ), trang provider (vault đến hạn, thu nhập).
- (1h) `demo-api`: `GET /premium` trả `402` + mô tả vault cần tạo, và `200` chỉ trong chu kỳ đã trả (Quyết định 9); `pnpm demo` chạy toàn bộ trên devnet.
- **Exit (scope freeze):** end-to-end trên testnet với tx hash cho create / collect / cancel. Từ đây không thêm tính năng MVP.

### Tuần 12 (report 2027-01-17) — Stretch có cổng, polish, showcase
- **Cổng go/no-go (đầu tuần):** MVP E2E ổn + test xanh + không còn lỗi P0. Quét lại prior art.
- **Stretch xUDT (T2–T4, tối đa ~5h, cắt cứng thứ Năm 2027-01-14):** vault giữ xUDT. Lock đọc amount u128 LE ở 16 byte đầu. Successor phải có **cùng type script** và amount `== input − amount`; xUDT cho phép đốt (input ≥ output), nên Lock tự kiểm amount chính xác. Payout phải cùng type và amount ≥ `amount`. Capacity CKB của successor giữ nguyên (≥ 202 CKB), keeper bỏ ra 142 CKB cho payout cell, khoản này thuộc về provider. Tái dùng helper `checked_add` Tuần 6 (`week-6/src/ckb-udt/contracts/simple-udt/src/main.rs:119`). Chưa xanh trước hạn thì bỏ, không merge.
- README: vấn đề, kiến trúc, **"Verify it yourself"**, **"What is real vs simplified"** (output ghi lại + link explorer), **"Known limits"** (subscriber quét theo code hash, 121 CKB dự trữ, đồng hồ reset khi thu muộn hoặc nạp thêm, chỉ block metric), threat model, địa chỉ script testnet, đúng version và cổng; `VERIFY.md` (lệnh + tx hash để người ngoài kiểm lại không cần đọc code); video 3–5 phút; report cuối + retrospective; bài giới thiệu cho Nervos Talk; gửi Neon.
- **Exit:** README + diagram + video + VERIFY.md; Capstone chạy trên testnet.

**Sau W12 (tuỳ chọn):** trước khi nộp Spark, trả lời ba lý do từ chối đã thấy: ngoài phạm vi (CapKey), trùng một dự án hoàn thiện hơn + stack đã deprecated (FiberPass), thiếu giá trị tham chiếu chung + "less practical than simply using CKB directly" (ServiceSeal).

## 5. Rủi ro chính

| Rủi ro | Giảm thiểu |
|---|---|
| ckb-testtool không kiểm since | Hành vi node đã được S1 xác định; integration test devnet ở W11 kiểm lại trên Lock thật |
| CCC không dựng được since sai cờ | Các test tấn công này dùng `u64` thô trong ckb-testtool |
| Owner giữ vault sống mà không bao giờ bị thu (nạp thêm reset đồng hồ) | Quyết định 9: cấp quyền theo chu kỳ đã trả |
| Keeper xấu gắn type script vào payout hoặc successor | Quyết định 4 + test tấn công |
| Keeper đua với owner; RBF | Keeper coi `Unknown(OutPoint)` là "vault đã mất" và `PoolRejectedRBF` là "đang chờ sẵn", rồi đi tiếp |
| Clang 14 cục bộ, template cần 18+ | Workaround trong memory (`CLANG=clang`, `PATH=/usr/lib/llvm-14/bin:$PATH`), kiểm ở W9; CI chạy trên runner GitHub |
| ckb cục bộ 0.208.0 so với upstream v0.210.0 | Ghim đúng bản spike đã chạy; chạy lại spike trước khi nâng |
| Bị coi là "kém thực tế hơn chuyển CKB" hoặc trùng dự án khác | Đoạn "vì sao on-chain" trong design + README; quét lại prior art đầu W12 |
| Trùng với CadencePay (cùng khoá) | Quyết định 0 ngày đầu W9; trích dẫn và ghi công trong README |
| Khối lượng ~40h | Cổng go/no-go + stretch cắt cứng |

## 6. Tái sử dụng từ repo này (đường dẫn đã kiểm)

- `docs/capstone-spikes/`: script spike, cấu hình chain cô lập, crate S6 và nguyên mẫu `vault-core`.
- `week-6/src/ckb-udt`: Makefile (`build test check clippy fmt`), cấu trúc test, replay `dump_tx`, `checked_add`.
- `week-6/src/ckb-molecule`: `make generate`, `schema/token.mol`.
- `week-5/src/simple-lock`: `jest.devnet.config.cjs`, `pnpm-workspace.yaml` (`allowBuilds`), `.env.example`, `tests/helper.ts` (client devnet), `deployment/system-scripts.json`.
- `week-4/src/xudt`, `week-4/src/ccc-next-app` (CCC 1.24.0).
- [Report Template](Report%20Template.md) cho report hằng tuần.

## 7. Nguồn

- since và verification: [RFC 0017](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0017-tx-valid-since/0017-tx-valid-since.md), [RFC 0028](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0028-change-since-relative-timestamp/0028-change-since-relative-timestamp.md), [ckb transaction_verifier.rs](https://github.com/nervosnetwork/ckb/blob/develop/verification/src/transaction_verifier.rs), crate cục bộ `ckb-verification-1.2.1`, `ckb-script-1.2.1/src/verify_env.rs`, `ckb-std-1.1.0/src/since.rs`, `ckb-testtool-1.1.1/src/context.rs`
- Mô hình transaction: [RFC 0022](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0022-transaction-structure/0022-transaction-structure.md), [capacity](https://docs.nervos.org/docs/tech-explanation/capacity), [RFC 0051](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0051-ckb2023/0051-ckb2023.md), [RFC 0025](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0025-simple-udt/0025-simple-udt.md), [RFC 0052](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0052-extensible-udt/0052-extensible-udt.md), [Type ID](https://docs.nervos.org/docs/script/type-id)
- Công cụ: [ckb-script-templates CI](https://github.com/nervosnetwork/ckb-script-templates/blob/main/.github/workflows/rust.yml), [OffCKB](https://docs.nervos.org/docs/sdk-and-devtool/offckb), mã nguồn CCC 1.24.0 trong `node_modules/@ckb-ccc/core/src`, [faucet testnet](https://faucet.nervos.org/)
- Hệ sinh thái: [Opportunity map 2026](https://talk.nervos.org/t/ai-machine-payments-and-fiber-in-2026-an-opportunity-map-for-ckb-and-fiber-developers/10665), [Fiber PR #1301](https://github.com/nervosnetwork/fiber/pull/1301), [Show me the use case](https://talk.nervos.org/t/show-me-the-use-case-fiber-network-product-hackathon-announcement/11371), [CadencePay (bài đăng)](https://talk.nervos.org/t/11137), [CadencePay (code)](https://github.com/Linnnetteseven/ckbuilders/tree/main/experiments/time-lock-script), [CKAutomata (Spark)](https://talk.nervos.org/t/11255), [CKAutomata (repo)](https://github.com/Hallab7/ckb-automata), [QuotaCell](https://talk.nervos.org/t/11002)
- Prior art: [CapKey (post)](https://talk.nervos.org/t/spark-program-capkey-spend-capped-sub-key-covenants-for-browser-dapps-and-ai-agents/11271), [CapKey (repo)](https://github.com/TeeYml/capkey), [FiberPass (post)](https://talk.nervos.org/t/spark-program-fiberpass-spending-permission-infrastructure-for-fiber-network/10679), [FiberPass vault lock](https://github.com/buidlLabs3/fiberpassbackend/tree/main/lockscripts/fiberpass-vault-lock), [ServiceSeal (post)](https://talk.nervos.org/t/spark-program-serviceseal-prepaid-utility-passes-on-ckb/11215), [ServiceSeal (repo)](https://github.com/DegenerateAlchemist/service-seal), [Clasp](https://github.com/Enoch208/Clasp), [Kết quả Gone in 60ms](https://talk.nervos.org/t/gone-in-60ms-fiber-network-infrastructure-hackathon-results/10671), [Trickle](https://github.com/LusoCryptoLabs/trickle), [Fiber Offers](https://github.com/nervosnetwork/fiber/discussions/1833)
- Bảo mật: [Audit contract iCKB](https://talk.nervos.org/t/ickb-contracts-revisited-old-code-new-audit/10225)
