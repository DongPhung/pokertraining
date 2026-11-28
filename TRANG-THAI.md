# GTO Trainer (Final Table + Cash) — trạng thái dự án

> Bản chép từ tài liệu `claude/trang-thai-gto-final-table.md` trong Project "Poker" trên claude.ai, ngày 28/11/2026. Kế hoạch các session tiếp theo nằm ở `KE-HOACH.md`.

Game poker HTML5 NLH 6-max, PvE với bot GTO + trainer, dùng luyện cá nhân. Hai chế độ: final table tournament (ICM) và cash game (chip EV).
- Plan tournament: https://claude.ai/artifact/AarBDhe3QiFpLWHTqnNfXN
- Plan cash: https://claude.ai/artifact/QZBU9HPofaA1UFGJS2RJYc
- Plan cải thiện UI bàn chơi (U1–U5, đã xong 28/11/2026): https://claude.ai/artifact/VohkGqKfEoPcLjFf2bCinP

Cập nhật 28/11/2026: cả 6 giai đoạn của tournament xong, cash C1–C5 xong, plan UI U1–U5 xong, session S3 (cây cược turn/river nhiều size) xong. 44 unit test pass. Việc còn lại là các giới hạn ở cuối file và các session trong `KE-HOACH.md`.

## File trong repo
- `gto-trainer-source/` — mã nguồn. Chạy `npm install` rồi `npm test` / `npm run build` / `npm run build:pwa`.
- `gto-trainer.html` — bản 1 file (~450 KB), mở thẳng trên máy, chơi offline.
- `gto-trainer-pwa/` — bản PWA (nội dung `dist-pwa/`), đưa lên host https (Netlify, GitHub Pages) để cài như app.

## Đã có
- Engine NLH: evaluator 7 lá, BB ante, min-raise, all-in thiếu, side pot, tournament + payout 40/25/15/10/6/4%; bàn cash 6-max (top-up, HUD, all-in EV).
- Tournament preflop: push/fold Nash có ICM (≤15bb); preflop solver ICM 15–50bb.
- Cash preflop: solver cây open / 3bet / 4bet / 5bet all-in, chip EV, giải offline cho 50/100/200bb (src/gto/cashData.ts, tạo bằng scripts/genCash.ts).
- Postflop: solver DCFR turn + river khi pot còn 2 người (ICM ở giải, chip EV ở cash); flop dùng policy theo equity + cập nhật range Bayes; pot nhiều người dùng heuristic.
- Cây cược turn/river (S3): hai cây trong `postflopSolver.ts` (`TREE_FULL`, `TREE_COMPACT`).
  - Đầy đủ: turn OOP lead 33/75%, IP sau check 33/75/125%; raise đầu tiên 2.5x hoặc all-in, raise sau đó chỉ all-in. Size ≥ 70% stack còn lại bị bỏ (chỉ còn all-in), size gần nhau trong 12% bị gộp.
  - Gọn: turn 66% / all-in như cũ.
  - Trong lời giải turn, river dùng cây nhỏ (đầy đủ: 75% / all-in; gọn: 60% / all-in). Khi lá river ra, river được **giải lại** với cây river đầy đủ (OOP và IP 33/75/125%, raise 2.5x), range lấy từ lời giải turn, pot và stack thật (~250 ms).
  - Cây đầy đủ lấy mẫu 4 lá river mỗi vòng lặp (public chance sampling), 200 combo, ngân sách 2,6 giây; cây gọn giải đủ, 220 combo, 2,2 giây.
  - Mỗi lời giải báo độ hội tụ: độ lệch Nash tính bằng % pot (turn: chỉ tính ở các quyết định turn), hiện trong ghi chú của trainer.
- ⚙ Cài đặt → "Cây cược turn/river": Tự động / Gọn / Đầy đủ. Tự động đo máy một lần (bài giải mẫu `runBench`, lưu localStorage `gtoft.v1.speed`): ≤ 190 ms dùng cây đầy đủ, chậm hơn dùng cây gọn. Có nút "Đo lại".
- Đo trên máy chủ Xeon 2.1 GHz (Node): bài mẫu 120–160 ms. Cây đầy đủ: SRP 100bb ~190–250 vòng lặp, lệch ~3–4% pot ở turn; pot 3bet ~0,9%. Cây gọn: ~1–1,2% / 0,7%. River giải lại: 300 vòng lặp trong ~250 ms, lệch ~0,1% pot. Chưa đo trên điện thoại thật.
- Kiểu bot cash: GTO, Nit, Calling station, Maniac; khai thác preflop tính bằng node-lock, postflop là gợi ý theo quy tắc.
- Trainer: chấm theo EV mất ($ ở giải, bb ở cash), bảng range 13×13 nhiều màu, gợi ý. Ở turn/river HU: size của bạn được chấm theo size gần nhất trong cây (có ghi chú khi khác), bảng chọn size hiện đúng các size trong cây.
- Tab Luyện (8 dạng spot), Xem lại (lịch sử 120 ván, phát lại, thống kê theo loại tình huống, lỗi tốn nhất), Cash (bb/100, biểu đồ + all-in EV, HUD, mô phỏng bot đấu bot). Dữ liệu lưu localStorage.
- Giao diện mobile (giai đoạn 6): thanh hành động cố định ở đáy, bảng chọn size khi raise, bố cục ngang, mục Cài đặt ⚙ (trainer, tốc độ, tự sang ván, bb/chip, bộ bài 4 màu, tua nhanh khi fold, rung, tô màu vị trí, hiệu ứng hành động), hiệu ứng chia bài.
- Bàn chơi (plan UI): biến thiết kế trong style.css (--act-*, --pos-*, --fs-*); chip cược trên nỉ ở toạ độ cố định mỗi ghế (CHIP_POS trong main.ts), trượt vào pot khi hết vòng (actThen); nhãn hành động màu theo loại, bật ra khi mới (S.seenActs), ghế của bạn không có nhãn; token vị trí tròn có màu, nút D trên nỉ (DEALER_POS).
- PWA: `npm run build:pwa` ra dist-pwa/ (manifest, icon, service worker cache toàn bộ app, chơi offline). Cần host https để cài (Netlify Drop / GitHub Pages, xem README). `npm run build` vẫn ra bản 1 file HTML (~450 KB).
- Kiểm tra bot đấu bot (bàn GTO, Nit, Station, Maniac, GTO, GTO; 100bb; số liệu là bb/100 theo all-in EV, trung bình 3 ghế GTO trừ ghế kiểu bot):
  - Trước S3, đường nhanh không dùng solver, 5.000 ván: GTO thắng Nit +24, Station +26, Maniac +115.
  - Sau S3, có solver turn/river cây đầy đủ (`tests/simSolver.test.ts`, 2 × 2.500 ván, 2.266 lần giải): GTO hơn Nit +22, Station +190, Maniac +354. Kết quả thật: +6, +167, +309. Khoảng cách với Nit nằm trong mức nhiễu của 5.000 ván.
  - Cùng hai seed chạy đường nhanh (không solver): Nit −3, Station +72, Maniac +252. Solver turn/river làm GTO đánh tốt hơn rõ rệt.

## Mã nguồn (TypeScript + Vite)
- src/engine: cards, evaluator, game (Hand), tournament, cash
- src/gto: equity 169×169, icm, pushfold, preflop, cashPreflop + cashData, postflopSolver, combos, solverWorker/solverClient
- src/bot: advisor, cashAdvisor, profiles, handModel
- src/trainer: trainer, records (lịch sử, thống kê, cài đặt, phiên cash)
- src/sim: cashSim (bot đấu bot; `simulateCashSolver` dùng solver turn/river như bàn thật)
- src/ui: main.ts, style.css
- pwa-public: manifest + icon; scripts/makeSW.mjs sinh service worker sau build; scripts/makeIcons.py vẽ icon
- src/pvp: table.ts (luật bàn PvP, xem mục dưới)

## Chế độ PvP chơi với bạn bè (nhánh `pvp`, đang làm)

Kế hoạch P1–P5: https://claude.ai/artifact/HgjrdwSNQB5gbPPjv2Dymm

- **P1 xong 28/11/2026:**
  - Engine: tên vị trí cho 7 người (UTG, LJ, HJ, CO, BTN, SB, BB) và 8 người (thêm UTG+1); `secureShuffledDeck` / `cryptoRandomInt` trong `cards.ts` xáo bằng `crypto.getRandomValues`, không lệch.
  - `src/pvp/table.ts` — class `PvpTable`, thuần TypeScript, không mạng, thời gian truyền vào: tối đa 8 ghế (`roomFull` cho người thứ 9), blind 50/100, vào bàn 200BB, top-up 200BB khi hết chip (có tự top-up), chủ phòng (bắt đầu, tạm dừng, kick; chủ phòng rời thì chuyển cho người ngồi lâu nhất), nút dealer bỏ qua ghế trống, đồng hồ 30 giây (hết giờ fold hoặc check, 2 lần liên tiếp thì ngồi ngoài), rớt mạng giữ ghế 120 giây (không được chia bài khi đang rớt), rời giữa ván thì tự fold khi tới lượt, mất stack.
  - Showdown: lật bài người thắng; nếu cược đã đóng vì all-in thì lật tất cả. Người thua tự úp (chưa có nút Show tự nguyện).
  - Chỉ hai đường ra cho client: `viewFor(id)` (chỉ bài của mình, bài người khác chỉ khi được lật) và `takeSummaries(id)` (dữ liệu lịch sử phòng, chỉ chứa lá đã biết).
  - Test: `tests/engine8.test.ts` (7 side pot với 8 người all-in, bảo toàn chip, xáo bài đều), `tests/pvpTable.test.ts` (16 test luật + mô phỏng 10.000 ván có người vào/ra/rớt mạng/hết giờ: bảo toàn chip mỗi bước, không lộ bài). Tổng 68 test pass.
- **P2 xong 28/11/2026** (chi tiết cách chạy: `gto-trainer-source/server/README.md`):
  - `PvpTable`: thời gian cấu hình được (`timing`, để test nhanh), `toJSON()` / `PvpTable.fromJSON()` (dựng lại ván bằng bộ bài + chuỗi hành động), giới hạn 30 bản lịch sử chờ gửi mỗi người.
  - `src/pvp/protocol.ts`: kiểu tin client/server, kiểm tra tin (≤ 1 KB), 12 emoji cố định, mã phòng 6 ký tự (bỏ 0/O/1/I), mã đóng kết nối (4001 phòng đầy, 4002 không có phòng, 4003 bị kick, 4004 bị tab khác thay, 4008 gửi quá nhanh).
  - `src/pvp/room.ts` — `Room`, không phụ thuộc nền tảng: token để nối lại đúng ghế, tab mới thay tab cũ, `roomFull`, emoji cách nhau ≥ 2 giây, lệnh chủ phòng (start/pause/resume/kick), leave, giới hạn 20 tin/giây mỗi kết nối, đóng phòng sau 5 phút không ai kết nối, gửi `state` (góc nhìn riêng từng người) và `hands` (lịch sử ván), `snapshot()` / `Room.restore()`.
  - `server/node/server.ts`: Node + `ws`, mọi phòng trong RAM, hẹn giờ theo `nextWake()`, heartbeat 25 giây, phục vụ luôn `dist/` (một link Quick Tunnel cho cả app và phòng). `npm run server`, `npm run server:fast`.
  - `server/cf/`: Cloudflare Worker + Durable Object `RoomDO` (WebSocket Hibernation, alarm, lưu snapshot sau mỗi sự kiện, `deleteAll()` khi đóng phòng), `wrangler.toml` dùng SQLite DO (gói Free). Project npm riêng để không làm nặng `npm install` của app.
  - `server/tools/bots.ts`: 8 bot chơi qua WebSocket thật (`npm run bots -- <url> <số ván>`). Kết quả: Node 501 ván / 40 giây, Cloudflare (`wrangler dev`) 501 ván / 93 giây, không lỗi: không lộ bài, chip khớp, người thứ 9 bị từ chối, rớt mạng nối lại đúng ghế, đủ lịch sử.
  - Test mới: `tests/pvpRoom.test.ts` (15), `tests/pvpServer.test.ts` (2, server Node thật + bot 40 ván), snapshot và giới hạn lịch sử trong `tests/pvpTable.test.ts`. Tổng 87 test pass.
  - Lưu ý: máy chỉ có 2 CPU thì test server chạy song song có thể làm test thời gian cũ `gto.test.ts` (ngưỡng 5 giây) chậm theo; chạy riêng vẫn pass.
  - Chưa deploy: cần tài khoản của user (Cloudflare: `npx wrangler login` rồi `npm run deploy` trong `server/cf`; hoặc Render/Koyeb theo README).
  - Đã deploy: https://poker-pvp.dolphung0708.workers.dev (Cloudflare Workers Builds, production branch `pvp`, root `gto-trainer-source/server/cf`; mỗi lần push lên `pvp` tự deploy lại).
- **P3 xong 28/11/2026** — tab **Bạn bè** trong app:
  - `src/ui/shared.ts`: hàm vẽ dùng chung PvE/PvP (lá bài, số chip, amount, token vị trí; thêm màu LJ, UTG1). `main.ts` dùng lại các hàm này, hành vi PvE không đổi.
  - `src/net/client.ts` — `PvpClient`: tạo phòng, WebSocket, gửi token để nối lại đúng ghế (sessionStorage theo mã phòng), tự nối lại (0,4–8 giây, bỏ cuộc sau 125 giây), coi kết nối chết khi 25 giây không có tin, nối lại ngay khi app hiện lại / có mạng, đồng bộ giờ server qua ping, lịch sử phòng trong sessionStorage (xoá khi rời / bị kick / phòng đóng). Server mặc định là bản Cloudflare, đổi bằng `?server=`.
  - `src/ui/pvp.ts`: sảnh (tên lưu trên máy, Tạo phòng / Nhập mã, link `?room=` mở thẳng tab), popup phòng đầy / không có phòng / bị mời ra / mở ở tab khác / mất kết nối, phòng chờ (ghế trống "+ Ngồi đây" để đổi ghế, mã phòng giữa bàn, chủ phòng bấm Bắt đầu), bàn 8 ghế (bạn luôn ở dưới; toạ độ riêng cho màn dọc, ngang và máy tính; chip và nút D đặt tay trên màn dọc), thanh đếm 30 giây dưới ghế đang tới lượt và trong dock, nhãn hành động, kết quả cuối ván, thanh hành động + bảng size (preflop 2.5/3/4bb hoặc 2.5x/3x, postflop ⅓ ½ ¾ Pot, All-in), top-up, ngồi ngoài / vào lại, emoji, rung khi tới lượt, chấm vàng trên tab Bạn bè khi tới lượt mà đang ở tab khác, bảng người chơi (stack, lời/lỗ, số lần mua, HUD, Mời ra), tạm dừng / tiếp tục, rời phòng có xác nhận, lịch sử phòng dạng danh sách ngắn (phát lại để P4).
  - Server: thêm `moveSeat` (tin `seat`) và nhãn hành động gần nhất của mỗi ghế trong view (`act`).
  - Kiểm thử bằng Chrome headless (Playwright): 8 người trên màn 360px, màn ngang 800×360, máy tính 1280×820, người thứ 9 bị từ chối, rớt mạng rồi nối lại đúng ghế, showdown, kick, chấm báo trên tab.
  - `tests/gto.test.ts`: test ICM 6-max được nâng giới hạn tổng lên 15 giây (điều kiện "giải dưới 5 giây" giữ nguyên) vì nó giải hai lần và hay quá 5 giây khi chạy song song với test server. Tổng 89 test pass.
  - `gto-trainer.html` và `gto-trainer-pwa/` đã build lại có tab Bạn bè (cả hai dùng server Cloudflare).
  - Worker Cloudflare phục vụ luôn `gto-trainer-pwa/` (`[assets]` trong `wrangler.toml`): **https://poker-pvp.dolphung0708.workers.dev** là app + server, link mời `…/?room=MÃ`. Đã thử cả hệ thống bằng `wrangler dev` + Chrome headless (3 người, nhiều ván, service worker hoạt động).
- Sửa sau P3 (28/11/2026, user báo "hết ván không có nút ván mới"): ván mới vẫn tự chia sau 3–5 giây, nay có đếm ngược "Ván tiếp theo tự chia sau N giây" (`nextHandAt` trong view) và nút **Chia ván mới ngay** cho chủ phòng (lệnh `host: next`, `PvpTable.dealNow`). Khi bàn chờ (ít hơn 2 người sẵn sàng) màn hình ghi rõ ai đang hết chip / mất kết nối / ngồi ngoài. Server gọi `table.tick` ở mỗi tin nhận được (client ping 10 giây/lần), nên bàn không chỉ dựa vào alarm của Cloudflare. 91 test pass.
- Tiếp theo: P4 — lịch sử và phát lại ván trong phòng (bộ bài thay thế từ `handSummary`, ghế không lật hiện mặt sau).

## Giới hạn đã biết
- Preflop (cả hai chế độ) là mô hình đơn giản hoá: mỗi lần một người phản ứng, chưa có overcall, squeeze, cold 4bet; một size mỗi bước.
- Postflop: chưa có solver flop. Cây đầy đủ ở turn hội tụ kém hơn cây gọn trong cùng thời gian (~3–4% pot so với ~1%); river trong lời giải turn chỉ có 1 size (được giải lại khi tới river). Raise sau raise chỉ có all-in. Size lạ quy về size gần nhất. Tốc độ trên điện thoại chưa đo thực tế (xem số đo trong ⚙).
- Khai thác postflop chưa node-lock, chỉ là gợi ý theo kiểu bot.
- Bot trong tab Luyện cầm bài ngẫu nhiên nên không lật bài sau khi trả lời.
- Dữ liệu chỉ nằm trong trình duyệt của từng máy (bản PWA và bản 1 file tách riêng), chưa có xuất/nhập.
- Màn 360px rất chật: khi SB, BB và bạn cùng có cược, chip của SB và của bạn có thể chạm nhau.
