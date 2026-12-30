# Zagi Call Transcriber (`tinyasr`) — v1.1.0

Ứng dụng (plugin) cho **Zagi 4** chuyển file ghi âm cuộc gọi & tin nhắn thoại (`.webm`, `.wav`, `.m4a`, `.mp3`, `.ogg`, `.opus`, `.flac`, `.aac`) thành văn bản **100% cục bộ** bằng [`dkaraush/tinyasr`](https://github.com/dkaraush/tinyasr) (model Tiếng Việt `vi.tzf` ~39 MB, **0 token AI cho âm thanh**).

## Tính năng v1.1.0 (Giai đoạn 1 + Giai đoạn 2)
- **Chép lời cục bộ siêu nhanh (`bin/tinyasr-cli`, Rust native `1,0 MB`):** không tốn token audio.
- **Tổng hợp AI 5 mục** từ text (tiết kiệm >95% token); chưa nhập API key vẫn tạo sẵn prompt copy.
- **Lưu Ghi chú CRM 1-click** (`saveCrmNote` → `createCrmNote`, tự giới hạn ≤ 9.900 ký tự).
- **Tạo Task ERP 1-click** (`createErpTask` → `createErpTask`, tự tách tiêu đề từ tóm tắt AI & gắn `defaultErpProjectId`).
- **Node Workflow mới:** **`call-transcriber.audioToText`** nhận `filePath`, `lang`, `summarize`, `customPrompt` → xuất `{ text, segments, durationSec, elapsedSec, realtimeFactor, transcriptTokens, summary }`.
- **Kiểm thử tự động (`/testing-patterns`):** chạy `npm test` (unit + integration + manifest validation).
