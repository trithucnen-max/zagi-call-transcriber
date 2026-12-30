'use strict';

const crypto = require('node:crypto');
const { stripAccents, normalizeDueDateMs, extractDueDateFromText, toDatetimeLocalValue, formatDueVi } = require('./dueDate');

const MAX_CRM_NOTE_CHARS = 9900;
const MAX_TASK_TITLE_CHARS = 180;

const DEFAULT_SUMMARY_SYSTEM = [
  'Bạn là trợ lý tổng hợp nội dung cuộc gọi cho doanh nghiệp Việt Nam.',
  'Chỉ dựa trên văn bản chép lời (transcript) do người dùng cung cấp — không bịa thêm thông tin.',
  'Trả lời bằng tiếng Việt ngắn gọn, rõ ràng theo đúng 5 mục:',
  '1. **Tóm tắt chính** (3–5 gạch đầu dòng)',
  '2. **Nhu cầu / Vấn đề của khách**',
  '3. **Cam kết & Việc cần làm** (nếu có người phụ trách thì ghi rõ)',
  '4. **Mốc thời gian / Lịch hẹn được nhắc tới**',
  '5. **Đánh giá & Gợi ý phản hồi tiếp theo**',
].join('\n');

function fileIdOf(filePath) {
  return crypto.createHash('sha1').update(String(filePath)).digest('hex').slice(0, 12);
}

function estimateTokens(text) {
  const s = String(text || '');
  if (!s.trim()) return 0;
  return Math.max(1, Math.ceil(s.length / 3.5));
}

function buildSummaryPrompt(transcript, customInstruction) {
  const extra = String(customInstruction || '').trim();
  const sys = extra ? `${DEFAULT_SUMMARY_SYSTEM}\n\nYêu cầu bổ sung: ${extra}` : DEFAULT_SUMMARY_SYSTEM;
  return {
    system: sys,
    user: `Dưới đây là transcript cuộc gọi (chép lời cục bộ bằng tinyasr):\n\n"""\n${String(transcript || '').trim()}\n"""`,
  };
}

function formatCrmNoteContent({ fileName, transcript, summary, durationSec }) {
  const parts = [`[Ghi âm cuộc gọi · ${fileName || 'audio'}${durationSec ? ` · ${durationSec}s` : ''}]`];
  const cleanSummary = String(summary || '').trim();
  const cleanTranscript = String(transcript || '').trim();
  if (cleanSummary) {
    parts.push(`Tổng hợp AI:\n${cleanSummary}`);
  }
  if (cleanTranscript) {
    parts.push(`Transcript (tinyasr):\n${cleanTranscript}`);
  }
  const full = parts.join('\n\n').trim();
  if (full.length <= MAX_CRM_NOTE_CHARS) return full;
  return `${full.slice(0, MAX_CRM_NOTE_CHARS - 20).trimEnd()}\n\n…(đã rút gọn)`;
}

function extractTaskDraft({ title, fileName, transcript, summary, defaultProjectId, priority, dueDate, nowMs }) {
  const cleanSummary = String(summary || '').trim();
  const cleanTranscript = String(transcript || '').trim();
  const explicitTitle = String(title || '').trim();
  const fallbackTitle = cleanSummary
    ? cleanSummary.split('\n').map(l => l.replace(/^[\d.*#\-\s]+/, '').replace(/[*_`\s]+$/, '').trim()).find(Boolean)
    : `Xử lý sau cuộc gọi: ${fileName || 'audio'}`;
  const finalTitle = (explicitTitle || fallbackTitle || `Xử lý sau cuộc gọi: ${fileName || 'audio'}`).slice(0, MAX_TASK_TITLE_CHARS);

  const descParts = [];
  if (fileName) descParts.push(`Nguồn ghi âm: ${fileName}`);
  if (cleanSummary) descParts.push(`Tổng hợp AI:\n${cleanSummary}`);
  if (cleanTranscript) descParts.push(`Transcript (tinyasr):\n${cleanTranscript}`);

  const normalizedPriority = priority === 'medium' ? 'normal' : priority;
  const payload = {
    title: finalTitle,
    description: descParts.join('\n\n').trim().slice(0, 10_000),
    priority: ['low', 'normal', 'high', 'urgent'].includes(normalizedPriority) ? normalizedPriority : 'normal',
  };
  const pid = String(defaultProjectId || '').trim();
  if (pid) payload.project_id = pid;
  // Convert due date to Unix timestamp in ms for Zagi ERP API (`erp.ts`).
  // Empty string / null explicitly clears the deadline; undefined triggers auto-extraction.
  let dueMs = null;
  if (dueDate !== undefined) {
    dueMs = normalizeDueDateMs(dueDate, nowMs);
  } else {
    const auto = extractDueDateFromText(cleanSummary || cleanTranscript, nowMs);
    dueMs = auto ? auto.dueAt : null;
  }
  if (dueMs && Number.isFinite(dueMs) && dueMs > 0) payload.due_date = dueMs;
  return payload;
}

function formatTimeTag(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function mergeStereoSegments(leftSegments, rightSegments, leftLabel = 'Tôi (Mic)', rightLabel = 'Khách hàng') {
  const merged = [];
  for (const s of (Array.isArray(leftSegments) ? leftSegments : [])) {
    if (!s || !String(s.text || '').trim()) continue;
    merged.push({ start: Number(s.start) || 0, end: Number(s.end) || 0, speaker: 'left', speakerLabel: leftLabel, text: String(s.text).trim() });
  }
  for (const s of (Array.isArray(rightSegments) ? rightSegments : [])) {
    if (!s || !String(s.text || '').trim()) continue;
    merged.push({ start: Number(s.start) || 0, end: Number(s.end) || 0, speaker: 'right', speakerLabel: rightLabel, text: String(s.text).trim() });
  }
  merged.sort((a, b) => (a.start - b.start) || (a.speaker === 'left' ? -1 : 1));
  return merged;
}

function formatSpeakerTranscript(segments, leftLabel = 'Tôi (Mic)', rightLabel = 'Khách hàng') {
  if (!Array.isArray(segments) || !segments.length) return '';
  return segments.map((seg) => {
    const label = seg.speaker === 'left' ? leftLabel : seg.speaker === 'right' ? rightLabel : (seg.speakerLabel || '');
    const prefix = label ? `[${formatTimeTag(seg.start)}] ${label}: ` : `[${formatTimeTag(seg.start)}] `;
    return `${prefix}${String(seg.text || '').trim()}`;
  }).join('\n');
}

function isCallRecordingPath(fullPath, fileName) {
  const norm = String(fullPath || '').replace(/\\/g, '/');
  return norm.includes('/calls/') || /^call_/i.test(String(fileName || ''));
}

function isVoiceMessagePath(fullPath, fileName) {
  const norm = String(fullPath || '').replace(/\\/g, '/');
  return /^voice[_-]/i.test(String(fileName || '')) || (norm.includes('/voices/') && !/\.webm$/i.test(String(fileName || '')));
}

function formatSrtTime(sec) {
  const totalMs = Math.max(0, Math.round((Number(sec) || 0) * 1000));
  const h = Math.floor(totalMs / 3600000);
  const m = Math.floor((totalMs % 3600000) / 60000);
  const s = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function segmentsToSrt(segments) {
  if (!Array.isArray(segments) || !segments.length) return '';
  return segments
    .filter(s => s && String(s.text || '').trim())
    .map((s, idx) => {
      const start = Number(s.start) || 0;
      const end = Math.max(start + 0.2, Number(s.end) || start + 1);
      const label = s.speakerLabel ? `${s.speakerLabel}: ` : '';
      return `${idx + 1}\n${formatSrtTime(start)} --> ${formatSrtTime(end)}\n${label}${String(s.text).trim()}`;
    })
    .join('\n\n') + '\n';
}

function formatRecordingDisplayName(contactName, timestampMs) {
  const d = new Date(timestampMs || Date.now());
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = String(d.getFullYear());
  const cleanName = String(contactName || 'Khach_hang')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '') || 'Khach_hang';
  return `${cleanName}_${dd}_${mm}_${yyyy}`;
}

/**
 * Serializes async read-modify-write storage operations to prevent lost updates
 * when background `autoTranscribeCalls` runs alongside UI actions.
 */
function createWriteQueue() {
  let tail = Promise.resolve();
  return function enqueue(fn) {
    const run = tail.then(fn, fn);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
}

/** Extracts peer/call ID from call recording filenames like `call_1533087744_1798627903637.webm`. */
function parseCallPeerId(fileName) {
  const m = /^call_([a-zA-Z0-9-]+)_\d{10,}/.exec(String(fileName || ''));
  return m ? m[1] : '';
}

/** Extracts Zagi accountId from media paths like `.../Zagi/media/<accountId>/calls/call_*.webm`. */
function parseAccountIdFromPath(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/');
  const m = /\/media\/([^/]+)\//.exec(norm);
  return m ? m[1] : '';
}

/**
 * Extracts multiple actionable task items from AI summary section 3 ("Cam kết & Việc cần làm").
 */
function extractActionItems({ summary, transcript, fileName, nowMs }) {
  const cleanSummary = String(summary || '').trim();
  const cleanTranscript = String(transcript || '').trim();
  const items = [];
  if (cleanSummary) {
    const sec3 = /(?:^|\n)\s*3\.\s*\*?\*?[^\n]*(?:cam k[eế]t|vi[eệ]c c[aầ]n l[aà]m)[^\n]*\n([\s\S]*?)(?=\n\s*4\.|\n\s*#|$)/i.exec(cleanSummary);
    const body = sec3 && sec3[1] ? sec3[1] : '';
    const lines = body.split(/\r?\n/);
    for (const line of lines) {
      const cleaned = line
        .replace(/^\s*(?:[-*•+]|\d+[.)])\s*/, '')
        .replace(/\[[ xX]\]\s*/, '')
        .replace(/\*\*/g, '')
        .replace(/[*_`]+$/g, '')
        .trim();
      if (!cleaned || cleaned.length < 5) continue;
      if (/^(?:không|chưa)\s+(?:có|đề cập|rõ)\b/i.test(cleaned)) continue;
      const hit = extractDueDateFromText(cleaned, nowMs);
      const ascii = stripAccents(cleaned);
      const isUrgent = /\b(gap|khan|urgent|ngay hom nay)\b/.test(ascii);
      const isHigh = /\b(chot|hop dong|bao gia|thanh toan|khieu nai|huy)\b/.test(ascii);
      items.push({
        title: cleaned.slice(0, MAX_TASK_TITLE_CHARS),
        priority: isUrgent ? 'urgent' : isHigh ? 'high' : 'normal',
        dueDateMs: hit ? hit.dueAt : null,
        dueDateLocal: hit ? toDatetimeLocalValue(hit.dueAt) : '',
        dueDateVi: hit ? formatDueVi(hit.dueAt) : '',
      });
    }
  }
  if (!items.length) {
    const fallback = extractTaskDraft({ fileName, transcript: cleanTranscript, summary: cleanSummary, nowMs });
    items.push({
      title: fallback.title,
      priority: fallback.priority,
      dueDateMs: fallback.due_date || null,
      dueDateLocal: fallback.due_date ? toDatetimeLocalValue(fallback.due_date) : '',
      dueDateVi: fallback.due_date ? formatDueVi(fallback.due_date) : '',
    });
  }
  return items.slice(0, 8);
}

module.exports = {
  MAX_CRM_NOTE_CHARS,
  DEFAULT_SUMMARY_SYSTEM,
  fileIdOf,
  estimateTokens,
  buildSummaryPrompt,
  formatCrmNoteContent,
  extractTaskDraft,
  extractActionItems,
  createWriteQueue,
  parseCallPeerId,
  parseAccountIdFromPath,
  formatTimeTag,
  formatSrtTime,
  formatRecordingDisplayName,
  segmentsToSrt,
  mergeStereoSegments,
  formatSpeakerTranscript,
  isCallRecordingPath,
  isVoiceMessagePath,
};
