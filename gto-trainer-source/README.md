# GTO Trainer — Final Table + Cash (HTML5)

NLH 6-max, PvE với bot GTO + trainer. Hai chế độ: final table tournament (ICM) và cash game 6-max (chip EV, nhiều kiểu bot).

```bash
npm install
npm run dev        # chạy thử
npm test           # 55 unit test, ~2 phút (2 mô phỏng dài bị bỏ qua, xem dưới)
npm run build      # ra dist/index.html (1 file, mở trực tiếp trên điện thoại/PC)
npm run build:pwa  # ra thư mục dist-pwa/ (bản cài được như app, chơi offline)
npx tsx scripts/genEquity.ts 12000   # tạo lại bảng equity 169x169
npx tsx scripts/genCash.ts           # giải lại range preflop cash 50/100/200bb
python3 scripts/makeIcons.py         # vẽ lại icon app (pwa-public/)
npx tsx scripts/benchSolver.ts       # đo tốc độ / độ hội tụ solver turn + river với ngân sách trong game
npx tsx scripts/benchFlop.ts 3000 150 3 full   # đo lời giải flop lúc chơi (ms, combo, lá turn mỗi vòng lặp, cây)
npx tsx scripts/genFlop.ts all 0 28 30 300     # giải lại dữ liệu flop (5 spot × 29 flop, 30 giây/lời giải, ~80 phút 1 nhân)
npx tsx scripts/packFlop.ts                    # đóng gói scripts/flop-raw/ thành src/gto/flopData.ts
SIM_HANDS=2500 SIM_SEED=1 SIM_OUT=sim.txt npx vitest run tests/simSolver.test.ts   # bot đấu bot có solver flop/turn/river (~1 giờ)
```

Cấu trúc: `src/engine` (luật, evaluator, tournament) · `src/gto` (equity, ICM, solver push/fold, preflop solver, postflop solver flop+turn+river, dữ liệu flop giải trước, Web Worker) ·
`src/bot/advisor.ts` (chiến lược bot + gợi ý) · `src/trainer` (chấm điểm) · `src/ui` (giao diện).

## Cài lên điện thoại (PWA)

Bản `dist-pwa/` (hoặc file gto-trainer-pwa.zip) là app web cài được và chạy offline. Service worker chỉ hoạt động khi trang được mở qua **https** (hoặc localhost), nên cần đưa thư mục lên một host tĩnh:

1. **Netlify Drop** (nhanh nhất, miễn phí): vào app.netlify.com/drop, kéo thả cả thư mục `dist-pwa` vào trang. Bạn nhận được một địa chỉ https.
2. **GitHub Pages**: tạo repo, đưa nội dung `dist-pwa/` lên nhánh `gh-pages` (hoặc thư mục `docs/`), bật Pages trong Settings.
3. Mở địa chỉ đó trên điện thoại:
   - Android (Chrome): menu ⋮ → "Cài đặt ứng dụng", hoặc nút "Cài lên máy" trong ⚙ Cài đặt của game.
   - iPhone (Safari): nút Chia sẻ → "Thêm vào MH chính".
4. Sau lần mở đầu, app chạy được khi không có mạng. Khi bạn đưa bản build mới lên, app tự cập nhật ở lần mở kế tiếp.

File `gto-trainer.html` (một file) vẫn mở thẳng được trên máy, chơi offline, nhưng không cài như app được.

Dữ liệu (lịch sử ván, thống kê, phiên cash, cài đặt) lưu trong trình duyệt của từng máy; bản PWA và bản một file có dữ liệu riêng.
