'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_CRM_NOTE_CHARS,
  fileIdOf,
  estimateTokens,
  buildSummaryPrompt,
  buildRefinePrompt,
  parseRefinedSegments,
  formatCrmNoteContent,
  extractTaskDraft,
  formatRecordingDisplayName,
  mergeStereoSegments,
  formatSpeakerTranscript,
  isCallRecordingPath,
  isVoiceMessagePath,
} = require('../backend/helpers');

describe('helpers — unit tests', () => {
  it('should generate deterministic 12-char id from file path', () => {
    // Arrange
    const p = '/tmp/calls/call_123.webm';
    // Act
    const id1 = fileIdOf(p);
    const id2 = fileIdOf(p);
    // Assert
    assert.equal(id1, id2);
    assert.match(id1, /^[a-f0-9]{12}$/);
  });

  it('should estimate 0 tokens for empty text and positive for non-empty text', () => {
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokens('   '), 0);
    assert.ok(estimateTokens('Xin chào anh Kim, em gửi báo giá gối cổ DOCTORLOAN.') > 5);
  });

  it('should build refine prompt and remap refined lines back to original timestamps', () => {
    const prompt = buildRefinePrompt('[00:20] Anh Huu: đẩy lên CloudFare');
    assert.match(prompt.system, /GIỮ NGUYÊN 100% mốc thời gian/);
    assert.match(prompt.user, /CloudFare/);

    const oldSegs = [
      { start: 20.4, end: 25.1, speaker: 'right', speakerLabel: 'Anh Huu', text: 'đẩy lên CloudFare' },
      { start: 34.0, end: 35.2, speaker: 'left', speakerLabel: 'Duong Kim', text: 'vâng' },
    ];
    const refined = '[00:20] Anh Huu: đẩy lên Cloudflare\n[00:34] Duong Kim: Vâng.';
    const mapped = parseRefinedSegments(refined, oldSegs);
    assert.equal(mapped.length, 2);
    assert.equal(mapped[0].start, 20.4);
    assert.equal(mapped[0].speaker, 'right');
    assert.equal(mapped[0].text, 'đẩy lên Cloudflare');
    assert.equal(mapped[1].text, 'Vâng.');
  });

  it('should append custom instruction into summary system prompt when provided', () => {
    const prompt = buildSummaryPrompt('Nội dung cuộc gọi', 'Ưu tiên nêu rõ giá bán.');
    assert.match(prompt.system, /Ưu tiên nêu rõ giá bán\./);
    assert.match(prompt.user, /Nội dung cuộc gọi/);
  });

  it('should format CRM note with summary and transcript', () => {
    const content = formatCrmNoteContent({
      fileName: 'call_99.webm',
      durationSec: 45,
      summary: 'Khách hỏi gối cổ N85.',
      transcript: 'Alo anh cho em hỏi giá gối cổ N85.',
    });
    assert.match(content, /call_99\.webm/);
    assert.match(content, /45s/);
    assert.match(content, /Tổng hợp AI:/);
    assert.match(content, /Transcript \(tinyasr\):/);
  });

  it('should truncate CRM note safely under 10,000 chars', () => {
    const huge = 'a'.repeat(15000);
    const content = formatCrmNoteContent({ fileName: 'long.webm', transcript: huge });
    assert.ok(content.length <= MAX_CRM_NOTE_CHARS);
    assert.match(content, /đã rút gọn/);
  });

  it('should build clean ERP task draft without raw transcript wall or generic heading title', () => {
    const draft = extractTaskDraft({
      fileName: 'Anh_Huu_30_12_2026',
      filePath: '/Users/u/Zagi/media/1/calls/call_55.webm',
      durationSec: 71,
      summary: '1. **Tóm tắt chính**\n- Trao đổi về báo giá gối N85.\n3. **Cam kết & Việc cần làm**\n- **Gửi báo giá gối N85 cho chị Lan**\n- Chốt trước 17h',
      transcript: 'TRANSCRIPT_DAY_DAI_KHONG_DUOC_DUMP_VAO_TASK',
      defaultProjectId: 'proj-123',
      priority: 'high',
      dueDate: '2026-12-31T17:00',
    });
    assert.equal(draft.title, 'Gửi báo giá gối N85 cho chị Lan');
    assert.equal(draft.project_id, 'proj-123');
    assert.equal(draft.priority, 'high');
    assert.equal(typeof draft.due_date, 'number');
    assert.equal(draft.due_date, new Date(2026, 11, 31, 17, 0, 0, 0).getTime());
    assert.match(draft.description, /<h3>/);
    assert.match(draft.description, /Anh_Huu_30_12_2026/);
    assert.match(draft.description, /71s/);
    assert.match(draft.description, /<a href="file:\/\/\/Users\/u\/Zagi\/media\/1\/calls\/call_55\.webm"/);
    assert.match(draft.description, /Full chép lời:/);
    assert.match(draft.description, /background-color:#dcfce7/);
    assert.doesNotMatch(draft.description, /TRANSCRIPT_DAY_DAI_KHONG_DUOC_DUMP_VAO_TASK/);
    assert.doesNotMatch(draft.description, /\*\*/);
  });

  it('should parse new concise summary format with "Nhiệm vụ tiếp theo:"', () => {
    const nowMs = new Date(2026, 11, 30, 20, 0, 0, 0).getTime();
    const summary = [
      'Tóm tắt: Duong Kim gọi cho Đỗ Mạnh Hùng để test ghi âm và AI. Cuộc gọi diễn ra ngắn gọn.',
      'Nhiệm vụ tiếp theo:',
      '- Nhắc Đỗ Mạnh Hùng mở file và trả lời câu hỏi trước 10h',
      '- Kiểm tra chất lượng bản chép lời',
      'Mốc thời gian: Sáng mai 10:00',
    ].join('\n');
    const draft = extractTaskDraft({
      fileName: 'Do_Manh_Hung_30_12_2026',
      summary,
      nowMs,
    });
    assert.equal(draft.title, 'Nhắc Đỗ Mạnh Hùng mở file và trả lời câu hỏi trước 10h');
    assert.equal(draft.due_date, new Date(2026, 11, 31, 10, 0, 0, 0).getTime());
  });

  it('should auto-extract due_date as Unix ms when dueDate is omitted, and omit when explicitly empty', () => {
    const nowMs = new Date(2026, 11, 30, 19, 30, 0, 0).getTime();
    const autoDraft = extractTaskDraft({
      fileName: 'call_56.webm',
      summary: '1. Gọi lại cho khách\n4. Mốc thời gian / Lịch hẹn được nhắc tới\n- Sáng mai 9h00',
      nowMs,
    });
    assert.equal(autoDraft.due_date, new Date(2026, 11, 31, 9, 0, 0, 0).getTime());

    const clearedDraft = extractTaskDraft({
      fileName: 'call_56.webm',
      summary: '1. Gọi lại cho khách\n4. Mốc thời gian / Lịch hẹn được nhắc tới\n- Sáng mai 9h00',
      dueDate: '',
      nowMs,
    });
    assert.equal(clearedDraft.due_date, undefined);
  });

  it('should fall back to normal priority and filename title when summary missing', () => {
    const draft = extractTaskDraft({
      fileName: 'voice_1.m4a',
      transcript: 'Alo test',
      priority: 'invalid',
    });
    assert.equal(draft.title, 'Xử lý sau cuộc gọi: voice_1.m4a');
    assert.equal(draft.priority, 'normal');
    assert.equal(draft.project_id, undefined);
  });

  it('should merge and sort stereo segments chronologically with speaker names', () => {
    const merged = mergeStereoSegments(
      [{ start: 4.5, end: 7.0, text: 'Vâng em nghe.' }],
      [{ start: 0.2, end: 4.0, text: 'Alo anh Kim à.' }],
      'Duong Kim',
      'Anh Huu'
    );
    assert.equal(merged.length, 2);
    assert.equal(merged[0].speakerLabel, 'Anh Huu');
    assert.equal(merged[1].speakerLabel, 'Duong Kim');
    const txt = formatSpeakerTranscript(merged, 'Duong Kim', 'Anh Huu');
    assert.match(txt, /^\[00:00\] Anh Huu: Alo anh Kim à\./);
    assert.match(txt, /\[00:04\] Duong Kim: Vâng em nghe\./);
  });

  it('should format recording display name as Ten_zalo_Ngay_thang_nam', () => {
    const ms = new Date(2026, 11, 30, 17, 52, 0).getTime();
    assert.equal(formatRecordingDisplayName('Anh Huu', ms), 'Anh_Huu_30_12_2026');
    assert.equal(formatRecordingDisplayName('A Hữu / VIP', ms), 'A_Hữu_VIP_30_12_2026');
  });

  it('should filter strictly call recordings vs Telegram silent webm stickers', () => {
    assert.equal(isCallRecordingPath('/media/266/calls/call_1_2.webm', 'call_1_2.webm'), true);
    assert.equal(isCallRecordingPath('/media/587/voices/587_-100_421.webm', '587_-100_421.webm'), false);
    assert.equal(isVoiceMessagePath('/media/587/voices/587_-100_421.webm', '587_-100_421.webm'), false);
    assert.equal(isVoiceMessagePath('/media/266/2026-10-15/voice_837.m4a', 'voice_837.m4a'), true);
  });
});
