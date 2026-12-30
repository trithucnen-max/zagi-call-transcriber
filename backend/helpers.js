'use strict';

const crypto = require('node:crypto');
const { stripAccents, normalizeDueDateMs, extractDueDateFromText, toDatetimeLocalValue, formatDueVi } = require('./dueDate');

const MAX_CRM_NOTE_CHARS = 9900;
const MAX_TASK_TITLE_CHARS = 180;

const DEFAULT_SUMMARY_SYSTEM = [
  'Bạn là trợ lý tổng hợp nội dung cuộc gọi cho doanh nghiệp Việt Nam.',
  'Chỉ dựa trên văn bản chép lời (transcript) do người dùng cung cấp — không bịa thêm thông tin.',
  'Không dùng ký hiệu markdown ** hoặc #.',
  'Trả lời ngắn gọn bằng tiếng Việt theo đúng 3 phần:',
  'Tóm tắt: Viết ngắn gọn 5–6 câu súc tích nêu rõ ai gọi, nội dung chính, vấn đề/nhu cầu và kết luận cuộc gọi.',
  'Nhiệm vụ tiếp theo:',
  '- Ghi 1–3 đầu việc cụ thể, bắt đầu bằng động từ, ghi rõ người phụ trách và mốc thời gian nếu có.',
  'Mốc thời gian: Ghi mốc giờ/ngày hẹn cụ thể được nhắc tới (hoặc ghi "Không có").',
].join('\n');

const DEFAULT_REFINE_SYSTEM = [
  'Bạn là chuyên gia biên tập và chuẩn hoá văn bản chép lời (speech-to-text) tiếng Việt cho doanh nghiệp.',
  'Nhiệm vụ: sửa các lỗi nhận dạng giọng nói, dấu câu, từ lặp/nói lắp (ví dụ "vừa vừa vừa", "cái build cái build") và viết đúng chính tả các thuật ngữ tiếng Anh/công nghệ (ví dụ "CloudFe"/"CloudFare" → "Cloudflare", "làm AZ" → "làm A–Z", "KB" → "KB", "gồ pê tô" → "GPT"...).',
  'QUY TẮC BẮT BUỘC:',
  '1. GIỮ NGUYÊN 100% mốc thời gian [mm:ss] và tên người nói ở đầu mỗi dòng (ví dụ "[00:20] Anh Huu Ct3: ...").',
  '2. KHÔNG tóm tắt, KHÔNG rút gọn ý, KHÔNG bịa thêm thông tin, KHÔNG thêm lời chào hay giải thích bên ngoài.',
  '3. Chỉ trả về đúng bản chép lời đã chuẩn hoá, sạch sẽ, dễ đọc.',
].join('\n');

function buildRefinePrompt(transcript) {
  return {
    system: DEFAULT_REFINE_SYSTEM,
    user: `Chuẩn hoá lại bản chép lời sau:\n\n${String(transcript || '').trim()}`,
  };
}

/**
 * Maps AI-refined lines (`[mm:ss] Speaker: text`) back onto existing segment timings so
 * click-to-seek timestamps keep working smoothly after normalization.
 */
function parseRefinedSegments(refinedText, oldSegments) {
  const lines = String(refinedText || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const old = Array.isArray(oldSegments) ? oldSegments : [];
  if (!lines.length || !old.length) return old;
  const parsed = [];
  for (const line of lines) {
    const m = /^\[(\d{1,2}):(\d{2})\]\s*(?:([^:]{1,60}):\s*)?(.+)$/.exec(line);
    if (!m) continue;
    const sec = Number(m[1]) * 60 + Number(m[2]);
    const label = m[3] ? m[3].trim() : '';
    const text = m[4].trim();
    const matched = old.find(s => Math.floor(Number(s.start) || 0) === sec && (!label || !s.speakerLabel || s.speakerLabel === label))
      || old.find(s => Math.floor(Number(s.start) || 0) === sec);
    parsed.push({
      start: matched ? matched.start : sec,
      end: matched ? matched.end : sec + 2,
      speaker: matched ? matched.speaker : undefined,
      speakerLabel: label || (matched && matched.speakerLabel) || '',
      text,
    });
  }
  return parsed.length >= Math.max(1, Math.floor(old.length * 0.5)) ? parsed : old;
}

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

const GENERIC_HEADING_RE = /^(?:t[oó]m\s*t[aắ]t(?:\s*ch[ií]nh)?|nhu\s*c[aầ]u|v[aấ]n\s*[dđ][eề]|cam\s*k[eế]t|vi[eệ]c\s*c[aầ]n\s*l[aà]m|nhi[eệ]m\s*v[uụ](?:\s*ti[eế]p\s*theo)?|m[oố]c\s*th[oờ]i\s*gian|l[iị]ch\s*h[eẹ]n|[dđ][aá]nh\s*gi[aá]|g[oợ]i\s*[yý]|t[oổ]ng\s*h[oợ]p)\s*:?$/i;

function stripMdNoise(s) {
  return String(s || '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/[*_]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function toFileUrl(filePath) {
  const p = String(filePath || '').trim();
  if (!p) return '';
  if (/^file:\/\//i.test(p)) return p;
  const norm = p.replace(/\\/g, '/');
  return norm.startsWith('/') ? `file://${encodeURI(norm)}` : `file:///${encodeURI(norm)}`;
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function highlightTaskHtml(raw) {
  const esc = escapeHtml(raw);
  return esc
    .replace(/(^|[^\p{L}\p{N}])(0\d{8,10}|\+84\d{8,10})(?=$|[^\p{L}\p{N}])/gu, '$1<span style="background-color:#dbeafe;color:#1e40af">$2</span>')
    .replace(/(^|[^\p{L}\p{N}])(\d{1,3}(?:[.,]\d{3})+(?:\s*(?:đ|vnd|vnđ|k|triệu|tr))?|\d+(?:[.,]\d+)?\s*(?:triệu|tr|nghìn|ngàn|đ|vnđ|vnd))(?=$|[^\p{L}\p{N}])/giu, '$1<span style="background-color:#fef3c7;color:#92400e"><strong>$2</strong></span>')
    .replace(/(^|[^\p{L}\p{N}])(gấp|khẩn|huỷ|hủy|khiếu nại|bảo hành|hoàn tiền|trả hàng)(?=$|[^\p{L}\p{N}])/giu, '$1<span style="background-color:#fee2e2;color:#991b1b"><strong>$2</strong></span>')
    .replace(/(^|[^\p{L}\p{N}])(chốt đơn|đặt hàng|báo giá|hợp đồng|chuyển khoản|thanh toán|lịch hẹn)(?=$|[^\p{L}\p{N}])/giu, '$1<span style="background-color:#dcfce7;color:#166534"><strong>$2</strong></span>');
}

function parseSummarySections(cleanSummary) {
  const lines = String(cleanSummary || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  let mode = 'summary';
  const summaryLines = [];
  const tasks = [];
  const timeLines = [];
  for (const line of lines) {
    if (/^(?:nhi[eệ]m\s*v[uụ]\s*ti[eế]p\s*theo|3\.\s*cam\s*k[eế]t)/i.test(line)) {
      mode = 'tasks';
      const rest = line.replace(/^[^:]*:\s*/, '').trim();
      if (rest && rest !== line) tasks.push(rest.replace(/^[-*•]\s*/, ''));
      continue;
    }
    if (/^(?:m[oố]c\s*th[oờ]i\s*gian|4\.\s*m[oố]c)/i.test(line)) {
      mode = 'time';
      const rest = line.replace(/^[^:]*:\s*/, '').trim();
      if (rest && rest !== line) timeLines.push(rest);
      continue;
    }
    if (/^t[oó]m\s*t[aắ]t\s*:/i.test(line)) {
      mode = 'summary';
      const rest = line.replace(/^[^:]*:\s*/, '').trim();
      if (rest) summaryLines.push(rest);
      continue;
    }
    if (mode === 'tasks') {
      const cleaned = line.replace(/^(?:[-*•+]|\d+[.)])\s*/, '').trim();
      if (cleaned) tasks.push(cleaned);
    } else if (mode === 'time') {
      timeLines.push(line.replace(/^[-*•]\s*/, '').trim());
    } else {
      summaryLines.push(line);
    }
  }
  return { summaryText: summaryLines.join(' ').trim(), tasks, timeText: timeLines.join(' · ').trim() };
}

function formatRichTaskHtml({ fileName, filePath, durationSec, cleanSummary, cleanTranscript }) {
  const parts = [];
  const label = fileName || 'Cuộc gọi';
  const dur = durationSec ? ` · ${durationSec}s` : '';
  parts.push(`<h3><strong style="color:#1d4ed8">📞 Tóm tắt cuộc gọi</strong> (${escapeHtml(label)}${escapeHtml(dur)})</h3>`);

  if (cleanSummary) {
    const sec = parseSummarySections(cleanSummary);
    if (sec.summaryText) {
      parts.push(`<blockquote><p>${highlightTaskHtml(sec.summaryText)}</p></blockquote>`);
    }
    if (sec.tasks.length) {
      const items = sec.tasks.map(t => `<li>${highlightTaskHtml(t)}</li>`).join('');
      parts.push(`<h4><strong style="color:#15803d">✅ Nhiệm vụ tiếp theo</strong></h4><ul>${items}</ul>`);
    }
    if (sec.timeText) {
      parts.push(`<p><strong style="color:#b45309">⏰ Mốc thời gian:</strong> ${highlightTaskHtml(sec.timeText)}</p>`);
    }
    if (!sec.summaryText && !sec.tasks.length && !sec.timeText) {
      parts.push(`<blockquote><p>${highlightTaskHtml(cleanSummary)}</p></blockquote>`);
    }
  } else if (cleanTranscript) {
    const preview = cleanTranscript.length > 400 ? `${cleanTranscript.slice(0, 400).trimEnd()}…` : cleanTranscript;
    parts.push(`<blockquote><p>${highlightTaskHtml(preview)}</p></blockquote>`);
  }

  const fileUrl = toFileUrl(filePath);
  if (fileUrl) {
    const base = String(filePath || '').replace(/\\/g, '/').split('/').pop() || label;
    parts.push(`<p><strong>🎧 File ghi âm:</strong> <a href="${escapeHtml(fileUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(base)}</a></p>`);
  }
  if (fileName || filePath) {
    parts.push(`<p><em>📝 Full chép lời: Mở Zagi → Công cụ → Zagi Call Transcriber → <strong>${escapeHtml(label)}</strong></em></p>`);
  }
  return parts.join('');
}

function extractTaskDraft({ title, fileName, filePath, durationSec, transcript, summary, defaultProjectId, priority, dueDate, nowMs }) {
  const cleanSummary = stripMdNoise(summary);
  const cleanTranscript = String(transcript || '').trim();
  const explicitTitle = String(title || '').trim();
  const actionItems = extractActionItems({ summary, transcript: cleanTranscript, fileName, nowMs });
  const firstAction = actionItems.find(it => it && it.title && !GENERIC_HEADING_RE.test(it.title) && !/^Xử lý sau cuộc gọi:/i.test(it.title));

  let derivedTitle = '';
  if (firstAction) {
    derivedTitle = firstAction.title;
  } else if (cleanSummary) {
    const line = cleanSummary.split(/\r?\n/)
      .map(l => l.replace(/^[\d.*#\-\s•]+/, '').replace(/[:\s]+$/, '').trim())
      .find(l => l.length >= 6 && !GENERIC_HEADING_RE.test(l));
    derivedTitle = line || '';
  }
  const finalTitle = (explicitTitle || derivedTitle || `Xử lý sau cuộc gọi: ${fileName || 'audio'}`).slice(0, MAX_TASK_TITLE_CHARS);

  const description = (cleanSummary || cleanTranscript)
    ? formatRichTaskHtml({ fileName, filePath, durationSec, cleanSummary, cleanTranscript }).slice(0, 10_000)
    : '';

  const normalizedPriority = priority === 'medium' ? 'normal' : priority;
  const payload = {
    title: finalTitle,
    description,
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
    const secNew = /(?:^|\n)\s*nhi[eệ]m\s*v[uụ]\s*ti[eế]p\s*theo\s*:?\s*\n([\s\S]*?)(?=\n\s*(?:m[oố]c\s*th[oờ]i\s*gian|t[oó]m\s*t[aắ]t|#)|$)/i.exec(cleanSummary);
    const sec3 = /(?:^|\n)\s*3\.\s*\*?\*?[^\n]*(?:cam k[eế]t|vi[eệ]c c[aầ]n l[aà]m)[^\n]*\n([\s\S]*?)(?=\n\s*4\.|\n\s*#|$)/i.exec(cleanSummary);
    const body = (secNew && secNew[1]) || (sec3 && sec3[1]) || '';
    const lines = body.split(/\r?\n/);
    for (const line of lines) {
      const cleaned = stripMdNoise(
        line.replace(/^\s*(?:[-*•+]|\d+[.)])\s*/, '').replace(/\[[ xX]\]\s*/, '')
      );
      if (!cleaned || cleaned.length < 5 || GENERIC_HEADING_RE.test(cleaned)) continue;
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
    const fallbackTitle = cleanSummary
      ? cleanSummary.split(/\r?\n/).map(l => stripMdNoise(l.replace(/^[\d.*#\-\s•]+/, ''))).find(l => l.length >= 6 && !GENERIC_HEADING_RE.test(l))
      : '';
    const autoDue = extractDueDateFromText(cleanSummary || cleanTranscript, nowMs);
    items.push({
      title: (fallbackTitle || `Xử lý sau cuộc gọi: ${fileName || 'audio'}`).slice(0, MAX_TASK_TITLE_CHARS),
      priority: 'normal',
      dueDateMs: autoDue ? autoDue.dueAt : null,
      dueDateLocal: autoDue ? toDatetimeLocalValue(autoDue.dueAt) : '',
      dueDateVi: autoDue ? formatDueVi(autoDue.dueAt) : '',
    });
  }
  return items.slice(0, 8);
}

module.exports = {
  MAX_CRM_NOTE_CHARS,
  DEFAULT_SUMMARY_SYSTEM,
  DEFAULT_REFINE_SYSTEM,
  fileIdOf,
  estimateTokens,
  buildSummaryPrompt,
  buildRefinePrompt,
  parseRefinedSegments,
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
