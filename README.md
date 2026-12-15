# Album Photo Studio - Chia sẻ Album ảnh từ Google Drive

> Tạo album ảnh đẹp mắt từ link Google Drive. Chia sẻ cho khách hàng lọc và chọn ảnh dễ dàng.

**Phiên bản hiện tại: v2.0.0** | [Xem Changelog](#changelog)

## Tính năng

- 🔗 Tạo album từ link Google Drive folder
- 🌐 Trang chủ giới thiệu tối đa 5 album không có mật khẩu và chưa hết hạn, mới tạo gần đây nhất; ảnh giới thiệu tự chuyển giữa các ảnh bìa truy cập được. Đặt mật khẩu nếu không muốn album xuất hiện tại đây; ảnh bìa cần có quyền xem công khai trên Google Drive
- 🖼️ Gallery responsive với các chế độ lưới, ảnh lớn, tự nhiên và trình chiếu; lightbox hỗ trợ bàn phím và vuốt
- ⚡ Trình chiếu cập nhật ảnh hiện tại thay vì dựng lại toàn bộ, tự tạm dừng khi tab bị ẩn
- ✅ Chế độ lọc/chọn ảnh cho khách hàng
- 📩 Khách gửi danh sách ảnh đã chọn; chủ album xem từng danh sách và mở ảnh gốc trên Google Drive trong trang quản lý
- 📥 Tải ảnh đã chọn dưới dạng ZIP
- 🔒 Bảo mật album bằng mật khẩu
- ⏰ Cài đặt thời hạn album
- 📱 Tương thích mọi thiết bị
- 👤 Hệ thống tài khoản (đăng ký / đăng nhập)
- 🔐 Đăng nhập Google OAuth 2.0
- 🔑 Quên mật khẩu qua OTP email
- 👑 Quản lý thành viên & album (Admin)
- ⚙️ Cấu hình SMTP email (Admin)
- 🔝 Nút scroll-to-top trên tất cả trang

## Tech Stack

- **Backend:** Node.js, Express 5
- **Database:** SQLite (local) / PostgreSQL (production)
- **Frontend:** Vanilla HTML/CSS/JS
- **API:** Google Drive API v3
- **Auth:** JWT + Google OAuth 2.0
- **Email:** Nodemailer (SMTP)
- **Deploy:** Vercel (serverless) / Render (container)

Toàn bộ giao diện dùng Be Vietnam Pro từ Google Fonts; khi không tải được phông, trình duyệt dùng phông dự phòng.

Mỗi trình duyệt lưu lựa chọn riêng trên thiết bị. Khách nhập tên và bấm **Gửi ảnh đã chọn**; nếu thay đổi lựa chọn, cần gửi lại. Chủ album đăng nhập, vào **Quản lý → Ảnh khách chọn** để duyệt từng khách và xem ảnh theo trang, xuất tên ảnh ra file TXT hoặc tải ảnh gốc của từng khách thành ZIP. Ảnh xem trước cần quyền truy cập Google Drive tương ứng; tải ZIP cần các file có thể tải công khai từ Drive. Nếu Drive từ chối hoặc yêu cầu xác nhận tải file lớn, thao tác tải ZIP sẽ báo lỗi. Xóa dữ liệu trình duyệt sẽ tạo danh tính lựa chọn mới.

Chuông thông báo trong ứng dụng hiển thị các danh sách chưa đọc theo album và cập nhật khoảng mỗi phút khi trang đang mở. Mở mục ảnh khách chọn sẽ đánh dấu các danh sách của album là đã đọc; khi khách gửi lại, thông báo mới sẽ xuất hiện.

## Cài đặt Local

```bash
npm install
cp .env.example .env
# Cấu hình các biến môi trường trong .env
npm run dev
```

Truy cập: http://localhost:3000

Kiểm tra hồi quy hiệu năng phía server: `node --test tests/performance.test.js`.

## Biến môi trường

| Biến | Mô tả |
|------|--------|
| `PORT` | Port server (mặc định: 3000) |
| `GOOGLE_API_KEY` | Google Drive API key |
| `DATABASE_URL` | PostgreSQL connection string |
| `JWT_SECRET` | Secret key cho JWT token |
| `GOOGLE_CLIENT_ID` | Google OAuth Client ID |
| `GOOGLE_CLIENT_SECRET` | Google OAuth Client Secret |
| `GOOGLE_CALLBACK_URL` | Google OAuth callback URL |

## Cấu trúc dự án

```
albumonline/
├── public/              # Frontend tĩnh
│   ├── css/
│   │   ├── style.css    # CSS chính
│   │   ├── album.css    # Giao diện trang xem album
│   │   ├── manage.css   # Giao diện danh sách album
│   │   ├── admin-albums.css # Giao diện album trong trang quản trị
│   │   ├── ui.css       # Nút bấm và biểu tượng dùng chung
│   │   ├── icons.svg    # Bộ biểu tượng SVG
│   │   ├── favicon.svg  # Biểu tượng website
│   │   └── admin.css    # CSS cho trang admin/manage
│   ├── js/
│   │   └── utils.js     # Shared utilities (API, auth, navbar, toast...)
│   ├── index.html       # Trang chủ
│   ├── album.html       # Xem album
│   ├── create.html      # Tạo album mới
│   ├── manage.html      # Quản lý album
│   ├── login.html       # Đăng nhập
│   ├── register.html    # Đăng ký
│   ├── account.html     # Quản lý tài khoản
│   ├── forgot-password.html  # Quên mật khẩu
│   ├── admin-users.html      # Quản lý thành viên
│   └── admin-settings.html   # Cấu hình hệ thống
├── routes/              # API routes
│   ├── auth.js          # Auth endpoints
│   └── albums.js        # Album endpoints
├── api/                 # Serverless API handlers
├── db/                  # Database config
├── services/            # Business logic
├── scripts/             # CLI scripts
├── server.js            # Express server
├── render.yaml          # Render deployment config
└── vercel.json          # Vercel deployment config
```

## Cấp quyền Admin

1. **Local**: `node scripts/set-admin-local.js <email_hoặc_username>`
2. **Production**: Truy cập `/api/set-admin` (cần cấu hình email trong `api/set-admin.js`)

## Deploy

### Vercel
1. Push code lên GitHub
2. Import project trên [Vercel](https://vercel.com)
3. Cấu hình biến môi trường
4. Deploy tự động

### Render
1. Push code lên GitHub
2. New → Blueprint → Chọn repo GitHub
3. Render sẽ tạo web service + PostgreSQL từ `render.yaml`
4. Thêm biến môi trường trong Dashboard

---

## Changelog

### v2.0.0 (2026-03-27)
**Tối ưu code & refactor**
- ♻️ Tách navbar toggle JS ra `utils.js` — loại bỏ trùng lặp trong 10 trang HTML
- ♻️ Tách inline CSS ra `admin.css` — gom ~850 dòng CSS từ 4 trang vào 1 file chung
- ♻️ Gộp hàm `escapeHtml` trùng lặp vào `utils.js`
- 🗑️ Xóa `avatar.png` (1.6MB) — thay bằng CSS placeholder
- 🗑️ Xóa `og-image.svg` — không sử dụng
- 📝 Cập nhật README.md với thông tin phiên bản, cấu trúc dự án, và changelog

### v1.3.0 (2026-03-27)
- 🔝 Thêm nút scroll-to-top trên tất cả trang
- 🔒 Bảo vệ tài khoản super admin khỏi bị xóa/sửa role
- 🔒 Bảo vệ tài khoản guest khỏi bị xóa
- 🔐 Tự động đăng xuất khi đóng trình duyệt

### v1.2.0 (2026-03-24)
- 🔑 Tính năng quên mật khẩu qua OTP email
- ⚙️ Trang cấu hình SMTP cho admin
- ✏️ Chỉnh sửa album (tiêu đề, mật khẩu, hạn sử dụng) từ trang quản lý
- 📄 Phân trang (30/trang) cho quản lý album và thành viên

### v1.1.0 (2026-03-24)
- 👑 Trang quản lý thành viên cho Admin (xem, sửa, xóa user)
- ✏️ Admin có thể chỉnh sửa/xóa album của bất kỳ user nào

### v1.0.0 (2026-03-23)
- 🚀 Ra mắt phiên bản đầu tiên
- 🔗 Tạo album từ Google Drive folder
- 🖼️ Gallery responsive với lightbox
- ✅ Chế độ lọc/chọn ảnh cho khách hàng
- 📥 Tải ảnh đã chọn (ZIP)
- 🔒 Bảo mật album bằng mật khẩu & thời hạn
- 👤 Đăng ký / đăng nhập
- 🔐 Google OAuth 2.0
