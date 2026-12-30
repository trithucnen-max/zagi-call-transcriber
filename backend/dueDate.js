'use strict';

/**
 * Vietnamese natural deadline / due-date extractor & normalizer for Zagi Call Transcriber.
 * Reuses parsing patterns from Zagi Connect AI (`scheduleParser.js`) and outputs Unix ms
 * timestamps matching Zagi ERP API (`due_date: number`).
 */

function stripAccents(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

function parseClockToken(hStr, mStr, dayPeriod = '') {
  let h = Number(hStr);
  const m = mStr ? Number(mStr) : 0;
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) return null;
  if ((dayPeriod === 'chieu' || dayPeriod === 'toi') && h >= 1 && h <= 11) h += 12;
  if (dayPeriod === 'dem' && h === 12) h = 0;
  return { h, m };
}

function formatDueVi(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  const two = n => String(n).padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())} ${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()}`;
}

function toDatetimeLocalValue(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  const two = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
}

/**
 * Normalizes an explicit due-date input (Unix ms, Unix s, ISO/datetime-local, DD/MM/YYYY, or Vietnamese phrase)
 * into a Unix timestamp in milliseconds, or `null` if empty/invalid.
 */
function normalizeDueDateMs(raw, nowMs = Date.now()) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  const s = String(raw).trim();
  if (!s) return null;

  // Numeric timestamp string
  if (/^\d{10,15}$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
  }

  // YYYY-MM-DD[T| ]HH:mm[:ss]
  const isoLocal = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (isoLocal) {
    const y = Number(isoLocal[1]);
    const mo = Number(isoLocal[2]) - 1;
    const d = Number(isoLocal[3]);
    const h = isoLocal[4] !== undefined ? Number(isoLocal[4]) : 9;
    const m = isoLocal[5] !== undefined ? Number(isoLocal[5]) : 0;
    const sec = isoLocal[6] !== undefined ? Number(isoLocal[6]) : 0;
    const dt = new Date(y, mo, d, h, m, sec, 0);
    if (!Number.isNaN(dt.getTime())) return dt.getTime();
  }

  // Full ISO string with timezone offset / Z
  if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const t = Date.parse(s);
    if (Number.isFinite(t) && t > 0) return t;
  }

  // DD/MM[/YYYY] [HH:mm]
  const dmy = /^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?(?:\s+(?:l[uú]c\s+)?(\d{1,2})(?:[:hHgG](\d{2})?)?)?$/i.exec(s);
  if (dmy) {
    const base = new Date(nowMs);
    const d = Number(dmy[1]);
    const mo = Number(dmy[2]) - 1;
    let y = dmy[3] ? Number(dmy[3]) : base.getFullYear();
    if (y < 100) y += 2000;
    const h = dmy[4] !== undefined ? Number(dmy[4]) : 9;
    const m = dmy[5] !== undefined ? Number(dmy[5]) : 0;
    const dt = new Date(y, mo, d, h, m, 0, 0);
    if (!dmy[3] && dt.getTime() + 86400_000 < nowMs) dt.setFullYear(y + 1);
    if (!Number.isNaN(dt.getTime())) return dt.getTime();
  }

  // Fallback: natural Vietnamese phrase
  const extracted = extractDueDateFromText(s, nowMs);
  return extracted ? extracted.dueAt : null;
}

/**
 * Extracts a single candidate section from AI summary markdown (section 4 then section 3).
 */
function pickPrioritySections(text) {
  const s = String(text || '').trim();
  if (!s) return [];
  const candidates = [];
  const sec4 = /(?:^|\n)\s*4\.\s*\*?\*?[^\n]*(?:th[oờ]i gian|l[iị]ch h[eẹ]n|deadline|h[aạ]n)[^\n]*([\s\S]*?)(?=\n\s*5\.|\n\s*#|$)/i.exec(s);
  if (sec4 && sec4[1] && sec4[1].trim()) candidates.push(sec4[1].trim());
  const sec3 = /(?:^|\n)\s*3\.\s*\*?\*?[^\n]*(?:cam k[eế]t|vi[eệ]c c[aầ]n l[aà]m)[^\n]*([\s\S]*?)(?=\n\s*4\.|\n\s*#|$)/i.exec(s);
  if (sec3 && sec3[1] && sec3[1].trim()) candidates.push(sec3[1].trim());
  candidates.push(s);
  return candidates;
}

function defaultHourForPeriod(period) {
  if (period === 'sang') return 9;
  if (period === 'trua') return 12;
  if (period === 'chieu') return 14;
  if (period === 'toi') return 20;
  return 9;
}

function parseFromSegment(raw, nowMs) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const ascii = stripAccents(text);
  // Skip empty/negative summary lines
  if (/^(?:khong|chua)\s+(?:co|de cap|nhac|xac dinh|ro)\b/.test(ascii)) return null;

  const base = new Date(nowMs);

  // 1. Relative durations: "1 giờ 30 phút nữa", "45 phút nữa", "30p nữa", "2 tiếng nữa"
  const relHm = /(\d{1,2})\s*(?:h|g|gio|tieng)\s*(\d{1,2})\s*(?:p|ph|phut)?\s+nua\b/.exec(ascii);
  if (relHm) {
    const mins = Number(relHm[1]) * 60 + Number(relHm[2]);
    if (mins > 0) return { dueAt: nowMs + mins * 60_000, matchedText: relHm[0] };
  }
  const relMin = /(\d{1,4})\s*(?:p|ph|phut)\s+nua\b/.exec(ascii);
  if (relMin) {
    const mins = Number(relMin[1]);
    if (mins > 0) return { dueAt: nowMs + mins * 60_000, matchedText: relMin[0] };
  }
  const relHour = /(\d{1,3})\s*(?:tieng|gio|h)\s+nua\b/.exec(ascii);
  if (relHour) {
    const hrs = Number(relHour[1]);
    if (hrs > 0) return { dueAt: nowMs + hrs * 3600_000, matchedText: relHour[0] };
  }

  // 2. Explicit date dd/MM[/yyyy] with optional clock time
  const dmyRe = /(?:(sang|trua|chieu|toi)\s+)?(?:ngay\s+)?(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?(?:\s+(?:luc\s+)?(\d{1,2})(?:[:hg](\d{2})?|\s*gio(?:\s*(\d{1,2}))?)(?:\s*(sang|trua|chieu|toi))?)?\b/.exec(ascii);
  if (dmyRe) {
    const d = Number(dmyRe[2]);
    const mo = Number(dmyRe[3]) - 1;
    if (mo >= 0 && mo <= 11 && d >= 1 && d <= 31) {
      let y = dmyRe[4] ? Number(dmyRe[4]) : base.getFullYear();
      if (y < 100) y += 2000;
      const period = dmyRe[8] || dmyRe[1] || '';
      const hm = dmyRe[5] !== undefined
        ? parseClockToken(dmyRe[5], dmyRe[6] || dmyRe[7] || '0', period)
        : { h: defaultHourForPeriod(period), m: 0 };
      if (hm) {
        const dt = new Date(y, mo, d, hm.h, hm.m, 0, 0);
        if (!dmyRe[4] && dt.getTime() + 86400_000 < nowMs) dt.setFullYear(y + 1);
        if (!Number.isNaN(dt.getTime())) return { dueAt: dt.getTime(), matchedText: dmyRe[0].trim() };
      }
    }
  }

  // 3. Weekday: "thứ 2..7", "chủ nhật", "cn" with optional period & clock time
  const wkRe = /(?:(sang|trua|chieu|toi)\s+)?\b(thu\s*[2-7]|t[2-7]|chu\s*nhat|cn)\b(?:\s+(sang|trua|chieu|toi))?(?:\s+(?:luc\s+)?(\d{1,2})(?:[:hg](\d{2})?|\s*gio(?:\s*(\d{1,2}))?))?/.exec(ascii);
  if (wkRe) {
    const w = wkRe[2].replace(/\s+/g, '');
    const targetDow = (w === 'cn' || w === 'chunhat') ? 0 : Number(w.slice(-1)) - 1;
    const period = wkRe[3] || wkRe[1] || '';
    const hm = wkRe[4] !== undefined
      ? parseClockToken(wkRe[4], wkRe[5] || wkRe[6] || '0', period)
      : { h: defaultHourForPeriod(period), m: 0 };
    if (hm) {
      const dt = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hm.h, hm.m, 0, 0);
      let diff = (targetDow - dt.getDay() + 7) % 7;
      if (diff === 0 && dt.getTime() <= nowMs) diff = 7;
      dt.setDate(dt.getDate() + diff);
      return { dueAt: dt.getTime(), matchedText: wkRe[0].trim() };
    }
  }

  // 4. Day words: "sáng mai 8h30", "tối nay", "ngày mai", "mốt", "hôm nay 15h"
  const dayRe = /(?:(sang|trua|chieu|toi|dem)\s+)?\b(hom\s*nay|ngay\s*mai|mai|ngay\s*kia|mot)\b(?:\s+(sang|trua|chieu|toi|dem))?(?:\s+(?:luc\s+)?(\d{1,2})(?:[:hg](\d{2})?|\s*gio(?:\s*(\d{1,2}))?))?/.exec(ascii);
  if (dayRe) {
    const period = dayRe[3] || dayRe[1] || '';
    const dayWord = dayRe[2].replace(/\s+/g, ' ');
    const hm = dayRe[4] !== undefined
      ? parseClockToken(dayRe[4], dayRe[5] || dayRe[6] || '0', period)
      : { h: defaultHourForPeriod(period), m: 0 };
    if (hm) {
      const dt = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hm.h, hm.m, 0, 0);
      if (dayWord === 'mai' || dayWord === 'ngay mai') dt.setDate(dt.getDate() + 1);
      else if (dayWord === 'mot' || dayWord === 'ngay kia') dt.setDate(dt.getDate() + 2);
      else if (dt.getTime() <= nowMs + 15_000) dt.setDate(dt.getDate() + 1);
      return { dueAt: dt.getTime(), matchedText: dayRe[0].trim() };
    }
  }

  // 5. Bare day period: "sáng nay", "chiều nay", "tối nay" (with optional clock time)
  const periodRe = /\b(sang|trua|chieu|toi)\s+nay(?:\s+(?:luc\s+)?(\d{1,2})(?:[:hg](\d{2})?|\s*gio(?:\s*(\d{1,2}))?))?\b/.exec(ascii);
  if (periodRe) {
    const period = periodRe[1];
    const hm = periodRe[2] !== undefined
      ? parseClockToken(periodRe[2], periodRe[3] || periodRe[4] || '0', period)
      : { h: defaultHourForPeriod(period), m: 0 };
    if (hm) {
      const dt = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hm.h, hm.m, 0, 0);
      if (dt.getTime() <= nowMs + 15_000) dt.setDate(dt.getDate() + 1);
      return { dueAt: dt.getTime(), matchedText: periodRe[0].trim() };
    }
  }

  // 6. Deadline clock cue: "trước 17h", "lúc 15:30", "hạn 16h30"
  const cueClockRe = /\b(?:truoc|luc|han|deadline|vao)\s+(\d{1,2})(?:[:hg](\d{2})?|\s*gio(?:\s*(\d{1,2}))?)(?:\s*(sang|trua|chieu|toi))?\b/.exec(ascii);
  if (cueClockRe) {
    const hm = parseClockToken(cueClockRe[1], cueClockRe[2] || cueClockRe[3] || '0', cueClockRe[4] || '');
    if (hm) {
      const dt = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hm.h, hm.m, 0, 0);
      if (dt.getTime() <= nowMs + 15_000) dt.setDate(dt.getDate() + 1);
      return { dueAt: dt.getTime(), matchedText: cueClockRe[0].trim() };
    }
  }

  return null;
}

/**
 * Automatically extracts a Vietnamese deadline from AI summary or call transcript.
 * Prioritizes AI summary sections 4 ("Mốc thời gian / Lịch hẹn") and 3 ("Cam kết & Việc cần làm").
 * @param {string} text
 * @param {number} [nowMs]
 * @returns {{ dueAt: number, matchedText: string } | null}
 */
function extractDueDateFromText(text, nowMs = Date.now()) {
  const sections = pickPrioritySections(text);
  for (const sec of sections) {
    const hit = parseFromSegment(sec, nowMs);
    if (hit) return hit;
  }
  return null;
}

module.exports = {
  stripAccents,
  formatDueVi,
  toDatetimeLocalValue,
  normalizeDueDateMs,
  extractDueDateFromText,
};
