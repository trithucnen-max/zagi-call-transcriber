'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeDueDateMs,
  extractDueDateFromText,
  toDatetimeLocalValue,
  formatDueVi,
} = require('../backend/dueDate');

describe('dueDate — Vietnamese natural deadline parser', () => {
  // Wednesday, 30 Dec 2026 19:30 local time
  const NOW = new Date(2026, 11, 30, 19, 30, 0, 0).getTime();

  it('normalizes Unix ms, Unix s, YYYY-MM-DDTHH:mm, and DD/MM/YYYY to epoch ms', () => {
    assert.equal(normalizeDueDateMs(1760000000000, NOW), 1760000000000);
    assert.equal(normalizeDueDateMs(1760000000, NOW), 1760000000000);
    assert.equal(
      normalizeDueDateMs('2026-12-31T14:30', NOW),
      new Date(2026, 11, 31, 14, 30, 0, 0).getTime()
    );
    assert.equal(
      normalizeDueDateMs('31/12/2026 09:15', NOW),
      new Date(2026, 11, 31, 9, 15, 0, 0).getTime()
    );
    assert.equal(normalizeDueDateMs('', NOW), null);
    assert.equal(normalizeDueDateMs(null, NOW), null);
  });

  it('extracts relative durations like "45 phút nữa" and "2 tiếng nữa"', () => {
    const r1 = extractDueDateFromText('Anh gọi lại sau 45 phút nữa nhé', NOW);
    assert.ok(r1);
    assert.equal(r1.dueAt, NOW + 45 * 60_000);

    const r2 = extractDueDateFromText('Kiểm tra báo giá 2 tiếng nữa', NOW);
    assert.ok(r2);
    assert.equal(r2.dueAt, NOW + 2 * 3600_000);
  });

  it('extracts Vietnamese day words & clock times accurately', () => {
    const r1 = extractDueDateFromText('Sáng mai 8h30 gửi hợp đồng cho khách', NOW);
    assert.ok(r1);
    assert.equal(r1.dueAt, new Date(2026, 11, 31, 8, 30, 0, 0).getTime());

    const r2 = extractDueDateFromText('Tối nay anh trao đổi với anh Nam nhé', NOW);
    assert.ok(r2);
    assert.equal(r2.dueAt, new Date(2026, 11, 30, 20, 0, 0, 0).getTime());

    const r3 = extractDueDateFromText('Chiều thứ 6 15h00 chốt đơn', NOW);
    assert.ok(r3);
    assert.equal(r3.dueAt, new Date(2027, 0, 1, 15, 0, 0, 0).getTime());
  });

  it('prioritizes section 4 of AI summary over earlier mentions', () => {
    const summary = [
      '1. **Tóm tắt chính**',
      '- Khách hỏi giá ngày 30/12',
      '3. **Cam kết & Việc cần làm**',
      '- Gửi báo giá gấp',
      '4. **Mốc thời gian / Lịch hẹn được nhắc tới**',
      '- Ngày mai 10:00 họp chốt phương án',
      '5. **Đánh giá**',
      '- Tiềm năng cao',
    ].join('\n');
    const hit = extractDueDateFromText(summary, NOW);
    assert.ok(hit);
    assert.equal(hit.dueAt, new Date(2026, 11, 31, 10, 0, 0, 0).getTime());
  });

  it('formats timestamps cleanly for datetime-local input and Vietnamese display', () => {
    const ms = new Date(2026, 11, 31, 9, 5, 0, 0).getTime();
    assert.equal(toDatetimeLocalValue(ms), '2026-12-31T09:05');
    assert.equal(formatDueVi(ms), '09:05 31/12/2026');
  });
});
