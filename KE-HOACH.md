# GTO Trainer — kế hoạch phát triển các session tiếp theo

Lập ngày 28/11/2026, sau khi xong tournament (6 giai đoạn), cash C1–C5 và UI U1–U5. Trạng thái hiện tại xem `TRANG-THAI.md`.

Thứ tự sắp theo nguyên tắc: **việc nhỏ mà giúp luyện ngay thì làm trước, việc nặng về solver để sau**, và việc nào phụ thuộc việc khác thì xếp sau việc đó. Mỗi session là một khối công việc làm xong được trong một buổi, kết thúc bằng test pass và bản build mới.

## Cách bắt đầu mỗi session

Nguồn chính là repo GitHub công khai https://github.com/youngmsg5/pokertraining (không cần máy tính của user bật). Bố cục repo: `gto-trainer-source/` (mã nguồn), `gto-trainer-pwa/` (bản PWA đã build), `gto-trainer.html` (bản 1 file), `TRANG-THAI.md`, `KE-HOACH.md`.

1. Mở chat trong Project "Poker", nói số session muốn làm (ví dụ "làm S2").
2. Claude clone repo, vào `gto-trainer-source/`, chạy `npm install` và `npm test` để chắc đang có đúng 44 test pass (hoặc số test của lần gần nhất) trước khi sửa.
3. Cuối session: `npm test`, `npm run typecheck`, `npm run build`, `npm run build:pwa`. Cập nhật mã nguồn, chép `dist/index.html` thành `gto-trainer.html` và nội dung `dist-pwa/` vào `gto-trainer-pwa/`, cập nhật `TRANG-THAI.md` và tài liệu trạng thái trong Project, đánh dấu session đã xong ở file này.
4. Đưa thay đổi lên repo: nếu Claude đẩy được thì đẩy thẳng lên `main` (hoặc một nhánh nếu user muốn xem trước); nếu bị từ chối (403) thì gửi file cho user tải lên tay. Ở S3 (28/11/2026) việc đẩy bị từ chối vì repo chưa nằm trong quyền GitHub của session: muốn Claude tự đẩy thì cấp quyền ghi repo cho Claude (GitHub app / nguồn của session) trước khi bắt đầu.
5. Nếu game đã lên Netlify hoặc GitHub Pages: cập nhật bản PWA ở đó.

---

## S1 — Dữ liệu nhiều máy + sửa màn 360px (nhỏ)

**Mục tiêu:** chơi được trên nhiều máy mà không mất lịch sử luyện; dọn lỗi giao diện đã biết.

- Xuất / nhập dữ liệu trong ⚙ Cài đặt: một file JSON gồm lịch sử ván, thống kê theo loại tình huống, phiên cash, cấu hình cash, cấu hình Luyện, cài đặt (mọi key localStorage trong `src/trainer/records.ts`).
  - File có trường `version` để sau này đổi cấu trúc vẫn đọc được bản cũ.
  - Khi nhập: chọn **Gộp** (nối lịch sử, cộng thống kê, giữ tối đa 120 ván mới nhất) hoặc **Thay thế**.
  - Trên điện thoại dùng `navigator.share` nếu có (gửi file qua Zalo/Drive), không có thì tải file xuống.
- Sửa chip SB chạm chip của bạn ở màn 360px: chỉnh `CHIP_POS` theo bề rộng màn hoặc đẩy chip khi hai hộp chồng nhau.
- Đưa bản PWA lên Netlify (nếu chưa làm), thử cài trên điện thoại.

**Xong khi:** xuất ở máy A, nhập ở máy B ra đúng lịch sử và thống kê; có test cho gộp/thay thế và đọc file sai định dạng; ảnh chụp 360px không còn chồng chip.

---

## S2 — Tab Luyện có bài thật của bot + luyện lại lỗi (vừa)

**Mục tiêu:** sau mỗi câu trả lời thấy bot cầm gì; ưu tiên luyện những spot mình hay sai.

- Bot trong spot Luyện rút bài theo range của chính nó tại node đó (dùng `handModel` để lọc range theo các hành động trước), không ngẫu nhiên nữa. Sau khi trả lời thì lật bài, cho chạy hết ván (hoặc chạy nhanh board) để thấy kết quả.
- Màn kết quả spot: EV của từng hành động, không chỉ hành động tốt nhất.
- Chế độ **Luyện lại lỗi**: lấy các spot tốn EV nhiều nhất trong lịch sử, đưa lại theo kiểu ôn ngắt quãng (sai thì hỏi lại sớm, đúng nhiều lần thì giãn ra).
- Thống kê theo thời gian cho từng loại tình huống (EV mất trung bình theo tuần) để thấy mình có tiến bộ không.

**Xong khi:** bài bot lật ra luôn nằm trong range của nó; Luyện lại lỗi chạy được với dữ liệu đã nhập từ S1; có test cho phần rút bài theo range.

---

## S3 — Cây cược postflop đầy đủ hơn ở turn/river (vừa–nặng)

**Mục tiêu:** bot và trainer dùng nhiều size thật thay vì chỉ 66% / 60% / all-in.

- Turn và river: bet 33% / 75% / 125%, raise 2.5x hoặc all-in. Mỗi node giới hạn số size để cây không phình quá.
- Đo tốc độ solver trên điện thoại. Giữ giới hạn thời gian trong Web Worker; nếu chậm thì giảm số size theo độ sâu stack hoặc giảm số vòng lặp DCFR (vẫn báo độ hội tụ).
- Trainer chấm theo size gần nhất trong cây mới; bảng chọn size khi raise gợi ý các size có trong cây.

**Xong khi:** test hội tụ của `postflopSolver` vẫn pass với cây mới; một spot turn trung bình giải xong trong thời gian chấp nhận được trên điện thoại (đặt mục tiêu khoảng 2–3 giây, chốt sau khi đo); bot đấu bot 5.000 ván GTO vẫn thắng ba kiểu bot.

**Rủi ro:** điện thoại cũ chậm. Phương án dự phòng: mặc định cây nhỏ, thêm lựa chọn "cây đầy đủ" trong ⚙.

**Đã xong 28/11/2026.** Kết quả:
- Cây đầy đủ: turn OOP lead 33/75%, IP 33/75/125%; river 33/75/125% cho cả hai; raise 2.5x hoặc all-in. Bỏ size ≥ 70% stack còn lại.
- Cách giữ tốc độ: trong lời giải turn, river chỉ có 75% / all-in và mỗi vòng lặp lấy mẫu 4 lá river. Khi river ra thì giải lại river với cây đầy đủ, dùng range từ lời giải turn và pot/stack thật.
- ⚙ "Cây cược turn/river": Tự động (đo máy, ≤ 190 ms dùng cây đầy đủ) / Gọn / Đầy đủ. Trainer báo độ lệch Nash (% pot) của mỗi lời giải.
- Trainer chấm theo size gần nhất; bảng chọn size hiện size trong cây.
- Test: 44 pass (9 test mới trong `tests/betTree.test.ts`). Test hội tụ cũ vẫn pass với cây mới.
- Bot đấu bot có solver, 5.000 ván: GTO hơn Nit +22, Station +190, Maniac +354 bb/100 (all-in EV). Với Nit, khoảng cách nằm trong mức nhiễu.
- Còn mở: chưa đo trên điện thoại thật. Số đo của máy hiện trong ⚙. Nếu máy nhanh mà vẫn thấy chậm thì chỉnh `FULL_TREE_MAX_BENCH_MS` và `TURN_PARAMS` trong `src/bot/handModel.ts`.

---

## S4 — Solver flop (nặng, có thể cần 2 buổi)

**Mục tiêu:** bỏ policy theo equity ở flop, dùng chiến lược giải ra.

Cần chốt hướng ở đầu session:
- **A. Giải trước offline** các spot phổ biến (pot mở đơn và pot 3bet, các cặp vị trí chính, 100bb) trên tập flop rút gọn đại diện, lưu thành dữ liệu như `cashData.ts`. Chạy nhanh trong game nhưng tăng dung lượng file.
- **B. Giải lúc chơi**: DCFR flop với turn/river được lấy mẫu hoặc gom nhóm, chạy trong Worker có giới hạn thời gian. Không tốn dung lượng nhưng nặng máy.
- Có thể kết hợp: A cho spot phổ biến, B cho phần còn lại.

**Xong khi:** bot dùng chiến lược flop đã giải trong pot 2 người; trainer chấm được quyết định flop theo EV; dung lượng bản 1 file và thời gian chờ ở mức chấp nhận được (đặt ngưỡng ở đầu session).

**Phụ thuộc:** nên làm sau S3 để flop và turn dùng chung một bộ size.

---

## S5 — Preflop nhiều người (nặng)

**Mục tiêu:** preflop sát GTO hơn ở cả hai chế độ.

- Thêm overcall, squeeze, cold 4bet vào cây preflop cash và tournament.
- Nhiều size mở (ví dụ 2.2x / 2.5x / 3x tuỳ vị trí và độ sâu stack), 3bet IP/OOP khác size.
- Giải lại `cashData.ts` (50/100/200bb) và kiểm tra lại preflop solver ICM 15–50bb.
- Trainer: bảng range 13×13 có thêm các node mới (đối mặt squeeze, cold 4bet).

**Xong khi:** test preflop pass; range mở và 3bet không lệch bất thường so với bản cũ ở các node đơn giản; dung lượng dữ liệu tăng trong mức cho phép.

**Ghi chú:** pot nhiều người ở postflop vẫn dùng heuristic. Giải postflop nhiều người nằm ngoài phạm vi kế hoạch này.

---

## S6 — Khai thác postflop bằng node-lock (vừa)

**Mục tiêu:** luyện cách khai thác từng kiểu bot ở cash, có số liệu thay vì gợi ý theo quy tắc.

- Khoá chiến lược bot theo kiểu ở các node turn/river (Calling station gọi quá nhiều, Nit fold quá nhiều, Maniac bluff quá nhiều), rồi giải best response cho bạn.
- Trainer hiện hai cột: **GTO** và **Khai thác kiểu bot này**, kèm EV chênh lệch.
- Bot khai thác dùng chung cơ chế, nên bot GTO cũng có thể chỉnh lại để đánh Station/Maniac tốt hơn.

**Xong khi:** trong bot đấu bot, bot dùng best response thắng mỗi kiểu bot nhiều hơn bot GTO thuần; trainer hiện đúng hai cột ở cash.

**Phụ thuộc:** cần cây cược của S3.

---

## Việc để sau (chưa xếp lịch)

- Xuất hand history dạng văn bản (kiểu PokerStars) để mở bằng công cụ khác.
- Tab **Học range**: xem range của bất kỳ node nào mà không cần chơi.
- Thêm giai đoạn trước final table (bubble, ICM nhiều bàn) hoặc heads-up cuối giải.
- Âm thanh chia bài / cược (có nút tắt).

## Theo dõi

| Session | Nội dung | Mức | Trạng thái |
|---|---|---|---|
| S1 | Xuất/nhập dữ liệu, sửa 360px, lên Netlify | Nhỏ | Chưa làm |
| S2 | Bài thật trong tab Luyện, luyện lại lỗi | Vừa | Chưa làm |
| S3 | Nhiều size postflop turn/river | Vừa–nặng | Xong 28/11/2026 |
| S4 | Solver flop | Nặng | Chưa làm |
| S5 | Preflop nhiều người | Nặng | Chưa làm |
| S6 | Node-lock khai thác postflop | Vừa | Chưa làm |
