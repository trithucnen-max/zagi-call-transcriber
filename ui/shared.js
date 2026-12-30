/* Shared UI helpers for Zagi Call Transcriber (page.js & chat-panel.js) */
(function (global) {
  'use strict';

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  function fmtDate(ms) {
    if (!ms) return '';
    return new Date(ms).toLocaleString('vi-VN');
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function renderInlineMd(escapedLine) {
    return escapedLine
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');
  }

  /**
   * Minimal XSS-safe Markdown renderer for AI summaries (headings, bold, bullets, numbered lists).
   */
  function renderMarkdownSafe(text) {
    const raw = String(text || '').trim();
    if (!raw) return '';
    const lines = raw.split(/\r?\n/);
    const out = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        out.push('<div class="md-gap"></div>');
        continue;
      }
      const esc = escapeHtml(trimmed);
      if (/^#{1,3}\s+/.test(trimmed)) {
        out.push(`<div class="md-h">${renderInlineMd(esc.replace(/^#{1,3}\s+/, ''))}</div>`);
      } else if (/^\d+\.\s+/.test(trimmed)) {
        out.push(`<div class="md-num">${renderInlineMd(esc)}</div>`);
      } else if (/^[-*•]\s+/.test(trimmed)) {
        out.push(`<div class="md-li">• ${renderInlineMd(esc.replace(/^[-*•]\s+/, ''))}</div>`);
      } else {
        out.push(`<div class="md-p">${renderInlineMd(esc)}</div>`);
      }
    }
    return out.join('');
  }

  /**
   * XSS-safe highlighter for prices, phone numbers, and urgent/buying intent keywords.
   */
  function highlightTranscriptHtml(text) {
    const esc = escapeHtml(text);
    return esc
      .replace(/(^|[^\p{L}\p{N}])(0\d{8,10}|\+84\d{8,10})(?=$|[^\p{L}\p{N}])/gu, '$1<mark class="kw-phone">$2</mark>')
      .replace(/(^|[^\p{L}\p{N}])(\d{1,3}(?:[.,]\d{3})+(?:\s*(?:đ|vnd|vnđ|k|triệu|tr))?|\d+(?:[.,]\d+)?\s*(?:triệu|tr|nghìn|ngàn|đ|vnđ|vnd))(?=$|[^\p{L}\p{N}])/giu, '$1<mark class="kw-money">$2</mark>')
      .replace(/(^|[^\p{L}\p{N}])(gấp|khẩn|huỷ|hủy|khiếu nại|bảo hành|hoàn tiền|trả hàng)(?=$|[^\p{L}\p{N}])/giu, '$1<mark class="kw-urgent">$2</mark>')
      .replace(/(^|[^\p{L}\p{N}])(chốt đơn|đặt hàng|báo giá|hợp đồng|chuyển khoản|thanh toán|lịch hẹn)(?=$|[^\p{L}\p{N}])/giu, '$1<mark class="kw-deal">$2</mark>');
  }

  async function copySafe(text) {
    const str = String(text || '');
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(str);
        return true;
      }
    } catch { /* fallback below */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (ok) return true;
    } catch { /* fallback to native */ }
    await global.zagi.backend.call('copyText', { text: str });
    return true;
  }

  global.ZctShared = {
    fmtTime,
    fmtDate,
    escapeHtml,
    renderMarkdownSafe,
    highlightTranscriptHtml,
    copySafe,
  };
})(window);
