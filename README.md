# SendTextOffline v2 — Gửi Text từ iPhone sang Laptop Windows không cần Internet (Native WinRT BLE)

Hệ thống gửi văn bản UTF-8 (hỗ trợ đầy đủ tiếng Việt có dấu, xuống dòng, đoạn code, emoji) từ **iPhone (dùng 4G/5G bình thường)** sang **Laptop Windows (tắt sạch Wi-Fi, không cắm LAN, chỉ bật Bluetooth)** với **0 thư viện cần cài đặt thêm**.

---

## Điểm nổi bật của bản v2

- **Native C# WinRT BLE Engine (`receiver/BleGattServer.cs`):** Tự biên dịch bằng `csc.exe` có sẵn trên Windows 10/11 (< 1 giây, không cần cài SDK hay `npm install`). Xử lý `GattWriteRequestedEventArgs.GetDeferral()` đồng bộ đúng chuẩn WinRT, lắng nghe bật/tắt Bluetooth theo thời gian thực và đếm số iPhone đang kết nối.
- **Xác thực 2 chiều CRC32 (ACK/NACK) & Auto-Retry:** Laptop kiểm tra mã CRC32 toàn bộ văn bản rồi phản hồi `ACK_OK` / `NACK` ngược về iPhone qua kênh Notify; tự động gửi lại nếu nhiễu sóng.
- **Adaptive MTU (160B → 80B → 20B):** Tự động hạ kích thước gói BLE nếu phiên bản iOS/Bluefy giới hạn MTU thấp.
- **Tiện ích thực chiến:** Tự động Copy Clipboard Windows chuẩn UTF-8, âm báo nhẹ khi nhận tin mới (Web Audio API 100% offline), tải về `.txt`, tìm kiếm lịch sử, phím tắt `Ctrl+Enter`, tự xóa ô nhập sau khi gửi.

---

## Cấu trúc dự án

- `index.html` — Chuyển hướng tự động vào `/sender/` khi deploy lên Cloudflare Pages / GitHub Pages.
- `Start-Receiver.bat` — File khởi chạy nhanh trên Laptop Windows (double-click để mở).
- `receiver/` — Ứng dụng nhận chạy **100% offline** trên Laptop Windows:
  - `BleGattServer.cs` — Native Windows WinRT BLE GATT Server (2-way RX Write + TX Notify + Radio monitor).
  - `server.js` — Local HTTP + SSE + Lưu lịch sử JSON + Auto-Copy vào Windows Clipboard.
  - `public/` — Giao diện đọc/copy/tải `.txt`/tìm kiếm lịch sử (`http://127.0.0.1:4789`).
- `sender/` — Trang Web gửi độc lập dành cho iPhone (mở bằng **Bluefy**).
- `shared/protocol.js` — Giao thức phân mảnh gói tin BLE (`START` / `DATA` / `END` / `ACK` + `CRC32`).
- `tests/qa-test-suite.js` — Bộ kiểm thử tự động toàn trình (14 test cases Integration + Destructive + Native BLE Compile/Boot).

---

## Cách sử dụng

### Bước 1: Chạy Receiver trên Laptop Windows (Không cần mạng)
1. Bật **Bluetooth** trên Windows (`Settings -> Bluetooth & devices -> Bluetooth: On`). Bạn có thể tắt hoàn toàn Wi-Fi và rút dây LAN.
2. Double-click vào file **`Start-Receiver.bat`** (hoặc chạy `node receiver/server.js`).
3. Trình duyệt tự mở `http://127.0.0.1:4789` — khi thấy nhãn xanh **"BLE Sẵn sàng nhận"** là Laptop đã phát sóng Bluetooth.

### Bước 2: Gửi Text từ iPhone sang Laptop
1. Trên iPhone (dùng 4G bình thường), tải miễn phí trình duyệt **Bluefy – Web BLE Browser** từ App Store (vì Safari chặn Web Bluetooth).
2. Mở link Web Sender của bạn trong **Bluefy** (VD: `https://sendtextoffline.pages.dev`).
3. Nhấn **Kết nối** → chọn tên Laptop của bạn (nếu không thấy, tích vào ô *"Quét tất cả thiết bị BLE"*).
4. Dán đoạn Text tiếng Việt hoặc đoạn code → bấm **Gửi sang Laptop**.
5. Văn bản xuất hiện tức thì trên Laptop, phát tiếng *ping* báo nhận và **tự động Copy sẵn vào Clipboard** (`Ctrl + V` để dán).

---

## Chạy kiểm thử tự động (QA Suite)

```bash
node tests/qa-test-suite.js
```
