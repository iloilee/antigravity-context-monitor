# Context Monitor Plugin cho Antigravity

Plugin theo dõi dung lượng context window theo thời gian thực từ `transcript.jsonl` (cả `.gemini/antigravity` và `.gemini/antigravity-ide`), tự động cảnh báo khi sắp đầy và hỗ trợ thao tác nhanh 4 chiến lược xử lý context.

## Tính năng chính

1. **Dashboard trực tiếp (MCP App)**
   - Mở từ nút `+` ở **Side Pane** → **Context Monitor**, hoặc từ **Sidebar** → **Context Monitor**, hoặc yêu cầu agent mở trong chat.
   - Theo dõi `totalContext = input_tokens + cache_read_tokens` chính xác theo từng bước model chạy.
   - Hiển thị song song **Ngưỡng chất lượng** (mặc định 300k tokens, tuỳ chỉnh được 200k / 300k / 400k / Trần cứng model) và **Trần cứng model** (1M / 200k...).
   - Biểu đồ tăng trưởng token theo bước + đánh dấu điểm `/compact` (`CHECKPOINT`).
   - Top các bước / tool call làm tăng context nhiều nhất + kiểm tra chi phí nền từ Plugins/MCP đang bật.

2. **Hook cảnh báo tự động (`PostInvocation`)**
   - Chạy ngầm sau mỗi lượt model, **không tốn thêm token của model** (chỉ hiển thị thông báo `user_markdown` cho người dùng).
   - Chỉ nhắc đúng 1 lần mỗi khi vượt nấc mới (`60%` Lưu ý → `75%` Nên xử lý → `90%` Sắp đầy) và tự reset sau khi `/compact`.

3. **4 chiến lược xử lý khi context sắp đầy**
   - **`/compact`**: Nén hội thoại tại chỗ khi đang làm dở 1 đầu việc.
   - **Tạo Handoff & mở chat mới**: Bấm nút **Tạo Handoff ngay** trên Dashboard (hoặc gọi skill `context-handoff`) để xuất file tóm tắt ngắn gọn và bắt đầu phiên mới sạch sẽ.
   - **Đẩy việc nặng cho Subagent**: Bấm **Nhắc dùng Subagent** để giao việc đọc/tìm kiếm file lớn cho `research` subagent.
   - **Cắt "rác" tốn token**: Soi Top bước ăn token & danh sách MCP/Plugin nền để tắt bớt thành phần không cần thiết.


## Cài đặt trên máy khác

Yêu cầu: **Node.js 18+** và **Git**.

**Windows (PowerShell):**
```powershell
git clone https://github.com/iloilee/antigravity-context-monitor "$env:USERPROFILE\.gemini\config\plugins\context-monitor"
Set-Location "$env:USERPROFILE\.gemini\config\plugins\context-monitor"
npm install --omit=dev
```

**macOS / Linux:**
```bash
git clone https://github.com/iloilee/antigravity-context-monitor ~/.gemini/config/plugins/context-monitor
cd ~/.gemini/config/plugins/context-monitor
npm install --omit=dev
```

## Cập nhật (`git pull`)

```bash
cd ~/.gemini/config/plugins/context-monitor
git pull && npm install --omit=dev
```
