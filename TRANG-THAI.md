# GTO Trainer (Final Table + Cash) — trạng thái dự án

> Bản chép từ tài liệu `claude/trang-thai-gto-final-table.md` trong Project "Poker" trên claude.ai, ngày 28/11/2026. Kế hoạch các session tiếp theo nằm ở `KE-HOACH.md`.

Game poker HTML5 NLH 6-max, PvE với bot GTO + trainer, dùng luyện cá nhân. Hai chế độ: final table tournament (ICM) và cash game (chip EV).
- Plan tournament: https://claude.ai/artifact/AarBDhe3QiFpLWHTqnNfXN
- Plan cash: https://claude.ai/artifact/QZBU9HPofaA1UFGJS2RJYc
- Plan cải thiện UI bàn chơi (U1–U5, đã xong 28/11/2026): https://claude.ai/artifact/VohkGqKfEoPcLjFf2bCinP

Cập nhật 28/11/2026: cả 6 giai đoạn của tournament xong, cash C1–C5 xong, plan UI U1–U5 xong. 35 unit test pass. Việc còn lại là các giới hạn ở cuối file.

## File trong folder này
- `gto-trainer-source.zip` — mã nguồn đầy đủ (59 file). Giải nén, chạy `npm install` rồi `npm test` / `npm run build` / `npm run build:pwa`. Đã kiểm tra 28/11/2026: build lại ra file giống hệt hai bản dưới.
- `gto-trainer.html` — bản 1 file (~440 KB), mở thẳng trên máy, chơi offline.
- `gto-trainer-pwa.zip` — bản PWA (nội dung `dist-pwa/`), đưa lên host https (Netlify, GitHub Pages) để cài như app.

## Đã có
- Engine NLH: evaluator 7 lá, BB ante, min-raise, all-in thiếu, side pot, tournament + payout 40/25/15/10/6/4%; bàn cash 6-max (top-up, HUD, all-in EV).
- Tournament preflop: push/fold Nash có ICM (≤15bb); preflop solver ICM 15–50bb.
- Cash preflop: solver cây open / 3bet / 4bet / 5bet all-in, chip EV, giải offline cho 50/100/200bb (src/gto/cashData.ts, tạo bằng scripts/genCash.ts).
- Postflop: solver DCFR turn + river khi pot còn 2 người (ICM ở giải, chip EV ở cash); flop dùng policy theo equity + cập nhật range Bayes; pot nhiều người dùng heuristic.
- Kiểu bot cash: GTO, Nit, Calling station, Maniac; khai thác preflop tính bằng node-lock, postflop là gợi ý theo quy tắc.
- Trainer: chấm theo EV mất ($ ở giải, bb ở cash), bảng range 13×13 nhiều màu, gợi ý.
- Tab Luyện (8 dạng spot), Xem lại (lịch sử 120 ván, phát lại, thống kê theo loại tình huống, lỗi tốn nhất), Cash (bb/100, biểu đồ + all-in EV, HUD, mô phỏng bot đấu bot). Dữ liệu lưu localStorage.
- Giao diện mobile (giai đoạn 6): thanh hành động cố định ở đáy, bảng chọn size khi raise, bố cục ngang, mục Cài đặt ⚙ (trainer, tốc độ, tự sang ván, bb/chip, bộ bài 4 màu, tua nhanh khi fold, rung, tô màu vị trí, hiệu ứng hành động), hiệu ứng chia bài.
- Bàn chơi (plan UI): biến thiết kế trong style.css (--act-*, --pos-*, --fs-*); chip cược trên nỉ ở toạ độ cố định mỗi ghế (CHIP_POS trong main.ts), trượt vào pot khi hết vòng (actThen); nhãn hành động màu theo loại, bật ra khi mới (S.seenActs), ghế của bạn không có nhãn; token vị trí tròn có màu, nút D trên nỉ (DEALER_POS).
- PWA: `npm run build:pwa` ra dist-pwa/ (manifest, icon, service worker cache toàn bộ app, chơi offline). Cần host https để cài (Netlify Drop / GitHub Pages, xem README). `npm run build` vẫn ra bản 1 file HTML (~440 KB).
- Kiểm tra bot đấu bot 5.000 ván: GTO thắng Nit +24, Station +26, Maniac +115 bb/100.

## Mã nguồn (TypeScript + Vite)
- src/engine: cards, evaluator, game (Hand), tournament, cash
- src/gto: equity 169×169, icm, pushfold, preflop, cashPreflop + cashData, postflopSolver, combos, solverWorker/solverClient
- src/bot: advisor, cashAdvisor, profiles, handModel
- src/trainer: trainer, records (lịch sử, thống kê, cài đặt, phiên cash)
- src/sim: cashSim (bot đấu bot)
- src/ui: main.ts, style.css
- pwa-public: manifest + icon; scripts/makeSW.mjs sinh service worker sau build; scripts/makeIcons.py vẽ icon

## Giới hạn đã biết
- Preflop (cả hai chế độ) là mô hình đơn giản hoá: mỗi lần một người phản ứng, chưa có overcall, squeeze, cold 4bet; một size mỗi bước.
- Postflop: chưa có solver flop; cây cược rút gọn (turn 66%, river 60%, raise chỉ all-in); size lạ quy về size gần nhất.
- Khai thác postflop chưa node-lock, chỉ là gợi ý theo kiểu bot.
- Bot trong tab Luyện cầm bài ngẫu nhiên nên không lật bài sau khi trả lời.
- Dữ liệu chỉ nằm trong trình duyệt của từng máy (bản PWA và bản 1 file tách riêng), chưa có xuất/nhập.
- Màn 360px rất chật: khi SB, BB và bạn cùng có cược, chip của SB và của bạn có thể chạm nhau.
