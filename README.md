# FB Video & Reel Auto Downloader (Chrome MV3)

Extension Chrome tự động bắt link và tải video / Reels trên Facebook (`facebook.com/reel/...`, `facebook.com/watch...`, `facebook.com/.../videos/...`).

## Cơ chế bắt link 3 lớp

1. **Hook `fetch` / `XMLHttpRequest` (`inject.js` ở `MAIN` world):** Bắt trực tiếp JSON response GraphQL khi Facebook tải Reel hoặc cuộn feed SPA, trích xuất các trường progressive có đủ cả hình và tiếng (`browser_native_hd_url`, `browser_native_sd_url`, `playable_url_quality_hd`, `playable_url`).
2. **Quét `<script>` trong DOM (`content.js` + `parser.js`):** Bắt dữ liệu được nhúng sẵn khi mở trực tiếp link (ví dụ `https://www.facebook.com/reel/1113110061688592`), tự động theo dõi điều hướng SPA.
3. **Fallback qua `chrome.webRequest` (`background.js`):** Bắt request `.mp4` tới `*.fbcdn.net/*`, tự động bỏ tham số `bytestart`/`byteend` và lọc bỏ luồng audio-only để cung cấp link dự phòng nếu không có payload progressive.

## Hướng dẫn cài đặt vào Chrome

1. Mở Chrome và truy cập `chrome://extensions/`.
2. Bật công tắc **Developer mode** (Chế độ dành cho nhà phát triển) ở góc trên bên phải.
3. Nhấn **Load unpacked** (Tải tiện ích đã giải nén) và chọn thư mục `fb-video-auto-downloader`.
4. Ghim icon extension lên thanh công cụ để xem danh sách video bắt được trên tab hiện tại.

## Lưu ý để "Tự động tải" hoạt động mượt không hỏi hộp thoại Save As

- Trong phần cài đặt Chrome (`chrome://settings/downloads`), tắt tùy chọn **"Ask where to save each file before downloading"** (Hỏi vị trí lưu từng tệp trước khi tải xuống).
- Khi mở một trang Reel/Video (`/reel/`, `/watch`, `/videos/`), nếu bật **Tự động tải**, extension sẽ tự tải bản HD (hoặc SD nếu không có HD) vào thư mục `Downloads/FB-Videos/fb_<id>_<quality>.mp4` và lưu lịch sử để tránh tải trùng lặp cùng một video.
- Nút nổi nhỏ ở góc dưới bên phải màn hình Facebook cho phép xem nhanh trạng thái, bấm **Tải ngay**, hoặc bật/tắt **Auto** ngay trên trang.
