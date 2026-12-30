'use strict';

const { fmtTime, fmtDate, renderMarkdownSafe, highlightTranscriptHtml, copySafe } = window.ZctShared;
const $ = (id) => document.getElementById(id);

const state = {
  items: [],
  history: [],
  projects: [],
  selectedPath: '',
  currentEntry: null,
  summaryText: '',
  dueTouchedFor: '',
  filterStatus: 'all',
  searchQuery: '',
  multiTasks: [],
  loadedAudioPath: '',
  checkedPaths: new Set(),
};

function filteredItems() {
  const q = state.searchQuery.trim().toLowerCase();
  return state.items.filter((it) => {
    if (state.filterStatus === 'pending' && it.hasTranscript) return false;
    if (state.filterStatus === 'transcribed' && !it.hasTranscript) return false;
    if (state.filterStatus === 'summarized' && !it.hasSummary) return false;
    if (q) {
      const hay = `${it.displayName || ''} ${it.name || ''} ${fmtDate(it.mtimeMs)}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function updateBulkDeleteUi(visibleList) {
  const count = state.checkedPaths.size;
  const delBtn = $('deleteSelectedBtn');
  delBtn.disabled = count === 0;
  delBtn.textContent = count > 0 ? `🗑️ Xoá đã chọn (${count})` : '🗑️ Xoá đã chọn';
  const selectAll = $('selectAllCheck');
  const allVisibleChecked = visibleList.length > 0 && visibleList.every(it => state.checkedPaths.has(it.path));
  selectAll.checked = allVisibleChecked;
}

async function deleteFiles(paths) {
  const list = (paths || []).filter(Boolean);
  if (!list.length) return;
  const ok = window.confirm(`Xoá ${list.length} file ghi âm cùng toàn bộ bản chép lời & tóm tắt liên quan?`);
  if (!ok) return;
  try {
    const r = await window.zagi.backend.call('deleteRecordings', { filePaths: list });
    for (const p of list) {
      state.checkedPaths.delete(p);
      if (state.selectedPath === p) {
        state.selectedPath = '';
        state.currentEntry = null;
        state.summaryText = '';
        state.loadedAudioPath = '';
        $('audioPlayer').style.display = 'none';
        $('audioPlayer').removeAttribute('src');
        $('selectedTitle').textContent = 'Chọn một file ghi âm bên trái hoặc dán đường dẫn';
        renderEntry(null);
      }
    }
    $('actionMsg').textContent = `🗑️ Đã xoá ${r.deletedCount || list.length} file ghi âm và dữ liệu chép lời/tóm tắt.`;
    await refreshAll();
  } catch (err) {
    $('actionMsg').textContent = `❌ ${err.message || err}`;
  }
}

function renderList() {
  const box = $('recordingList');
  const list = filteredItems();
  $('countLabel').textContent = `${list.length}/${state.items.length} file`;
  updateBulkDeleteUi(list);
  if (!list.length) {
    box.innerHTML = '<div class="muted" style="padding:12px">Không có file ghi âm khớp bộ lọc.</div>';
    return;
  }
  box.innerHTML = '';
  for (const it of list) {
    const el = document.createElement('div');
    el.className = 'item' + (state.selectedPath === it.path ? ' active' : '');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'item-check';
    cb.checked = state.checkedPaths.has(it.path);
    cb.onclick = (e) => {
      e.stopPropagation();
      if (cb.checked) state.checkedPaths.add(it.path);
      else state.checkedPaths.delete(it.path);
      updateBulkDeleteUi(list);
    };
    const body = document.createElement('div');
    body.className = 'item-body';
    const tag = it.kind === 'call' ? '📞 Cuộc gọi' : '🎤 Voice';
    const done = it.hasSummary ? '· ✅ Đã tóm tắt' : it.hasTranscript ? '· 📝 Đã chép lời' : '';
    const nameEl = document.createElement('div');
    nameEl.className = 'item-name';
    nameEl.textContent = it.displayName || it.name;
    const metaEl = document.createElement('div');
    metaEl.className = 'item-meta';
    metaEl.textContent = `${tag}  ${it.sizeMB} MB  ${fmtDate(it.mtimeMs)} ${done}`;
    body.append(nameEl, metaEl);
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'item-del';
    del.title = 'Xoá file ghi âm & bản chép lời/tóm tắt';
    del.textContent = '🗑️';
    del.onclick = (e) => {
      e.stopPropagation();
      void deleteFiles([it.path]);
    };
    el.append(cb, body, del);
    el.onclick = () => selectFile(it.path, it.displayName || it.name, it.savedRightLabel, it.savedLeftLabel);
    box.appendChild(el);
  }
}

async function loadAudioPreview(filePath) {
  const player = $('audioPlayer');
  if (!filePath || state.loadedAudioPath === filePath) return;
  try {
    const res = await window.zagi.backend.call('readAudioDataUrl', { filePath });
    if (state.selectedPath !== filePath) return;
    if (res && res.dataUrl) {
      player.src = res.dataUrl;
      player.style.display = 'block';
      state.loadedAudioPath = filePath;
    }
  } catch {
    player.style.display = 'none';
    player.removeAttribute('src');
    state.loadedAudioPath = '';
  }
}

function seekAudio(sec) {
  const player = $('audioPlayer');
  if (!player || !player.src) return;
  try {
    player.currentTime = Math.max(0, Number(sec) || 0);
    player.play().catch(() => { /* autoplay blocked */ });
  } catch { /* ignore */ }
}

async function autoFillDueDate(entry, summaryOverride) {
  if (!entry || !entry.transcript) return;
  if (state.dueTouchedFor === entry.filePath) return;
  const sum = summaryOverride !== undefined
    ? summaryOverride
    : (state.summaryText && !state.summaryText.startsWith('Bạn là trợ lý') ? state.summaryText : '');
  try {
    const res = await window.zagi.backend.call('suggestDueDate', {
      filePath: entry.filePath,
      summary: sum,
      transcript: entry.transcript,
    });
    if (state.selectedPath !== entry.filePath || state.dueTouchedFor === entry.filePath) return;
    $('taskDueInput').value = res && res.datetimeLocal ? res.datetimeLocal : '';
  } catch { /* ignore */ }
}

function renderSummary(text) {
  const sb = $('summaryBox');
  if (!text) {
    sb.className = 'text-box md-box muted';
    sb.textContent = 'Sẵn sàng! Bấm "3. Tóm tắt".';
    return;
  }
  sb.className = 'text-box md-box';
  sb.innerHTML = renderMarkdownSafe(text);
}

function renderTranscript(entry) {
  const tb = $('transcriptBox');
  tb.className = 'text-box';
  const useHl = $('highlightToggle').checked;
  if (Array.isArray(entry.segments) && entry.segments.length > 0) {
    tb.innerHTML = '';
    for (const seg of entry.segments) {
      const row = document.createElement('div');
      row.className = 'seg';
      const ts = document.createElement('button');
      ts.type = 'button';
      ts.className = 'ts';
      ts.textContent = `[${fmtTime(seg.start)}]`;
      ts.title = 'Bấm để nghe từ đoạn này';
      ts.onclick = () => seekAudio(seg.start);
      const tx = document.createElement('span');
      if (seg.speakerLabel) {
        const sp = document.createElement('strong');
        sp.textContent = `${seg.speakerLabel}: `;
        sp.style.color = seg.speaker === 'left' ? '#2563eb' : '#16a34a';
        tx.appendChild(sp);
      }
      const body = document.createElement('span');
      if (useHl) {
        body.innerHTML = highlightTranscriptHtml(seg.text);
      } else {
        body.textContent = seg.text;
      }
      tx.appendChild(body);
      row.append(ts, tx);
      tb.appendChild(row);
    }
  } else {
    if (useHl) {
      tb.innerHTML = highlightTranscriptHtml(entry.transcript);
    } else {
      tb.textContent = entry.transcript;
    }
  }
}

function renderMultiTasks() {
  const box = $('multiTaskList');
  if (!state.multiTasks.length) {
    box.innerHTML = '<div class="muted">Bấm "Quét đầu việc" sau khi có tóm tắt AI hoặc transcript.</div>';
    $('createMultiBtn').disabled = true;
    return;
  }
  box.innerHTML = '';
  for (let i = 0; i < state.multiTasks.length; i += 1) {
    const t = state.multiTasks[i];
    const row = document.createElement('div');
    row.className = 'task-check-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = t.checked !== false;
    cb.onchange = () => {
      t.checked = cb.checked;
      $('createMultiBtn').disabled = !state.multiTasks.some(x => x.checked !== false);
    };
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.value = t.title;
    inp.onchange = () => { t.title = inp.value; };
    row.append(cb, inp);
    if (t.dueDateVi) {
      const due = document.createElement('span');
      due.className = 'task-due-tag';
      due.textContent = `⏰ ${t.dueDateVi}`;
      row.appendChild(due);
    }
    box.appendChild(row);
  }
  $('createMultiBtn').disabled = !state.multiTasks.some(x => x.checked !== false);
}

function renderEntry(entry) {
  state.currentEntry = entry || null;
  state.summaryText = (entry && entry.summary) || '';
  const hasTr = Boolean(entry && entry.transcript);
  $('refineBtn').disabled = !hasTr;
  $('summarizeBtn').disabled = !hasTr;
  $('taskDueInput').disabled = !hasTr;
  $('createTaskBtn').disabled = !hasTr;
  $('toggleTaskPanelBtn').disabled = !hasTr;
  $('copyTranscriptBtn').disabled = !hasTr;
  $('copySummaryBtn').disabled = !state.summaryText;
  $('renameSpeakersBtn').disabled = !(entry && entry.stereo);
  if (entry && entry.leftLabel && entry.leftLabel !== 'Tôi (Mic)') $('leftLabelInput').value = entry.leftLabel;
  if (entry && entry.rightLabel && entry.rightLabel !== 'Khách hàng') $('rightLabelInput').value = entry.rightLabel;
  if (!hasTr) {
    $('taskDueInput').value = '';
    $('transcriptBox').className = 'text-box muted';
    $('transcriptBox').textContent = 'Chưa chép lời file này. Bấm "1. Chép lời (0 token)".';
    $('tokenInfo').textContent = '';
    $('perfBadge').textContent = '';
    $('summaryBox').className = 'text-box md-box muted';
    $('summaryBox').textContent = 'Chưa có tóm tắt AI.';
    return;
  }
  autoFillDueDate(entry);
  $('tokenInfo').textContent = `${entry.refinedAt ? '✨ Đã chuẩn hoá · ' : ''}~${entry.transcriptTokens || 0} token text`;
  $('perfBadge').textContent = entry.realtimeFactor ? `${entry.durationSec}s audio → ${entry.elapsedSec}s (${entry.realtimeFactor}× realtime)` : '';
  renderTranscript(entry);
  if (entry.displayName) $('selectedTitle').textContent = entry.displayName;
  renderSummary(entry.summary || '');
}

function selectFile(filePath, displayName, savedRightLabel, savedLeftLabel) {
  if (state.selectedPath !== filePath) {
    state.dueTouchedFor = '';
    state.multiTasks = [];
    $('taskDueInput').value = '';
    $('taskTitleInput').value = '';
    renderMultiTasks();
    if (savedRightLabel) $('rightLabelInput').value = savedRightLabel;
    if (savedLeftLabel) $('leftLabelInput').value = savedLeftLabel;
  }
  state.selectedPath = filePath;
  $('selectedTitle').textContent = displayName || filePath;
  $('transcribeBtn').disabled = !filePath;
  const found = state.history.find((h) => h.filePath === filePath) || null;
  renderEntry(found);
  renderList();
  loadAudioPreview(filePath);
}

async function loadErpProjects() {
  try {
    const res = await window.zagi.backend.call('listErpProjects');
    const projects = (res && res.projects) || [];
    state.projects = projects;
    const sel = $('taskProjectSelect');
    const cur = sel.value;
    sel.innerHTML = '<option value="">Dự án mặc định</option>';
    for (const p of projects) {
      const opt = document.createElement('option');
      opt.value = String(p.id || '');
      opt.textContent = p.name || p.title || String(p.id);
      sel.appendChild(opt);
    }
    if (cur) sel.value = cur;
  } catch { /* ignore if ERP unavailable */ }
}

async function refreshAll() {
  try {
    const [st, rec, hist] = await Promise.all([
      window.zagi.backend.call('status'),
      window.zagi.backend.call('listRecordings', { includeVoices: $('includeVoices').checked }),
      window.zagi.backend.call('getHistory'),
    ]);
    state.items = rec.items || [];
    state.history = hist.history || [];
    const aiMap = {
      antigravity: '🤖 AI: Google Antigravity',
      claude: '🤖 AI: Claude Code',
      api: '🤖 AI: API Key',
      none: '🤖 AI: Chỉ tạo prompt',
    };
    const ae = (st.aiEngine && st.aiEngine.active) || 'none';
    const ab = $('aiBadge');
    ab.className = ae === 'none' ? 'badge warn' : 'badge ok';
    ab.textContent = aiMap[ae] || aiMap.none;
    const b = $('statusBadge');
    if (st.binExists && st.ffmpegReady && st.models && st.models.ready) {
      b.className = 'badge ok';
      b.textContent = '✅ Sẵn sàng (tinyasr + Tiếng Việt)';
      $('downloadBtn').style.display = 'none';
    } else if (!st.binExists) {
      b.className = 'badge warn';
      b.textContent = '⚠️ Thiếu binary tinyasr-cli';
      $('downloadBtn').style.display = 'none';
    } else if (!st.ffmpegReady) {
      b.className = 'badge warn';
      b.textContent = '⚠️ Thiếu ffmpeg';
      $('downloadBtn').style.display = 'none';
    } else {
      b.className = 'badge warn';
      b.textContent = '⬇️ Chưa tải model Tiếng Việt';
      $('downloadBtn').style.display = 'inline-flex';
    }
    renderList();
    if (state.selectedPath) {
      const found = state.history.find((h) => h.filePath === state.selectedPath) || null;
      if (found) renderEntry(found);
    }
  } catch (err) {
    const b = $('statusBadge');
    b.className = 'badge warn';
    b.textContent = '❌ Lỗi kết nối backend';
    $('actionMsg').textContent = `❌ ${err && err.message ? err.message : err}`;
  }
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
  refreshAll();
  loadErpProjects();
  $('refreshBtn').onclick = () => { refreshAll(); loadErpProjects(); };
  $('includeVoices').onchange = refreshAll;
  $('searchInput').oninput = (e) => { state.searchQuery = e.target.value || ''; renderList(); };
  $('filterChips').onclick = (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    state.filterStatus = btn.dataset.filter || 'all';
    document.querySelectorAll('#filterChips .chip').forEach(c => c.classList.toggle('active', c === btn));
    renderList();
  };
  $('highlightToggle').onchange = () => {
    if (state.currentEntry && state.currentEntry.transcript) renderTranscript(state.currentEntry);
  };
  $('toggleTaskPanelBtn').onclick = () => {
    $('taskPanel').classList.toggle('open');
  };
  $('taskDueInput').onchange = () => {
    if (state.selectedPath) state.dueTouchedFor = state.selectedPath;
  };
  $('selectAllCheck').onchange = (e) => {
    const list = filteredItems();
    if (e.target.checked) list.forEach(it => state.checkedPaths.add(it.path));
    else list.forEach(it => state.checkedPaths.delete(it.path));
    renderList();
  };
  $('deleteSelectedBtn').onclick = () => void deleteFiles(Array.from(state.checkedPaths));
  $('batchBtn').onclick = async () => {
    $('batchBtn').disabled = true;
    $('actionMsg').textContent = '⏳ Đang chép lời hàng loạt (tối đa 10 file chưa xử lý)…';
    try {
      const r = await window.zagi.backend.call('batchTranscribe', {
        includeVoices: $('includeVoices').checked,
        limit: 10,
      });
      if (!r.total) {
        $('actionMsg').textContent = '✅ Tất cả file ghi âm đều đã được chép lời!';
      } else {
        $('actionMsg').textContent = `✅ Chép xong ${r.done.length}/${r.total} file${r.failed.length ? ` (lỗi ${r.failed.length})` : ''}.`;
      }
      await refreshAll();
    } catch (err) {
      $('actionMsg').textContent = `❌ ${err.message || err}`;
    } finally {
      $('batchBtn').disabled = false;
    }
  };
  $('downloadBtn').onclick = async () => {
    $('downloadBtn').disabled = true;
    $('actionMsg').textContent = 'Đang tải model Tiếng Việt tinyasr (~36 MB)…';
    try {
      await window.zagi.backend.call('downloadModels');
      $('actionMsg').textContent = '✅ Đã tải và giải nén model xong!';
      await refreshAll();
    } catch (err) {
      $('actionMsg').textContent = `❌ Lỗi: ${err.message || err}`;
    } finally {
      $('downloadBtn').disabled = false;
    }
  };
  $('runPathBtn').onclick = () => {
    const p = $('customPath').value.trim();
    if (!p) return;
    selectFile(p, p.split('/').pop());
    $('transcribeBtn').click();
  };
  $('transcribeBtn').onclick = async () => {
    if (!state.selectedPath) return;
    $('transcribeBtn').disabled = true;
    $('actionMsg').textContent = '⏳ Đang chuyển audio → text cục bộ bằng tinyasr…';
    try {
      const res = await window.zagi.backend.call('transcribe', {
        filePath: state.selectedPath,
        leftLabel: $('leftLabelInput').value.trim() || 'Tôi (Mic)',
        rightLabel: $('rightLabelInput').value.trim() || 'Khách hàng',
        splitStereo: true,
      });
      renderEntry(res.entry);
      $('actionMsg').textContent = `✅ Hoàn tất trong ${res.entry.elapsedSec}s (${res.entry.realtimeFactor}× realtime)!`;
      await refreshAll();
    } catch (err) {
      $('actionMsg').textContent = `❌ ${err.message || err}`;
    } finally {
      $('transcribeBtn').disabled = false;
    }
  };
  $('refineBtn').onclick = async () => {
    if (!state.currentEntry || !state.currentEntry.transcript) return;
    $('refineBtn').disabled = true;
    $('actionMsg').textContent = '⏳ Đang chuẩn hoá chính tả & từ tiếng Anh trong bản chép lời…';
    try {
      const res = await runLongJob('startRefineJob', {
        filePath: state.selectedPath,
        transcript: state.currentEntry.transcript,
      }, (sec) => {
        $('actionMsg').textContent = `⏳ Đang chuẩn hoá chính tả & từ tiếng Anh… (${sec}s)`;
      });
      if (res.mode === 'prompt_only') {
        const errHint = Array.isArray(res.errors) && res.errors.length ? ` (${res.errors[0].slice(0, 140)})` : '';
        $('actionMsg').textContent = errHint
          ? `⚠️ AI cục bộ gặp lỗi${errHint} — không chuẩn hoá được.`
          : '💡 Chưa có AI cục bộ/API Key để chuẩn hoá bản chép lời.';
        return;
      }
      if (res.entry) renderEntry(res.entry);
      $('actionMsg').textContent = `✅ Đã chuẩn hoá bản chép lời bằng ${res.model}!`;
      await refreshAll();
    } catch (err) {
      $('actionMsg').textContent = `❌ ${err.message || err}`;
    } finally {
      $('refineBtn').disabled = false;
    }
  };
  $('summarizeBtn').onclick = async () => {
    if (!state.currentEntry || !state.currentEntry.transcript) return;
    $('summarizeBtn').disabled = true;
    $('actionMsg').textContent = '⏳ Đang tóm tắt cuộc gọi (5–6 câu + nhiệm vụ tiếp theo)…';
    try {
      const res = await runLongJob('startSummarizeJob', {
        filePath: state.selectedPath,
        transcript: state.currentEntry.transcript,
      }, (sec) => {
        $('actionMsg').textContent = `⏳ Đang tóm tắt cuộc gọi (5–6 câu + nhiệm vụ tiếp theo)… (${sec}s)`;
      });
      if (res.mode === 'prompt_only') {
        state.summaryText = res.promptText;
        $('summaryBox').className = 'text-box md-box';
        $('summaryBox').textContent = res.promptText;
        const errHint = Array.isArray(res.errors) && res.errors.length ? ` (${res.errors[0].slice(0, 140)})` : '';
        $('actionMsg').textContent = errHint
          ? `⚠️ AI cục bộ gặp lỗi${errHint} — đã tạo & copy sẵn prompt bên dưới!`
          : '💡 Chưa có AI cục bộ/API Key — đã tạo & copy sẵn prompt bên dưới!';
        try { await copySafe(res.promptText); } catch { /* ignore */ }
      } else {
        state.summaryText = res.summary;
        $('copySummaryBtn').disabled = !res.summary;
        renderSummary(res.summary);
        $('actionMsg').textContent = `✅ Đã tóm tắt bằng ${res.model} (~${res.savedTextTokens} token text đầu vào)!`;
        await autoFillDueDate(state.currentEntry, res.summary);
        await refreshAll();
      }
      $('summaryBox').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (err) {
      $('actionMsg').textContent = `❌ ${err.message || err}`;
    } finally {
      $('summarizeBtn').disabled = false;
    }
  };
  $('renameSpeakersBtn').onclick = async () => {
    if (!state.currentEntry || !state.currentEntry.stereo) return;
    $('renameSpeakersBtn').disabled = true;
    try {
      const res = await window.zagi.backend.call('renameSpeakers', {
        filePath: state.selectedPath,
        leftLabel: $('leftLabelInput').value.trim() || 'Tôi (Mic)',
        rightLabel: $('rightLabelInput').value.trim() || 'Khách hàng',
      });
      renderEntry(res.entry);
      $('actionMsg').textContent = '✅ Đã cập nhật & ghi nhớ tên 2 người nói!';
      await refreshAll();
    } catch (err) {
      $('actionMsg').textContent = `❌ ${err.message || err}`;
    } finally {
      $('renameSpeakersBtn').disabled = false;
    }
  };
  $('extractTasksBtn').onclick = async () => {
    if (!state.currentEntry) return;
    try {
      const r = await window.zagi.backend.call('extractMultiTasks', {
        filePath: state.selectedPath,
        fileName: state.currentEntry.displayName || state.currentEntry.fileName,
        summary: state.summaryText && state.summaryText.startsWith('Bạn là trợ lý') ? '' : state.summaryText,
        transcript: state.currentEntry.transcript,
      });
      state.multiTasks = (r.items || []).map(x => ({ ...x, checked: true }));
      renderMultiTasks();
      $('actionMsg').textContent = `✅ Đã tách ${state.multiTasks.length} đầu việc.`;
    } catch (err) {
      $('actionMsg').textContent = `❌ ${err.message || err}`;
    }
  };
  $('createMultiBtn').onclick = async () => {
    const picked = state.multiTasks.filter(x => x.checked !== false && x.title.trim());
    if (!picked.length || !state.currentEntry) return;
    $('createMultiBtn').disabled = true;
    try {
      const r = await window.zagi.backend.call('createMultiErpTasks', {
        fileName: state.currentEntry.displayName || state.currentEntry.fileName,
        filePath: state.selectedPath,
        durationSec: Math.round(state.currentEntry.durationSec || 0),
        transcript: state.currentEntry.transcript,
        summary: state.summaryText && state.summaryText.startsWith('Bạn là trợ lý') ? '' : state.summaryText,
        projectId: $('taskProjectSelect').value || undefined,
        priority: $('taskPrioritySelect').value || 'normal',
        tasks: picked.map(x => ({
          title: x.title.trim(),
          priority: x.priority || $('taskPrioritySelect').value || 'normal',
          dueDate: x.dueDateMs || $('taskDueInput').value || undefined,
        })),
      });
      $('actionMsg').textContent = `✅ Đã tạo ${r.count} Task ERP!`;
    } catch (err) {
      $('actionMsg').textContent = `❌ ${err.message || err}`;
    } finally {
      $('createMultiBtn').disabled = false;
    }
  };
  $('createTaskBtn').onclick = async () => {
    if (!state.currentEntry || !state.currentEntry.transcript) return;
    $('createTaskBtn').disabled = true;
    $('actionMsg').textContent = '⏳ Đang tạo Task trên ERP Zagi…';
    try {
      const res = await window.zagi.backend.call('createErpTask', {
        title: $('taskTitleInput').value.trim() || undefined,
        projectId: $('taskProjectSelect').value || undefined,
        priority: $('taskPrioritySelect').value || 'normal',
        fileName: state.currentEntry.displayName || state.currentEntry.fileName,
        filePath: state.selectedPath,
        durationSec: Math.round(state.currentEntry.durationSec || 0),
        transcript: state.currentEntry.transcript,
        summary: state.summaryText && state.summaryText.startsWith('Bạn là trợ lý') ? '' : state.summaryText,
        dueDate: $('taskDueInput').value,
      });
      const dueInfo = res.dueDateVi ? ` · Hạn: ${res.dueDateVi}` : '';
      $('actionMsg').textContent = `✅ Đã tạo Task ERP: "${res.payload.title}"${dueInfo}`;
    } catch (err) {
      $('actionMsg').textContent = `❌ ${err.message || err}`;
    } finally {
      $('createTaskBtn').disabled = false;
    }
  };
  $('copyTranscriptBtn').onclick = async () => {
    if (!state.currentEntry) return;
    try {
      await copySafe(state.currentEntry.transcript || '');
      $('actionMsg').textContent = '📋 Đã copy nhanh nội dung chép lời!';
    } catch (err) {
      $('actionMsg').textContent = `❌ Không copy được: ${err.message || err}`;
    }
  };
  $('copySummaryBtn').onclick = async () => {
    if (!state.summaryText) return;
    try {
      await copySafe(state.summaryText);
      $('actionMsg').textContent = '📋 Đã copy nhanh nội dung tóm tắt!';
    } catch (err) {
      $('actionMsg').textContent = `❌ Không copy được: ${err.message || err}`;
    }
  };
});
