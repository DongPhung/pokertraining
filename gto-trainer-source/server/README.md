# Server phòng PvP (chế độ "Chơi với bạn")

Một phòng = một bàn 8 ghế. Server là bên quyết định duy nhất: bộ bài, luật và đồng hồ chạy trên server, mỗi người chỉ nhận bài của mình. Không có database: phòng chỉ sống khi còn người, đóng sau 5 phút không ai kết nối.

Có hai cách chạy, cùng một giao thức và cùng một lõi phòng (`src/pvp/room.ts`, `src/pvp/table.ts`):

| Cách chạy | Thư mục | Khi nào dùng |
| --- | --- | --- |
| Node + `ws` | `server/node/` | Chạy trên máy của bạn (kèm Cloudflare Quick Tunnel), Render, Koyeb |
| Cloudflare Workers + Durable Objects | `server/cf/` | Bản chính cho buổi chơi thật (gói Free) |

Giao thức: `src/pvp/protocol.ts`. Đường dẫn giống nhau ở cả hai bản:

- `POST /api/rooms` → `{ code }`: tạo phòng (mã 6 ký tự)
- `GET /api/rooms/:code` → `{ exists, players, full }`
- `GET /ws/:code` → WebSocket vào phòng
- `GET /health` → `ok`

## Chạy trên máy (Node)

```bash
cd gto-trainer-source
npm install
npm run server          # http://localhost:8787 — phục vụ luôn dist/ nếu đã npm run build
```

Cho bạn bè vào qua internet mà không cần tài khoản (máy phải bật suốt buổi, link đổi mỗi lần chạy):

```bash
cloudflared tunnel --url http://localhost:8787
```

## Render / Koyeb (Node, miễn phí, server ngủ khi rảnh)

- Root directory: `gto-trainer-source`
- Build command: `npm install`
- Start command: `npm run server` (đọc biến `PORT` do nền tảng cấp)
- Node ≥ 20.

Server free có thể ngủ hoặc khởi động lại; khi đó mọi phòng đang mở bị mất.

## Cloudflare Workers + Durable Objects

```bash
cd gto-trainer-source/server/cf
npm install
npm run dev             # chạy thử trên máy: http://localhost:8787
npx wrangler login      # một lần, bằng tài khoản Cloudflare của bạn
npm run deploy          # ra địa chỉ https://poker-pvp.<tên-tài-khoản>.workers.dev
```

Hoặc không cần dòng lệnh — nối GitHub ngay trên trang Cloudflare (Workers Builds, đang dùng từ 28/11/2026):

1. Workers & Pages → Create application → Import a repository → chọn `dongphung/pokertraining`.
2. Project name `poker-pvp` (phải trùng `name` trong `wrangler.toml`), Root directory `gto-trainer-source/server/cf`, Build command để trống, Deploy command `npx wrangler deploy`.
3. Sau khi tạo: Settings → Build → Branch control → Production branch = `pvp`.
4. Mỗi lần push lên `pvp`, Cloudflare tự build và deploy. Kiểm tra: `https://poker-pvp.<tên-tài-khoản>.workers.dev/health` trả về `ok`.

Worker phục vụ luôn bản PWA đã build trong repo (`gto-trainer-pwa/`, khai báo `[assets]` trong `wrangler.toml`), nên `https://poker-pvp.<tên-tài-khoản>.workers.dev` vừa là app vừa là server: gửi link đó (hoặc link mời `?room=…`) là bạn bè vào chơi được. Nhớ build lại và commit `gto-trainer-pwa/` khi đổi giao diện.

Durable Object lưu trạng thái phòng vào storage riêng của nó sau mỗi sự kiện (vì object có thể ngủ giữa hai tin nhắn) và xoá sạch bằng `deleteAll()` khi phòng đóng.

## Thử app với server trên máy

App mặc định dùng server Cloudflare (`https://poker-pvp.dolphung0708.workers.dev`). Muốn dùng server khác, thêm `?server=` vào địa chỉ (nhớ cho cả tab):

```bash
npm run build && npm run server
# mở http://localhost:8787/?server=http://localhost:8787 rồi vào tab "Bạn bè"
```

Link mời bạn bè có dạng `…/?room=ABC123` (thêm `&server=…` nếu không dùng server mặc định). Thêm `&debug=1` để test tự động truy cập client qua `window.__pvp`.

## Kiểm tra bằng bot

```bash
npm run server:fast                              # Node, nghỉ 30 ms giữa các ván
npm run bots -- http://localhost:8787 500        # 8 bot chơi 500 ván
# hoặc bản Cloudflare: (cd server/cf && npm run dev:fast) rồi chạy bots với cổng đó
```

Bot kiểm tra: không ai thấy bài người khác (trừ bài đã lật), tổng chip khớp giữa các ván, người thứ 9 bị từ chối (`roomFull`), người rớt mạng giữa ván nối lại đúng ghế, mỗi người nhận đủ lịch sử ván.

Kết quả ngày 28/11/2026: Node 501 ván / 40 giây, Cloudflare (`wrangler dev`) 501 ván / 93 giây, không lỗi.

(Các "bot" ở đây là client giả lập chạy ngoài server để thử tải. Bot mà chủ phòng thêm vào bàn là chuyện khác: chạy ngay trong phòng trên server (`src/pvp/bots.ts`), lệnh `{"t":"host","cmd":"addBot","seat"?:n}`. Ở chế độ nhanh (`PVP_FAST=1` / `FAST=1`) bot nghĩ 20–40 ms thay vì 0,7–1,8 giây.)
