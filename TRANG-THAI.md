# GTO Trainer (Final Table + Cash) — trạng thái dự án

> Bản chép từ tài liệu `claude/trang-thai-gto-final-table.md` trong Project "Poker" trên claude.ai, ngày 28/11/2026. Kế hoạch các session tiếp theo nằm ở `KE-HOACH.md`.

Game poker HTML5 NLH 6-max, PvE với bot GTO + trainer, dùng luyện cá nhân. Hai chế độ: final table tournament (ICM) và cash game (chip EV).
- Plan tournament: https://claude.ai/artifact/AarBDhe3QiFpLWHTqnNfXN
- Plan cash: https://claude.ai/artifact/QZBU9HPofaA1UFGJS2RJYc
- Plan cải thiện UI bàn chơi (U1–U5, đã xong 28/11/2026): https://claude.ai/artifact/VohkGqKfEoPcLjFf2bCinP
- Plan chế độ PvP chơi với bạn bè (P1–P5, chưa làm): https://claude.ai/artifact/HgjrdwSNQB5gbPPjv2Dymm — tóm tắt trong `claude/ke-hoach-pvp-ban-be.md`

Cập nhật 28/11/2026: cả 6 giai đoạn của tournament xong, cash C1–C5 xong, plan UI U1–U5 xong, session S3 (cây cược turn/river nhiều size) và S4 (solver flop) xong. 55 unit test pass. Việc còn lại là các giới hạn ở cuối file, các session trong `KE-HOACH.md` và kế hoạch PvP.

Repo: https://github.com/dongphung/pokertraining (đổi từ youngmsg5/pokertraining ngày 28/11/2026; Claude push/pull được). Mã nguồn `gto-trainer-source/`, bản 1 file `gto-trainer.html`, bản PWA `gto-trainer-pwa/`.

Ghi chú (28/11/2026): code S3 đã có trên repo mới (user tải lên tay, commit "update"). Ở gốc repo còn file `s3.bundle`, có thể xoá. Code S4 đã được Claude đẩy thẳng lên `main` (commit 5eebb07 và hai commit tài liệu sau đó).

## File trong repo
- `gto-trainer-source/` — mã nguồn. Chạy `npm install` rồi `npm test` / `npm run build` / `npm run build:pwa`.
- `gto-trainer.html` — bản 1 file (~590 KB), mở thẳng trên máy, chơi offline.
- `gto-trainer-pwa/` — bản PWA (nội dung `dist-pwa/`), đưa lên host https (Netlify, GitHub Pages) để cài như app.

## Đã có
- Engine NLH: evaluator 7 lá, BB ante, min-raise, all-in thiếu, side pot, tournament + payout 40/25/15/10/6/4%; bàn cash 6-max (top-up, HUD, all-in EV).
- Tournament preflop: push/fold Nash có ICM (≤15bb); preflop solver ICM 15–50bb.
- Cash preflop: solver cây open / 3bet / 4bet / 5bet all-in, chip EV, giải offline cho 50/100/200bb (src/gto/cashData.ts, tạo bằng scripts/genCash.ts).
- Postflop: solver DCFR flop + turn + river khi pot còn 2 người (ICM ở giải, chip EV ở cash); range cập nhật Bayes theo từng hành động; pot nhiều người dùng heuristic.
- Solver flop (S4), pot 2 người, kết hợp hai cách:
  - **A. Dữ liệu giải trước** (`src/gto/flopData.ts`, ~112 KB): cash 100bb (dùng khi stack hiệu dụng 70–140bb), 5 spot: pot mở đơn CO/BTN vs BB, UTG/HJ vs BB, SB vs BB; pot 3bet blind vs CO/BTN, 3bet có vị trí. Mỗi spot giải trên 29 flop mẫu (`REP_FLOPS` trong `flopBuckets.ts`: 10 rainbow, 10 two-tone, 3 monotone, 6 đôi), range preflop suy từ solver cash, ~300 combo mỗi bên, 30 giây mỗi lời giải (độ lệch Nash ở flop: trung vị 1,5% pot, tệ nhất 3,0%).
    - Lưu theo **nhóm tay** (21 nhóm: sảnh/thùng+, sám, hai đôi, overpair, top pair kicker tốt/yếu, đôi giữa, đôi yếu, A-high, mậu thầu, mỗi loại có/không draw): tần suất mỗi hành động và EV mất trung bình (% pot), 4 bit mỗi số. Node flop gặp < 0,5% bị bỏ để bản 1 file ≤ 600 KB.
    - Flop thật được ghép với flop mẫu gần nhất cùng kiểu (đôi hay không; rainbow / two-tone / monotone; khoảng cách theo rank, độ liền, lá cao có cùng chất không). Tay thật lấy chiến lược của nhóm tay của nó trên flop thật. Nhóm trống trên flop mẫu dùng nhóm gần nhất (`BUCKET_FALLBACK`).
    - Hành động thật được quy về hành động gần nhất trong cây theo tỉ lệ pot. Ra khỏi các node đã lưu (hiếm) thì quay về policy theo equity cho phần còn lại của flop.
  - **B. Giải lúc chơi** cho mọi spot khác (giải đấu ICM, stack khác, limp, vị trí khác): DCFR flop trong Web Worker, 150 combo mỗi bên (giảm range theo lớp tay, giữ tổng trọng số, rải đều chất), lấy mẫu 3 lá turn mỗi vòng lặp, ngân sách 3 giây (cây đầy đủ) / 2,5 giây (cây gọn).
  - Mô hình trong lời giải flop (A và B như nhau): flop dùng cùng bộ size với turn (đầy đủ: OOP 33/75%, IP 33/75/125%, raise 2.5x; gọn: OOP 33%, IP 33/75%, raise 3x); turn có 1 size (75% / gọn 66%); **river không cược**: tay đi tới cuối turn được tính theo equity chính xác trên mọi lá river (bảng equity theo cặp combo, mỗi board 5 lá so một lần). All-in chỉ có khi stack còn ≤ 4 pot ở flop, ≤ 2 pot ở turn (hoặc không còn size nào khác). Khi lá turn ra, turn được giải lại với cây đầy đủ như S3 từ range đã cập nhật.
  - Bot (mọi kiểu) và range model dùng chiến lược này; bot không phải GTO vẫn bẻ tần suất theo kiểu bot như trước. Trainer chấm flop theo EV (A: EV mất trung bình của nhóm tay; B: EV của chính combo), nhóm thống kê mới "Flop (HU)" / "Cash: flop (HU)".
  - ⚙ Cài đặt → "Solver flop": Tự động (A nếu có, không thì B) / Chỉ dữ liệu giải trước (không chờ; spot khác dùng policy cũ) / Luôn giải lúc chơi / Tắt.
  - Đo trên máy chủ Xeon 2.1 GHz (Node), B với 150 combo: cây đầy đủ SRP 100bb ~190 vòng lặp trong 3 giây, lệch ~4–5% pot ở flop; pot 3bet ~270 vòng lặp, ~2,7%. Cây gọn: SRP ~300 vòng lặp, ~2,6–3%; 3bet ~1,8%. Dựng bảng equity ~0,25–0,35 giây (nằm trong ngân sách). Trong trình duyệt (Chrome headless, máy bận): chờ 2,3–2,7 giây mỗi flop.
  - Sinh lại dữ liệu A: `npx tsx scripts/genFlop.ts all 0 28 30 300` (~40 phút trên 2 nhân nếu chạy 2 tiến trình chia đôi dải flop), rồi `npx tsx scripts/packFlop.ts`. Dữ liệu thô theo combo nằm ở `scripts/flop-raw/` (không đưa lên git), nên đổi cách chia nhóm tay chỉ cần đóng gói lại.
- Cây cược turn/river (S3): hai cây trong `postflopSolver.ts` (`TREE_FULL`, `TREE_COMPACT`).
  - Đầy đủ: turn OOP lead 33/75%, IP sau check 33/75/125%; raise đầu tiên 2.5x hoặc all-in, raise sau đó chỉ all-in. Size ≥ 70% stack còn lại bị bỏ (chỉ còn all-in), size gần nhau trong 12% bị gộp.
  - Gọn: turn 66% / all-in như cũ.
  - Trong lời giải turn, river dùng cây nhỏ (đầy đủ: 75% / all-in; gọn: 60% / all-in). Khi lá river ra, river được **giải lại** với cây river đầy đủ (OOP và IP 33/75/125%, raise 2.5x), range lấy từ lời giải turn, pot và stack thật (~250 ms).
  - Cây đầy đủ lấy mẫu 4 lá river mỗi vòng lặp (public chance sampling), 200 combo, ngân sách 2,6 giây; cây gọn giải đủ, 220 combo, 2,2 giây.
  - Mỗi lời giải báo độ hội tụ: độ lệch Nash tính bằng % pot (turn: chỉ tính ở các quyết định turn), hiện trong ghi chú của trainer.
- ⚙ Cài đặt → "Cây cược turn/river": Tự động / Gọn / Đầy đủ. Tự động đo máy một lần (bài giải mẫu `runBench`, lưu localStorage `gtoft.v1.speed`): ≤ 190 ms dùng cây đầy đủ, chậm hơn dùng cây gọn. Có nút "Đo lại".
- Đo trên máy chủ Xeon 2.1 GHz (Node): bài mẫu 120–160 ms. Cây đầy đủ: SRP 100bb ~190–250 vòng lặp, lệch ~3–4% pot ở turn; pot 3bet ~0,9%. Cây gọn: ~1–1,2% / 0,7%. River giải lại: 300 vòng lặp trong ~250 ms, lệch ~0,1% pot. Chưa đo trên điện thoại thật.
- Kiểu bot cash: GTO, Nit, Calling station, Maniac; khai thác preflop tính bằng node-lock, postflop là gợi ý theo quy tắc.
- Trainer: chấm theo EV mất ($ ở giải, bb ở cash), bảng range 13×13 nhiều màu, gợi ý. Ở flop/turn/river HU: size của bạn được chấm theo size gần nhất trong cây (có ghi chú khi khác), bảng chọn size hiện đúng các size trong cây.
- Tab Luyện (8 dạng spot), Xem lại (lịch sử 120 ván, phát lại, thống kê theo loại tình huống, lỗi tốn nhất), Cash (bb/100, biểu đồ + all-in EV, HUD, mô phỏng bot đấu bot). Dữ liệu lưu localStorage.
- Giao diện mobile (giai đoạn 6): thanh hành động cố định ở đáy, bảng chọn size khi raise, bố cục ngang, mục Cài đặt ⚙ (trainer, tốc độ, tự sang ván, bb/chip, bộ bài 4 màu, tua nhanh khi fold, rung, tô màu vị trí, hiệu ứng hành động), hiệu ứng chia bài.
- Bàn chơi (plan UI): biến thiết kế trong style.css (--act-*, --pos-*, --fs-*); chip cược trên nỉ ở toạ độ cố định mỗi ghế (CHIP_POS trong main.ts), trượt vào pot khi hết vòng (actThen); nhãn hành động màu theo loại, bật ra khi mới (S.seenActs), ghế của bạn không có nhãn; token vị trí tròn có màu, nút D trên nỉ (DEALER_POS).
- PWA: `npm run build:pwa` ra dist-pwa/ (manifest, icon, service worker cache toàn bộ app, chơi offline). Cần host https để cài (Netlify Drop / GitHub Pages, xem README). `npm run build` vẫn ra bản 1 file HTML (~590 KB, trong đó ~112 KB là dữ liệu flop).
- Kiểm tra bot đấu bot (bàn GTO, Nit, Station, Maniac, GTO, GTO; 100bb; số liệu là bb/100 theo all-in EV, trung bình 3 ghế GTO trừ ghế kiểu bot):
  - Trước S3, đường nhanh không dùng solver, 5.000 ván: GTO thắng Nit +24, Station +26, Maniac +115.
  - Sau S3, có solver turn/river cây đầy đủ (`tests/simSolver.test.ts`, 2 × 2.500 ván, 2.266 lần giải): GTO hơn Nit +22, Station +190, Maniac +354. Kết quả thật: +6, +167, +309. Khoảng cách với Nit nằm trong mức nhiễu của 5.000 ván.
  - Cùng hai seed chạy đường nhanh (không solver): Nit −3, Station +72, Maniac +252. Solver turn/river làm GTO đánh tốt hơn rõ rệt.
  - Sau S4, solver flop (Tự động: dữ liệu giải trước hoặc giải lúc chơi) + turn/river cây đầy đủ, 2 × 1.500 ván (seed 1, 2), ~2.090 lần giải, ~47 phút mỗi seed: GTO hơn Nit +82, Station +117, Maniac +314. Kết quả thật: +129, +156, +374. Cùng hai seed chạy đường nhanh: Nit −27, Station +56, Maniac +243. 3.000 ván còn nhiễu lớn (hai seed lệch nhau tới ~200 bb/100 với Station), nên đây chỉ là kiểm tra không có gì bất thường: bot GTO vẫn thắng cả ba kiểu bot.

## Mã nguồn (TypeScript + Vite)
- src/engine: cards, evaluator, game (Hand), tournament, cash
- src/gto: equity 169×169, icm, pushfold, preflop, cashPreflop + cashData, postflopSolver (flop/turn/river), combos, solverWorker/solverClient, flopSpots (spot giải trước + nhận diện), flopBuckets (nhóm tay, flop mẫu), flopBook + flopData (dữ liệu flop giải trước)
- src/bot: advisor, cashAdvisor, profiles, handModel (nguồn flop A/B/policy, solver turn/river), rangeInfer (suy range preflop)
- src/trainer: trainer, records (lịch sử, thống kê, cài đặt, phiên cash)
- src/sim: cashSim (bot đấu bot; `simulateCashSolver` dùng solver turn/river như bàn thật)
- src/ui: main.ts, style.css
- pwa-public: manifest + icon; scripts/makeSW.mjs sinh service worker sau build; scripts/makeIcons.py vẽ icon
- src/pvp: table.ts (luật bàn PvP, xem mục dưới)
- scripts/genFlop.ts + packFlop.ts: sinh dữ liệu flop giải trước; scripts/benchFlop.ts: đo tốc độ / hội tụ của lời giải flop lúc chơi

## Chế độ PvP chơi với bạn bè (nhánh `pvp`, đang làm; bot đã gộp vào `pvp` 28/11/2026)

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
- **Bot trong phòng bạn bè (làm trên nhánh `pvp-bots`, gộp vào `pvp` 28/11/2026 → Cloudflare tự deploy):**
  - Quyết định của user: sức mạnh bot theo đề xuất (đường nhanh của bot PvE, miễn phí, không solver), không hiện kiểu bot, bot nhường ghế cho người vào sau, chỉ chủ phòng thêm bot.
  - `src/pvp/bots.ts`: bot ra quyết định trên **bản sao ván đã che bài**: mọi lá nó không được thấy (bài người khác, phần bộ bài chưa chia) được thay bằng lá ngẫu nhiên, nên không thể "nhìn trộm". Preflop: bảng cash 200bb 6-max; bàn 7–8 người dùng bảng 6-max khi các ghế đầu (UTG, UTG+1) đã fold, bàn 2–5 người coi như các ghế thiếu đã fold; trường hợp khác dùng heuristic PvE. Postflop: equity + kiểu bot như PvE. Kiểu bot (GTO / Nit / Station / Maniac) bốc ngẫu nhiên khi thêm, không gửi xuống client.
  - `PvpTable`: `addBot` (chỉ chủ phòng; tên Akira, Mei, Sora, Ren, Yuki, Haru, Kai, Nao), bot suy nghĩ 0,7–1,8 giây rồi mới đánh (`botActAt`, mỗi lần `tick` chỉ một quyết định), không bao giờ hết giờ, tự top-up, không làm chủ phòng, không có lịch sử. Chỉ chia ván khi có ít nhất 1 người thật sẵn sàng; người thật cuối cùng rời thì bot rời theo.
  - Bot nhường ghế: phòng đủ 8 mà có bot thì người mới vẫn vào được. Bot không trong ván rời ngay; nếu bot nào cũng đang trong ván thì người mới chờ (`welcome.seat = null`, màn "Phòng đã đủ 8 ghế. Một bot sẽ nhường ghế…") và vào đúng ghế đó khi ván kết thúc. Phòng toàn người thật vẫn báo phòng đầy.
  - Giao diện: ghế trống có "+ Bot" (chủ phòng), nút "+ Thêm bot" ở phòng chờ và bảng phòng, nhãn BOT trên ghế và bảng người chơi, "Bỏ bot" (không cần xác nhận).
  - Server: dựng sẵn bảng preflop + bộ nhớ EV + bản khoá của các kiểu bot lúc khởi động (~70 ms), vì một lượt xử lý ở gói Free Cloudflare chỉ có 10 ms CPU. Một quyết định bot: trung vị 0,02 ms, p95 ~1,7 ms. Bundle Worker 137 KB gzip.
  - Test: `tests/pvpBots.test.ts` (bản che bài giữ đúng phần thấy được; quyết định không đổi khi đổi bài người khác; ánh xạ 8→6 người; bàn 8 bot 800 ván), `tests/pvpTableBots.test.ts` (luật, nhường ghế, snapshot, 600 ván 2 người + 6 bot, Room). Đã thử bằng `wrangler dev` + Chrome headless: chủ phòng thêm 6 bot, chơi, người thứ 8 vào, người thứ 9 chờ rồi được nhường ghế. 116 test pass.
  - Đo bot đấu bot 8 người (6.000 ván): chênh lệch giữa các kiểu nằm trong nhiễu (stack 200bb dao động rất lớn), nên test chỉ kiểm tra phong cách (Maniac, Station, GTO vào pot nhiều hơn Nit), không khẳng định kiểu nào thắng.
- Sửa 30/11/2026 (nhánh `pvp`, user muốn học chiến thuật bot): ở Giải đấu và Cash, hết ván là **lật bài mọi bot**, kể cả bot đã fold (ghế fold vẫn mờ), ở mọi ván bạn được chia bài. Cài đặt ⚙ mới "Lật bài bot khi hết ván": Mọi ván bạn được chia bài (mặc định) / Chỉ khi bạn chưa fold / Tắt (chỉ lật khi showdown). Không ảnh hưởng tab Bạn bè và Luyện. Đã thử bằng Chrome headless (fold preflop → 5 bot đều lật). 116 test pass.
- Tiếp theo: P4 — lịch sử và phát lại ván trong phòng (bộ bài thay thế từ `handSummary`, ghế không lật hiện mặt sau).

## Nhánh `pvp-kick-bot-trainer-explain` (từ `pvp`, 5/12/2026)
- **Kick bot**: ghế bot hiện nút ✕ nhỏ ở góc cho chủ phòng (trước đây chỉ có "Bỏ bot" trong bảng Người chơi ở cuối trang). Bấm là bỏ bot ngay; giữa ván thì bot fold khi tới lượt và rời khi ván kết thúc. Luật bàn không đổi (`PvpTable.kick` vốn đã áp dụng cho bot); thêm `tests/pvpKickBot.test.ts` (waiting, giữa ván, đang tới lượt bot, bot đang nhường ghế, qua `Room`).
- **Bàn phím Android tắt ngay khi chạm ô tên**: nguyên nhân là handler `resize` trong `main.ts` vẽ lại toàn bộ giao diện ở tab Bạn bè; bàn phím làm cửa sổ co lại nên ô nhập bị xoá và tạo lại. Sửa: bỏ qua `resize` khi đang gõ vào ô nhập, và `render()` giữ lại focus, chữ và vị trí con trỏ. Đã tái hiện trên bản cũ và kiểm chứng bản mới bằng Chrome headless giả lập điện thoại (chưa thử trên Android thật).
- **Giải thích trainer** (`src/trainer/explain.ts`, `tests/explain.test.ts`):
  - Mỗi quyết định được chấm có thêm: vì sao chuẩn/sai (EV mất mỗi 100 lần), con số của spot (pot, pot odds, equity cần để call, tay hiện có, SPR; preflop thì tay nằm top bao nhiêu %), equity thật của tay bạn so với range đối thủ (`HandModel.heroEquity`, chỉ pot 2 người sau flop), bảng so sánh các nước (tần suất GTO, EV chênh so với nước tốt nhất), giải thích chiến lược hỗn hợp, vì sao nên bet (value/bluff), độ tin cậy của lời giải (flop dữ liệu giải trước tính theo nhóm tay; solver lúc chơi có độ lệch Nash và sai số bb; cảnh báo khi giải chưa hội tụ).
  - Khi equity thô và solver mâu thuẫn (đủ pot odds mà solver vẫn fold, hoặc ngược lại) có giải thích equity realization.
  - Sau khi ván kết thúc: so kết quả ván với chất lượng quyết định (thắng nhưng sai, thua nhưng đúng). Cũng hiện trong tab Xem lại (dùng `heroNet` của ván).
  - Nút "Vì sao trainer chấm vậy?" mở FAQ (thắng vẫn bị sai nặng, call thua vẫn đúng, chiến lược hỗn hợp, ý nghĩa "mất x bb", khi nào không nên tin điểm).
  - Dữ liệu mới lưu cùng lịch sử: `facts`, `advice.equity`, `advice.quality` (đều tuỳ chọn, bản ghi cũ vẫn đọc được).
  - Không đổi cách chấm hay ngưỡng, chỉ giải thích. Giới hạn: preflop chưa có equity; pot nhiều người không có giải thích vì không chấm.
- 143 test pass. `gto-trainer.html` và `gto-trainer-pwa/` đã build lại.

## Nhánh `pvp-carry-cash` (từ `pvp`, 5/12/2026): mang chip Cash sang Bạn bè (ví chung, hai chiều)
- **Cách dùng**: ở sảnh Bạn bè, nếu có phiên Cash (hero còn ≥ 100bb, không có ván Cash dở) hiện ô "Mang chip từ Cash sang" (mặc định bật, từ 100bb đến tối đa min(stack Cash, 5000bb)). Stack Cash dưới 100bb thì không mang được: vào bàn với 200BB khởi đầu (ảo, không lấy từ Cash). Tắt ô này cũng vào 200BB ảo như cũ. Rời bàn (tự rời, bị mời ra, mất kết nối, đóng app) thì chip còn lại về Cash.
- **Kế toán Cash**: mang X sang thì `stack -= X` và `buyIn -= X` nên thắng thua Cash không đổi trong lúc chip ở bàn bạn bè. Khi về: `stack += chip còn lại`, `buyIn += tổng đã mang (cả top-up)`. Kết quả: thắng thua Cash cộng/trừ đúng bằng lãi/lỗ ở bàn bạn bè. Biểu đồ và bb/100 của phiên Cash không đưa kết quả bạn bè vào, chỉ dòng "bb" trong bảng người chơi.
- **Top-up**: người mang chip Cash hết chip thì bấm Top-up một lần mua mới bằng độ sâu bàn Cash (100/200bb; bàn 50bb thì top-up 200BB), tính như mua thêm trong Cash; không có top-up tự động cho họ. Người chơi ảo vẫn 200BB như cũ.
- **Server** (`PvpTable`, `Room`, `protocol`): `hello.buyIn` và `topup.amount` mới, hợp lệ trong [100BB, 5000BB] số nguyên, sai thì `badBuyIn`/`cannotTopup`. Mỗi người có `invested` (tổng chip mua vào) và `net = stack - invested` (`PublicSeat.invested` mới); snapshot cũ không có `invested` thì suy ra từ `buyIns × 200BB`. Chip vẫn bảo toàn (`totalBoughtIn = chip trên bàn + forfeited`).
- **Client**: `src/net/wallet.ts` giữ bản ghi `gtoft.v1.pvpwallet` {phòng, đã mang, stack cuối thấy được}. Chip lấy khỏi Cash khi server chào (`welcome`, vào mới), cộng về khi phiên kết thúc; lần mở app sau, nếu tab không còn token phòng thì trả về stack cuối đã thấy (chip đã cược giữa ván tính là mất). Tab khác chiếm ghế (`replaced`) thì không trả.
- **Cash khi chip đang ở bạn bè**: không tạo được phiên Cash mới (nút bị khoá kèm lời nhắc) để chip có chỗ về; nếu chip về lúc ván Cash đang chạy thì vào `CashTable.inbox` và cộng khi hết ván.
- **Giới hạn đã biết**: server không kiểm chứng được số chip mang vào (không có tài khoản), chỉ kiểm khoảng hợp lệ; đủ cho nhóm bạn bè, không chống gian lận. Hai thiết bị dùng hai ví riêng (localStorage). Chưa thử trên Android thật.
- Thử bằng Chrome headless: mang 60bb, chơi, rời → Cash khớp từng chip; không mang → Cash không đổi; đóng tab giữa chừng → mở lại chip về; hết chip → top-up → rời, net Cash đúng. 162 test pass (thêm `tests/pvpWallet.test.ts`, 19 test); khoảng 100–5000BB, dưới 100BB về 200BB khởi đầu chốt theo yêu cầu 5/12. `gto-trainer.html` và `gto-trainer-pwa/` đã build lại.

## Nhánh `pvp-exploit-trainer` (từ `pvp`, 5/12/2026): trainer khai thác postflop (S6)
- Yêu cầu của user: luyện thêm chiến thuật khai thác thay vì 100% GTO (khi nào bluff, khi nào nit). Chốt: khai thác postflop có EV, chỉ Cash, cách chấm chọn trong ⚙.
- **Node-lock + best response** trong `postflopSolver.ts`: `exploit(path, lockP, profile, combos)` khoá chiến lược của bot ở mọi node của nó (chiến lược trung bình của solver bẻ theo kiểu bot, đúng luật `bendFreqs` trong `src/bot/profileBend.ts`, cũng là luật `profilePostflop` mà bot dùng ngoài bàn), range của bot dọc đường đi theo chiến lược đã khoá, bạn chơi best response ở mọi bước sau. Trả về EV từng nước của bạn, cách bot trả lời từng nước (tỉ lệ fold/call/raise, khoá và GTO), range bot tại node (khoá và GTO). Nút chance chỉ lấy 16 lá river (lời giải turn) / 24 lá turn (lời giải flop) cho nhanh: ~0,2 giây mỗi lần hỏi (Node). `reaches(path, lock)` cũng nhận khoá. Worker: tin `pf-exploit`; client `pfExploit`.
- **HandModel**: `exploitTarget()` (Cash, bạn và một bot không phải GTO còn 2 người, ⚙ Khai thác bot ≠ Tắt), `exploitFor(seat, advice)`. Khi có mục tiêu khai thác và Solver flop = Tự động, flop được **giải lúc chơi** thay vì dùng dữ liệu giải trước (dữ liệu theo nhóm tay không có cây để khoá), chờ ~3 giây. River giải lại dùng range thật của bot (reach đã khoá) thay vì range GTO.
- **Trainer**: `gradeDecision(..., basis)`; ⚙ "Khai thác bot (Cash)": *Tính và chấm theo khai thác* (mặc định) / *Tính nhưng chấm theo GTO* / *Tắt*. Chấm theo khai thác dùng EV trước bot (postflop: best response; preflop: node-lock cả bàn như cũ); spot không có EV khai thác vẫn chấm GTO. Bảng giải thích có thêm cột **Khai thác**; nhóm thống kê mới "Cash khai thác: preflop/flop/turn/river". Equity trong giải thích lấy theo range của bot tại đúng node.
- **Bài học khai thác** (`src/trainer/exploitLesson.ts`): từ các con số trên sinh một đoạn giải thích: Bluff nhiều hơn, Bỏ bluff (kèm tỉ lệ fold cần để bluff hoà vốn), Bet để ăn pot ngay, Value bet mỏng / Bet lấy giá trị đừng slowplay, Bet size lớn/nhỏ hơn, Bluff size, Check để bẫy, Check lấy tiền ở vòng sau, Bớt value mỏng, Bắt bluff rộng hơn, Nit lại: fold, Raise bluff, Raise lấy giá trị, Call đừng raise, hoặc "Nước GTO cũng là nước khai thác". Hiện trong gợi ý và trong phần chấm. FAQ thêm câu "Vì sao nước GTO lại bị chấm sai khi gặp bot?".
- Kiểm tra: `tests/exploit.test.ts` (luật bẻ giống bot; khoá bot GTO thì best response ≈ GTO; trước Station/Nit/Maniac best response lời hơn chơi GTO; Station fold ít hơn, Nit fold nhiều hơn, Maniac bet nhiều hơn sau check; trước Station bluff mất EV, tay mạnh thêm EV; tốc độ), `tests/exploitTrainer.test.ts` (HandModel trước Station có EV khai thác ở flop/turn/river, tắt thì dùng dữ liệu giải trước, chấm theo khai thác/GTO, bài học, lưu lịch sử). 180 test pass.
- Mẫu 10 ván mỗi kiểu bot (mô hình): EV khai thác hơn nước GTO trung bình ~10bb mỗi quyết định trước Station (chủ yếu bỏ bluff, value bet lớn vì Station call cả all-in quá rộng), ~1,4bb trước Nit (bluff/raise bluff), ~1,8bb trước Maniac (đa số spot nước GTO đã là nước tốt nhất; bắt bluff, bỏ bluff). Thử trong Chrome headless: gợi ý và phần chấm hiện đúng ở flop, turn, river (flop giải lúc chơi ~245 vòng lặp, lệch ~2% pot).
- Giới hạn: chỉ pot 2 người ở Cash; bot thật còn "snap" nước có EV vượt trội trước khi bẻ theo kiểu, khoá trong solver bẻ chiến lược trung bình nên lệch chút; trong lời giải flop turn chỉ 1 size và river không cược, nên EV khai thác ở flop thô hơn; bot chưa tự dùng best response (vẫn là GTO bẻ theo kiểu). Chưa thử trên Android thật.

## Giới hạn đã biết
- Preflop (cả hai chế độ) là mô hình đơn giản hoá: mỗi lần một người phản ứng, chưa có overcall, squeeze, cold 4bet; một size mỗi bước.
- Postflop: trong lời giải flop, turn chỉ có 1 size và river không cược (tính theo equity), nên tay mạnh có xu hướng dồn tiền sớm hơn thực tế: BTN (sau khi BB check) overbet 125% ở flop khá nhiều: 15–26% trên các flop mẫu đã xem, 26% trên A-K-7 rainbow. Chênh EV giữa các size thường chỉ 1–2% pot. Đã thử thêm một vòng cược river "mù" (trước lá river): chậm gấp ~3 lần mà không bớt overbet rõ, nên chưa dùng.
- Dữ liệu flop A theo nhóm tay, không theo từng combo; flop thật dùng flop mẫu gần nhất (29 flop), nên EV chấm ở spot A là ước lượng của nhóm. Chỉ có cash 100bb; giải đấu và stack khác dùng giải lúc chơi (B), chờ ~3 giây mỗi flop và hội tụ kém hơn (4–5% pot ở pot mở đơn với cây đầy đủ).
- Cây đầy đủ ở turn hội tụ kém hơn cây gọn trong cùng thời gian (~3–4% pot so với ~1%); river trong lời giải turn chỉ có 1 size (được giải lại khi tới river). Raise sau raise chỉ có all-in. Size lạ quy về size gần nhất. Tốc độ trên điện thoại chưa đo thực tế (xem số đo trong ⚙).
- Khai thác postflop (nhánh `pvp-exploit-trainer`) chỉ có ở pot 2 người Cash; pot nhiều người vẫn là gợi ý theo quy tắc.
- Bot trong tab Luyện cầm bài ngẫu nhiên nên không lật bài sau khi trả lời.
- Dữ liệu chỉ nằm trong trình duyệt của từng máy (bản PWA và bản 1 file tách riêng), chưa có xuất/nhập.
- Màn 360px rất chật: khi SB, BB và bạn cùng có cược, chip của SB và của bạn có thể chạm nhau.
