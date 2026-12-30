'use strict';

const { copySafe, renderMarkdownSafe } = window.ZctShared;
const $ = (id) => document.getElementById(id);
let selectedPath = '';
let current = null;
let accountId = '';
let threadId = '';
let summaryText = '';

async function load() {
  const rec = await window.zagi.backend.call('listRecordings', { accountId, includeVoices: false });
  const items = (rec.items || []).slice(0, 30);
  $('ctxInfo').textContent = `${items.length} file ghi âm cuộc gọi gần nhất`;
  const box = $('list');
  box.innerHTML = '';
  if (!items.length) {
    box.innerHTML = '<div class="muted">Chưa có file ghi âm nào.</div>';
    return;
  }
  for (const it of items) {
    const el = document.createElement('div');
    el.className = 'item' + (selectedPath === it.path ? ' active' : '');
    const icon = it.kind === 'call' ? '📞' : '🎤';
    const done = it.hasSummary ? ' · ✅' : it.hasTranscript ? ' · 📝' : '';
    el.textContent = `${icon} ${it.displayName || it.name} (${it.sizeMB} MB)${done}`;
    el.onclick = () => {
      selectedPath = it.path;
      $('goBtn').disabled = false;
      document.querySelectorAll('.item').forEach(x => x.classList.remove('active'));
      el.classList.add('active');
    };
    box.appendChild(el);
  }
}

async function suggestDue(transcript, summary) {
  if (!transcript && !summary) return;
  try {
    const r = await window.zagi.backend.call('suggestDueDate', { filePath: selectedPath, transcript, summary });
    if (r && r.datetimeLocal) $('taskDueInput').value = r.datetimeLocal;
  } catch { /* ignore */ }
}

async function runLongJob(startCmd, params, onTick) {
  const started = await window.zagi.backend.call(startCmd, params);
  const jobId = started && started.jobId;
  if (!jobId) throw new Error('Không khởi tạo được tác vụ nền.');
  while (true) {
    await new Promise((r) => setTimeout(r, 1500));
    const job = await window.zagi.backend.call('getJob', { jobId });
    if (!job || job.status === 'missing') throw new Error('Tác vụ đã bị gián đoạn.');
    if (job.status === 'running') {
      if (onTick) onTick(job.elapsedSec || 0);
      continue;
    }
    if (job.status === 'error') throw new Error(job.error || 'Tác vụ thất bại.');
    return job.result;
  }
}

window.zagi.ready(() => {
  if (window.zagi.ui && window.zagi.ui.onContext) {
    window.zagi.ui.onContext((ctx) => {
      if (!ctx) return;
      if (ctx.threadId) threadId = ctx.threadId;
      if (ctx.accountId && ctx.accountId !== accountId) {
        accountId = ctx.accountId;
        load();
      }
      $('crmBtn').disabled = !(current && current.transcript && accountId && threadId);
    });
  }
  load();
  $('goBtn').onclick = async () => {
    if (!selectedPath) return;
    $('goBtn').disabled = true;
    $('msg').textContent = '⏳ Đang chép lời…';
    try {
      const r = await window.zagi.backend.call('transcribe', { filePath: selectedPath });
      current = r.entry;
      summaryText = current.summary || '';
      $('out').className = 'out';
      $('out').textContent = current.transcript || '(trống)';
      $('refineBtn').disabled = !current.transcript;
      $('sumBtn').disabled = !current.transcript;
      $('taskDueInput').disabled = !current.transcript;
      $('taskBtn').disabled = !current.transcript;
      $('crmBtn').disabled = !(current.transcript && accountId && threadId);
      $('copyBtn').disabled = !current.transcript;
      $('taskDueInput').value = '';
      suggestDue(current.transcript, summaryText);
      $('msg').textContent = `✅ ${current.elapsedSec}s (${current.realtimeFactor}×)`;
    } catch (err) {
      $('msg').textContent = `❌ ${err.message || err}`;
    } finally {
      $('goBtn').disabled = false;
    }
  };
  $('refineBtn').onclick = async () => {
    if (!current || !current.transcript) return;
    $('refineBtn').disabled = true;
    $('msg').textContent = '⏳ Đang chuẩn hoá chép lời…';
    try {
      const r = await runLongJob('startRefineJob', { filePath: selectedPath, transcript: current.transcript }, (sec) => {
        $('msg').textContent = `⏳ Đang chuẩn hoá chép lời… (${sec}s)`;
      });
      if (r.mode === 'prompt_only') {
        $('msg').textContent = '💡 Chưa có AI cục bộ/API Key.';
        return;
      }
      if (r.entry) current = r.entry;
      else current.transcript = r.transcript;
      $('out').className = 'out';
      $('out').textContent = current.transcript;
      $('msg').textContent = `✅ Đã chuẩn hoá (${r.model})`;
    } catch (err) {
      $('msg').textContent = `❌ ${err.message || err}`;
    } finally {
      $('refineBtn').disabled = false;
    }
  };
  $('sumBtn').onclick = async () => {
    if (!current) return;
    $('sumBtn').disabled = true;
    $('msg').textContent = '⏳ Đang tóm tắt…';
    try {
      const r = await runLongJob('startSummarizeJob', { filePath: selectedPath, transcript: current.transcript }, (sec) => {
        $('msg').textContent = `⏳ Đang tóm tắt… (${sec}s)`;
      });
      if (r.mode === 'prompt_only') {
        summaryText = '';
        $('out').className = 'out';
        $('out').textContent = r.promptText;
        $('msg').textContent = '💡 Đã tạo prompt copy.';
      } else {
        summaryText = r.summary;
        $('out').className = 'out md-box';
        $('out').innerHTML = renderMarkdownSafe(r.summary);
        suggestDue(current.transcript, r.summary);
        $('msg').textContent = `✅ Tóm tắt xong (${r.model})`;
      }
    } catch (err) {
      $('msg').textContent = `❌ ${err.message || err}`;
    } finally {
      $('sumBtn').disabled = false;
    }
  };
  $('crmBtn').onclick = async () => {
    if (!current || !accountId || !threadId) return;
    $('crmBtn').disabled = true;
    $('msg').textContent = '⏳ Đang lưu Ghi chú CRM…';
    try {
      await window.zagi.backend.call('saveCrmNote', {
        accountId,
        contactId: threadId,
        fileName: current.displayName || current.fileName,
        transcript: current.transcript,
        summary: summaryText,
        durationSec: current.durationSec,
      });
      $('msg').textContent = '✅ Đã lưu vào Ghi chú CRM của khách!';
    } catch (err) {
      $('msg').textContent = `❌ ${err.message || err}`;
    } finally {
      $('crmBtn').disabled = false;
    }
  };
  $('taskBtn').onclick = async () => {
    if (!current) return;
    $('taskBtn').disabled = true;
    $('msg').textContent = '⏳ Đang tạo Task ERP…';
    try {
      const r = await window.zagi.backend.call('createErpTask', {
        fileName: current.displayName || current.fileName,
        transcript: current.transcript,
        summary: summaryText,
        dueDate: $('taskDueInput').value,
      });
      const dueInfo = r.dueDateVi ? ` · Hạn: ${r.dueDateVi}` : '';
      $('msg').textContent = `✅ Đã tạo Task: "${r.payload.title}"${dueInfo}`;
    } catch (err) {
      $('msg').textContent = `❌ ${err.message || err}`;
    } finally {
      $('taskBtn').disabled = false;
    }
  };
  $('copyBtn').onclick = async () => {
    try {
      await copySafe($('out').textContent || '');
      $('msg').textContent = '📋 Đã copy!';
    } catch (err) {
      $('msg').textContent = `❌ Không copy được: ${err.message || err}`;
    }
  };
});
