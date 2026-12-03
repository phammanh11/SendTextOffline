# SendTextOffline

> **Gửi văn bản UTF-8 (tiếng Việt có dấu, code, xuống dòng, emoji) từ điện thoại sang Laptop Windows hoàn toàn không cần Wi-Fi, không cần LAN, không cần Internet và không cần ghép đôi (Pair) Bluetooth trước.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Dependencies](https://img.shields.io/badge/Dependencies-Zero-brightgreen.svg)](#)
[![Platform](https://img.shields.io/badge/Receiver-Windows%2010%2F11%20Native%20BLE-0078D6.svg)](#)
[![Clients](https://img.shields.io/badge/Sender-iOS%20(Bluefy)%20%7C%20Android%20(Chrome)-16A34A.svg)](#)

**SendTextOffline** truyền dữ liệu trực tiếp qua **Bluetooth Low Energy (BLE)** giữa:
- **Laptop Windows (Receiver):** Tắt hoàn toàn Wi-Fi / rút dây LAN, chỉ cần bật Bluetooth. Chạy 100% offline, **0 thư viện cần cài đặt (`npm install` không cần thiết)**.
- **Điện thoại (Sender):** Dùng 4G/5G bình thường để tra cứu, copy văn bản rồi mở trang Web Sender bằng **Bluefy** (iPhone) hoặc **Google Chrome** (Android) để bắn thẳng sang Laptop trong chưa tới 1 giây.

---

## Tính năng nổi bật

- **Zero External Dependencies:** Không cần `npm install`, không cần `pip install`, không cần cài Windows SDK hay .NET SDK. Receiver tự biên dịch Native C# WinRT BLE Engine (`receiver/BleGattServer.cs`) bằng `csc.exe` tích hợp sẵn trên mọi máy Windows 10/11 (< 1 giây ở lần chạy đầu).
- **Không cần ghép đôi (Pair) Bluetooth trước:** Chỉ cần bật công tắc Bluetooth trên cả 2 máy — không cần vào Cài đặt Windows/Điện thoại để ghép đôi hay nhập mã PIN.
- **Chuẩn UTF-8 tiếng Việt 100% & Văn bản dài đến 256 KB:** Tự động chia mảnh và ghép gói nhị phân, bảo toàn nguyên vẹn dấu tiếng Việt, ký tự đặc biệt, thụt lề code và emoji.
- **Xác thực toàn vẹn 2 chiều (CRC32 ACK/NACK) & Auto-Retry:** Laptop kiểm tra mã `CRC32` (IEEE 802.3) trên toàn bộ nội dung rồi gửi xác nhận `ACK_OK` / `NACK` ngược về điện thoại qua BLE Notify; tự động gửi lại khi có nhiễu sóng.
- **Adaptive MTU (`160B → 80B → 20B`):** Tự động hạ kích thước gói BLE nếu thiết bị hoặc phiên bản trình duyệt giới hạn MTU thấp.
- **Theo dõi trạng thái kết nối chính xác (`HELLO / BYE + Heartbeat`):** Phát hiện ngắt kết nối tức thì ngay cả khi Windows vẫn giữ liên kết Bluetooth hệ điều hành với điện thoại, đồng thời tự động dọn phiên sau 10 giây nếu đóng app đột ngột.
- **Lọc tên Laptop thông minh + Quét tất cả BLE:** Tự động lưu tên máy tính sau lần kết nối đầu để ẩn toàn bộ thiết bị BLE lạ xung quanh, kèm tùy chọn *Quét tất cả* khi kết nối máy mới.
- **Tiện ích thực chiến trên Laptop:** Tự động Copy vào Clipboard Windows chuẩn UTF-8 (`Ctrl + V` dán ngay), âm báo *ping* nhẹ 100% offline (Web Audio API), tải về `.txt`, tìm kiếm lịch sử, xác nhận 2 chạm khi xóa hết, hỗ trợ Dark/Light mode.

---

## Yêu cầu hệ thống

### Laptop nhận (Windows)
- Windows 10 (1803+) hoặc Windows 11 có card Bluetooth hỗ trợ **BLE Peripheral Role** *(hầu hết laptop từ 2018 trở lại đây đều hỗ trợ)*.
- [Node.js](https://nodejs.org) phiên bản `v18+` (không cần cài thêm bất kỳ gói npm nào).

### Điện thoại gửi
- **iPhone (iOS):** Tải miễn phí trình duyệt **[Bluefy – Web BLE Browser](https://apps.apple.com/app/bluefy-web-ble-browser/id1492822055)** trên App Store *(do Safari/Chrome trên iOS bị Apple khóa API Web Bluetooth)*.
- **Android:** Dùng thẳng **Google Chrome** hoặc **Microsoft Edge** có sẵn (không cần cài thêm ứng dụng).

---

## Hướng dẫn sử dụng nhanh

### Bước 1: Khởi động Laptop Receiver (100% Offline)
1. Clone hoặc tải mã nguồn dự án về máy tính.
2. Bật **Bluetooth** trên Windows *(bạn có thể tắt Wi-Fi và rút dây LAN thoải mái)*.
3. Nhấp đúp vào file **`Start-Receiver.bat`** (hoặc chạy `npm start` trong Terminal).
4. Trình duyệt tự động mở `http://127.0.0.1:4789` ngay khi server sẵn sàng — thấy nhãn xanh **"BLE Sẵn sàng nhận"** và tên máy tính của bạn là xong.

### Bước 2: Mở Web Sender trên điện thoại
Bạn có thể dùng bản demo đã deploy sẵn tại **`https://sendtextoffline.pages.dev`** (hoặc tự deploy thư mục repo của riêng bạn theo hướng dẫn bên dưới):
- **Trên iPhone:** Mở link bằng ứng dụng **Bluefy** *(lần đầu mở nhớ bấm Cho phép quyền Bluetooth)*.
- **Trên Android:** Mở link bằng **Google Chrome** *(Android 11 trở xuống cần bật thêm Vị trí / Location; Android 12+ chỉ cần cấp quyền "Thiết bị ở gần")*.

### Bước 3: Kết nối và gửi Text
1. Nhập tên Laptop hiển thị trên màn hình Receiver vào ô **"Lọc tên Laptop"** (hoặc tích *"Quét tất cả thiết bị BLE"* nếu chưa nhớ tên — app sẽ tự nhớ tên máy cho các lần sau).
2. Nhấn **Kết nối** → chọn tên Laptop của bạn.
3. Dán đoạn văn bản / bài giải / code vào ô nhập → nhấn **Gửi sang Laptop** (hoặc `Ctrl + Enter`).
4. Laptop sẽ phát tiếng *ping*, hiển thị văn bản kèm dấu **CRC32 OK** và **tự động Copy sẵn vào Clipboard** — bạn chỉ việc bấm `Ctrl + V` để dán.

---

## Tự Deploy Web Sender miễn phí (HTTPS)

Web Bluetooth yêu cầu trang Web Sender chạy qua **HTTPS**. Bạn có thể tự deploy miễn phí từ chính repo này trong 1 phút:

- **Cloudflare Pages (Khuyên dùng):** Kết nối repo GitHub → để trống Build command và Build output directory (mặc định gốc repo). File `index.html` ở gốc tự chuyển hướng vào `/sender/`, và file `_headers` chống lỗi lưu cache trên Bluefy.
- **GitHub Pages:** Vào **Settings → Pages** → chọn nhánh `main`, thư mục `/ (root)` → **Save**. Link sẽ có dạng `https://<username>.github.io/SendTextOffline/`.
- **Netlify Drop:** Kéo-thả nguyên thư mục `sender/` vào [app.netlify.com/drop](https://app.netlify.com/drop).

---

## Đặc tả Giao thức BLE (Protocol v1)

| Thành phần | UUID / Giá trị | Ghi chú |
| :--- | :--- | :--- |
| **Service UUID** | `6e400001-b5a3-f393-e0a9-e50e24dcca9e` | Nordic UART compatible |
| **RX Characteristic (Write)** | `6e400002-b5a3-f393-e0a9-e50e24dcca9e` | Điện thoại ghi gói tin sang Laptop (`Plain`) |
| **TX Characteristic (Notify/Read)** | `6e400003-b5a3-f393-e0a9-e50e24dcca9e` | Laptop phản hồi ACK/NACK về điện thoại |

| Loại gói (Byte 0) | Cấu trúc (Big-Endian) | Chức năng |
| :--- | :--- | :--- |
| `0x01` **START** | `[0x01, msgId(2), totalChunks(2), totalBytes(4), crc32(4), flags(1)]` | Khởi tạo phiên gửi & thông số kiểm tra |
| `0x02` **DATA** | `[0x02, msgId(2), seq(2), payload(<=160B)]` | Mảnh dữ liệu UTF-8 |
| `0x03` **END** | `[0x03, msgId(2)]` | Kết thúc & kích hoạt xác thực CRC32 |
| `0x04` **HELLO** | `[0x04, clientId(2)]` | Báo danh khi kết nối & Heartbeat mỗi 4 giây |
| `0x05` **BYE** | `[0x05, clientId(2)]` | Báo ngắt kết nối chủ động |
| `0x10` **ACK_OK** | `[0x10, msgId(2), 0x00]` | Laptop xác nhận nhận đủ & CRC32 khớp |
| `0x11` / `0x12` **NACK** | `[0x11\|0x12, msgId(2), errCode(1)]` | Báo lỗi CRC / thiếu mảnh để Sender tự gửi lại |

---

## Cấu trúc dự án

```text
SendTextOffline/
├── index.html                  # Chuyển hướng tự động vào /sender/ khi deploy
├── _headers                    # Cấu hình chống cache cho Cloudflare Pages / Netlify
├── Start-Receiver.bat          # Nhấp đúp để chạy nhanh Laptop Receiver trên Windows
├── package.json                # Metadata & npm scripts (0 dependencies)
├── LICENSE                     # Giấy phép MIT
├── .gitignore                  # Bỏ qua dữ liệu cá nhân (receiver/data/, receiver/bin/)
├── .gitattributes              # Chuẩn hóa xuống dòng LF / CRLF
├── shared/
│   └── protocol.js             # Module đóng/mở gói BLE, CRC32 & BleFrameAssembler
├── receiver/
│   ├── BleGattServer.cs        # Native C# WinRT BLE GATT Server (tự biên dịch bằng csc.exe)
│   ├── server.js               # Node.js Local HTTP + SSE + History JSON + Clipboard UTF-8
│   └── public/                 # Giao diện Web cục bộ (http://127.0.0.1:4789)
│       ├── index.html
│       ├── styles.css
│       ├── app.js
│       └── favicon.svg
├── sender/                     # Ứng dụng Web BLE độc lập cho iPhone (Bluefy) & Android (Chrome)
│   ├── index.html
│   ├── styles.css
│   ├── app.js
│   ├── manifest.json
│   └── favicon.svg
└── tests/
    └── qa-test-suite.js        # Bộ kiểm thử tự động 15 test cases (Integration + RedTeam + BLE Build)
```

---

## Kiểm thử tự động (QA Suite)

```bash
npm test
# hoặc
node tests/qa-test-suite.js
```

Bộ test xác minh 15 kịch bản: mã hóa/giải mã tiếng Việt + code + emoji, payload 50 KB (> 300 mảnh), đủ 3 tầng Adaptive MTU (`160B`/`80B`/`20B`), gói đến sai thứ tự, phát hiện lật bit CRC32, thiếu mảnh, chống memory leak timeout, biên dịch & khởi chạy thật `BleGattServer.cs`, Presence `HELLO/BYE` & timeout, chống XSS / Path Traversal / Malformed URI / CSRF Origin.

---

## Xử lý sự cố thường gặp

- **Mở trên iPhone thấy thông báo "Trình duyệt chưa hỗ trợ Web Bluetooth":** Bạn đang mở bằng Safari/Chrome iOS. Hãy mở đúng link đó trong ứng dụng **Bluefy – Web BLE Browser**.
- **Bấm Kết nối thấy danh sách trống hoặc quá nhiều mã lạ (`C649B4C6-...`):** Hãy nhập đúng **Tên thiết bị Bluetooth** hiển thị trên giao diện Laptop (ví dụ `DESKTOP-ABC`) vào ô **Lọc tên Laptop** rồi bỏ tích *Quét tất cả thiết bị BLE*.
- **Laptop báo "Card Bluetooth không hỗ trợ chế độ BLE Peripheral":** Một số USB Bluetooth đời cũ không hỗ trợ đóng vai Peripheral; cần dùng card Bluetooth tích hợp trên laptop đời mới hoặc USB Bluetooth 5.0+ có hỗ trợ Peripheral Role.

---

## Giấy phép

Phát hành theo giấy phép [MIT](./LICENSE).
