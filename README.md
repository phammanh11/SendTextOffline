# SendTextOffline — Gửi Text từ iPhone sang Laptop Windows không cần Internet (BLE)

Hệ thống gửi văn bản UTF-8 (hỗ trợ đầy đủ tiếng Việt có dấu, xuống dòng, đoạn code, emoji) từ **iPhone (dùng 4G/5G bình thường)** sang **Laptop Windows (tắt sạch Wi-Fi, không cắm LAN, chỉ bật Bluetooth)** với **0 thư viện cần cài đặt thêm**.

---

## Cấu trúc dự án

- `Start-Receiver.bat` — File khởi chạy nhanh trên Laptop Windows (double-click để mở).
- `receiver/` — Ứng dụng nhận chạy **100% offline** trên Laptop Windows:
  - `server.js` — Local HTTP + SSE + Lưu lịch sử JSON + Auto-Copy vào Windows Clipboard.
  - `ble-gatt-server.ps1` — Windows Native WinRT BLE GATT Server (không cần `npm install` hay `pip install`).
  - `public/` — Giao diện đọc/copy/tìm kiếm lịch sử (`http://127.0.0.1:4789`).
- `sender/` — Trang Web gửi độc lập dành cho iPhone (deploy miễn phí lên Vercel / Netlify / GitHub Pages).
- `shared/protocol.js` — Giao thức phân mảnh gói tin BLE (`START` / `DATA` / `END` + kiểm tra toàn vẹn `CRC32`).
- `tests/qa-test-suite.js` — Bộ kiểm thử tự động toàn trình (Integration + Destructive/RedTeam).

---

## Cách sử dụng

### Bước 1: Chạy Receiver trên Laptop Windows (Không cần mạng)
1. Bật **Bluetooth** trên Windows (`Settings -> Bluetooth & devices -> Bluetooth: On`). Bạn có thể tắt hoàn toàn Wi-Fi và rút dây LAN.
2. Double-click vào file **`Start-Receiver.bat`** (hoặc chạy `node receiver/server.js` trong Terminal).
3. Trình duyệt tự mở `http://127.0.0.1:4789` — khi thấy nhãn xanh **"BLE Sẵn sàng nhận"** là Laptop đã phát sóng Bluetooth.

### Bước 2: Deploy trang Web Gửi (`sender/`) lên Internet (Miễn phí, có HTTPS)
Chỉ cần 1 lần duy nhất:
- **Cách nhanh nhất (Netlify Drop):** Vào [app.netlify.com/drop](https://app.netlify.com/drop) và kéo-thả nguyên thư mục `sender/` vào $\rightarrow$ nhận ngay link `https://xxx.netlify.app`.
- **Hoặc GitHub Pages / Vercel:** Đẩy thư mục `sender/` lên repo và bật Pages/Deploy.

### Bước 3: Gửi Text từ iPhone sang Laptop
1. Trên iPhone (dùng 4G bình thường), tải miễn phí trình duyệt **Bluefy – Web BLE Browser** từ App Store (vì Safari chặn Web Bluetooth).
2. Mở link trang Web Gửi vừa deploy trong **Bluefy** (lưu Bookmark để lần sau mở 1 chạm).
3. Nhấn **Kết nối** $\rightarrow$ chọn tên Laptop của bạn (nếu không thấy, tích vào ô *"Quét tất cả thiết bị BLE"*).
4. Dán đoạn Text tiếng Việt hoặc đoạn code $\rightarrow$ bấm **Gửi sang Laptop**.
5. Văn bản xuất hiện tức thì trên Laptop và **tự động Copy sẵn vào Clipboard** (chỉ cần `Ctrl + V` để dán).

---

## Chạy kiểm thử tự động (QA Suite)

```bash
node tests/qa-test-suite.js
```
