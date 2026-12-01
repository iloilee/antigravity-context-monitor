---
name: context-handoff
description: Tạo bản tóm tắt Handoff gọn nhẹ để chuyển sang chat mới khi context sắp đầy, đẩy việc đọc/tìm kiếm nặng sang subagent, hoặc kiểm tra nguyên nhân tốn token.
---

# Context Handoff & Token Hygiene

Dùng skill này khi context window sắp đầy (hoặc được kích hoạt từ Context Monitor) để xử lý dứt điểm theo 4 chiến lược thực chiến:

## 1. Tạo Handoff & Mở Chat Mới (Khuyên dùng khi xong 1 mốc hoặc > 75% ngưỡng chất lượng)

Mục tiêu: Gói lại **đúng thông tin cần để tiếp tục** trong ~300–600 từ, không chép lại lịch sử dài.

1. Tạo file `HANDOFF.md` trong thư mục scratch của cuộc hội thoại hiện tại (hoặc `HANDOFF.md` ở root workspace nếu người dùng muốn dùng lại ngay, ưu tiên thư mục artifact/scratch của phiên để tránh rác repo trừ khi được yêu cầu).
2. Cấu trúc `HANDOFF.md` gọn theo 5 mục:
   - **Mục tiêu:** Bài toán & phạm vi đang làm (1–2 câu).
   - **Đã hoàn thành & file liên quan:** Danh sách đường dẫn file đã tạo/sửa + tóm tắt 1 dòng mỗi file.
   - **Quyết định kỹ thuật quan trọng:** Các lựa chọn đã chốt (không giải thích lại từ đầu).
   - **Việc tiếp theo:** 1–3 đầu việc cụ thể cần làm tiếp.
   - **Lệnh kiểm tra:** Lệnh test/build đang chạy được và kết quả gần nhất.
3. Trong câu trả lời cho người dùng, cung cấp thêm một **khối prompt ngắn copy-paste được** trỏ thẳng tới file `HANDOFF.md` đó để người dùng dán vào cuộc hội thoại mới:
   ```text
   Đọc file <đường_dẫn_HANDOFF.md> và tiếp tục thực hiện mục "Việc tiếp theo".
   ```

## 2. Dùng `/compact` (Khi đang làm dở giữa chừng 1 đầu việc)

- Nhắc người dùng gõ `/compact` trực tiếp trong khung chat của Antigravity để nén lịch sử cũ tại chỗ mà vẫn giữ nguyên phiên hiện tại.

## 3. Đẩy việc đọc/tìm kiếm nặng sang Subagent (Khi context > 50%)

- Từ mốc này trở đi, **không** đọc hàng loạt file lớn hay quét rộng codebase trực tiếp trong luồng chat chính.
- Dùng `invoke_subagent` với `TypeName: "research"` (hoặc agent chuyên biệt), giao nhiệm vụ rõ ràng và yêu cầu trả về **chỉ phần kết luận ngắn + đường dẫn/số dòng cần thiết**.

## 4. Cắt "rác" tốn token

- Nếu vừa chạy lệnh hoặc đọc log dài, chỉ tóm tắt nguyên nhân lỗi/kết quả thay vì in lại toàn bộ stdout.
- Gợi ý người dùng mở **Context Monitor** ở Side Pane để xem mục **Top bước tốn context** và **Chi phí nền (MCP & Plugins)**, tắt bớt MCP server/plugin không dùng trong workspace hiện tại.
