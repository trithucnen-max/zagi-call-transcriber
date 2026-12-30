'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const {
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
  formatRecordingDisplayName,
  segmentsToSrt,
  mergeStereoSegments,
  formatSpeakerTranscript,
} = require('./helpers');
const {
  MODEL_URLS,
  tinyasrBinPath,
  findFfmpeg,
  defaultZagiMediaRoot,
  resolveModelsDir,
  getModelStatus,
  walkAudioFiles,
  probeAudioChannels,
  convertToWav16k,
  runTinyAsr,
  downloadAndGunzip,
  audioMimeType,
  isPathInsideDir,
} = require('./asrRunner');
const {
  detectAiEngines,
  runAgyPrompt,
  runClaudePrompt,
} = require('./localAi');
const {
  extractDueDateFromText,
  toDatetimeLocalValue,
  formatDueVi,
} = require('./dueDate');

const MAX_AUDIO_PREVIEW_BYTES = 25 * 1024 * 1024;
const MAX_BATCH_FILES = 10;

// Serializes history & speakerLabels read-modify-write ops to prevent concurrent lost updates.
const historyQueue = createWriteQueue();

async function getHistoryList(ctx) {
  if (!ctx || !ctx.zagi || !ctx.zagi.storage || typeof ctx.zagi.storage.get !== 'function') return [];
  const history = await ctx.zagi.storage.get('history');
  return Array.isArray(history) ? history : [];
}

async function getSpeakerLabelMap(ctx) {
  const map = await ctx.zagi.storage.get('speakerLabels');
  return map && typeof map === 'object' ? map : {};
}

async function saveSpeakerLabelForPeer(ctx, peerId, label) {
  const cleanPeer = String(peerId || '').trim();
  const cleanLabel = String(label || '').trim();
  if (!cleanPeer || !cleanLabel || cleanLabel === 'Khách hàng') return;
  await historyQueue(async () => {
    const map = await getSpeakerLabelMap(ctx);
    map[cleanPeer] = cleanLabel;
    await ctx.zagi.storage.set('speakerLabels', map);
  });
}

function pickDisplayName(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const raw = obj.alias || obj.displayName || obj.display_name || obj.name || obj.zaloName || obj.zalo_name || '';
  return String(raw || '').trim();
}

async function resolveCallParticipants(ctx, filePath, explicitThreadId = '') {
  const baseName = path.basename(filePath || '');
  const startedMatch = /^call_[a-zA-Z0-9-]+_(\d{10,})/.exec(baseName);
  const startedAt = startedMatch ? Number(startedMatch[1]) : 0;
  const out = { accountId: parseAccountIdFromPath(filePath), callId: parseCallPeerId(baseName), threadId: String(explicitThreadId || '').trim(), rightLabel: '', leftLabel: '' };
  if (!ctx || !ctx.zagi || typeof ctx.zagi.call !== 'function' || !out.accountId) return out;
  try {
    const acc = await ctx.zagi.call('getAccount', { accountId: out.accountId });
    out.leftLabel = pickDisplayName(acc && (acc.account || acc));
  } catch { /* ignore */ }
  if (!out.threadId && out.callId) {
    try {
      const hits = await ctx.zagi.call('searchMessages', { accountId: out.accountId, q: out.callId, limit: 10 });
      const rows = Array.isArray(hits) ? hits : ((hits && (hits.results || hits.messages || hits.items)) || []);
      const hit = rows.find(m => m && (m.thread_id || m.threadId));
      if (hit) out.threadId = String(hit.thread_id || hit.threadId);
    } catch { /* ignore */ }
  }
  if (!out.threadId && out.callId) {
    try {
      const convRes = await ctx.zagi.call('listConversations', { accountId: out.accountId, type: 'user', limit: 40 });
      const convs = Array.isArray(convRes) ? convRes : ((convRes && (convRes.conversations || convRes.items || convRes.results)) || []);
      const candidates = convs.filter(c => {
        if (!c) return false;
        const ts = Number(c.last_message_time || c.lastMessageTime || 0);
        return !startedAt || !ts || ts >= startedAt - 120_000;
      }).slice(0, 25);
      for (const conv of candidates) {
        const cid = String(conv.thread_id || conv.threadId || conv.contact_id || conv.id || '').trim();
        if (!cid) continue;
        const msgQuery = { accountId: out.accountId, threadId: cid, limit: 25 };
        if (startedAt) {
          msgQuery.from = startedAt - 120_000;
          msgQuery.to = startedAt + 3 * 3600_000;
        }
        const msgRes = await ctx.zagi.call('listMessages', msgQuery).catch(() => null);
        const msgs = Array.isArray(msgRes) ? msgRes : ((msgRes && (msgRes.messages || msgRes.items || msgRes.results)) || []);
        const matched = msgs.find(m => {
          const blob = JSON.stringify(m || {});
          return blob.includes(out.callId) || blob.includes(baseName);
        });
        if (matched) {
          out.threadId = cid;
          out.rightLabel = pickDisplayName(conv);
          break;
        }
      }
    } catch { /* ignore */ }
  }
  if (out.threadId && !out.rightLabel) {
    try {
      const conv = await ctx.zagi.call('getConversation', { accountId: out.accountId, threadId: out.threadId });
      out.rightLabel = pickDisplayName(conv && (conv.conversation || conv.contact || conv));
    } catch { /* ignore */ }
  }
  return out;
}

async function runAiWithFallback(prompt, params, ctx) {
  const settings = ctx.settings || {};
  const apiKey = ((ctx.zagi.secrets && (await ctx.zagi.secrets.get('aiApiKey'))) || settings.aiApiKey || '').trim();
  const baseUrl = String(settings.aiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const apiModel = String(settings.aiModel || 'gpt-4o-mini').trim();
  const preference = (params && params.engine) || settings.aiEngine || 'auto';
  const fullPromptText = `${prompt.system}\n\n${prompt.user}`;

  const tryOrder = preference === 'antigravity' ? ['antigravity']
    : preference === 'claude' ? ['claude']
      : preference === 'api' ? ['api']
        : ['antigravity', 'claude', 'api'];

  const errors = [];
  const runAgy = (ctx.localAi && ctx.localAi.runAgyPrompt) || runAgyPrompt;
  const runClaude = (ctx.localAi && ctx.localAi.runClaudePrompt) || runClaudePrompt;
  const engines = detectAiEngines({ apiKeyConfigured: Boolean(apiKey), preference });

  for (const candidate of tryOrder) {
    if (candidate === 'antigravity' && (ctx.localAi?.runAgyPrompt || engines.antigravityReady)) {
      try {
        const out = await runAgy(fullPromptText);
        const text = String(out.text || '').trim();
        if (text) return { ok: true, text, engine: 'antigravity', model: out.model || 'Google Antigravity', usage: null, errors, fullPromptText };
      } catch (err) {
        errors.push(`Antigravity: ${err.message || err}`);
      }
    } else if (candidate === 'claude' && (ctx.localAi?.runClaudePrompt || engines.claudeReady)) {
      try {
        const out = await runClaude(fullPromptText);
        const text = String(out.text || '').trim();
        if (text) return { ok: true, text, engine: 'claude', model: out.model || 'Claude Code', usage: null, errors, fullPromptText };
      } catch (err) {
        errors.push(`Claude: ${err.message || err}`);
      }
    } else if (candidate === 'api' && apiKey) {
      try {
        const fetchFn = (ctx.zagi && ctx.zagi.http && ctx.zagi.http.fetch) ? ctx.zagi.http.fetch.bind(ctx.zagi.http) : globalThis.fetch;
        const res = await fetchFn(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model: apiModel,
            temperature: 0.2,
            messages: [
              { role: 'system', content: prompt.system },
              { role: 'user', content: prompt.user },
            ],
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error((data && data.error && data.error.message) || `HTTP ${res.status}`);
        const text = String((((data.choices || [])[0] || {}).message || {}).content || '').trim();
        if (!text) throw new Error('API không trả về nội dung.');
        return { ok: true, text, engine: 'api', model: apiModel, usage: data.usage || null, errors, fullPromptText };
      } catch (err) {
        errors.push(`API: ${err.message || err}`);
      }
    }
  }
  return { ok: false, text: '', engine: '', model: '', usage: null, errors, fullPromptText };
}

// In-memory async job registry so long AI calls never hit Zagi's 30s RPC timeout.
const asyncJobs = new Map();

function createAsyncJob(runner) {
  const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const rec = { jobId, status: 'running', startedAt: Date.now(), result: null, error: '' };
  asyncJobs.set(jobId, rec);
  if (asyncJobs.size > 50) {
    const oldest = asyncJobs.keys().next().value;
    if (oldest) asyncJobs.delete(oldest);
  }
  Promise.resolve()
    .then(runner)
    .then((result) => { rec.status = 'done'; rec.result = result; })
    .catch((err) => { rec.status = 'error'; rec.error = String((err && err.message) || err); });
  return { ok: true, jobId, status: 'running' };
}

const commands = {
  async getJob(params) {
    const jobId = String((params && params.jobId) || '').trim();
    const rec = asyncJobs.get(jobId);
    if (!rec) return { ok: false, status: 'missing', error: 'Không tìm thấy tác vụ.' };
    return {
      ok: true,
      jobId: rec.jobId,
      status: rec.status,
      elapsedSec: Math.round((Date.now() - rec.startedAt) / 1000),
      result: rec.result,
      error: rec.error,
    };
  },

  async startSummarizeJob(params, ctx) {
    return createAsyncJob(() => commands.summarize(params, ctx));
  },

  async startRefineJob(params, ctx) {
    return createAsyncJob(() => commands.refineTranscript(params, ctx));
  },
  async status(_params, ctx) {
    const bin = tinyasrBinPath();
    const binExists = fs.existsSync(bin);
    const ffmpeg = findFfmpeg();
    const models = getModelStatus(ctx);
    const mediaRoot = defaultZagiMediaRoot();
    const history = await getHistoryList(ctx);
    const settings = ctx.settings || {};
    const apiKey = ((ctx.zagi.secrets && (await ctx.zagi.secrets.get('aiApiKey'))) || settings.aiApiKey || '').trim();
    const aiEngine = detectAiEngines({
      apiKeyConfigured: Boolean(apiKey),
      preference: settings.aiEngine || 'auto',
    });
    return {
      ok: true,
      binExists,
      binPath: bin,
      ffmpegReady: Boolean(ffmpeg),
      ffmpegPath: ffmpeg,
      models,
      aiEngine,
      autoTranscribeCalls: Boolean(settings.autoTranscribeCalls),
      mediaRoot,
      mediaRootExists: fs.existsSync(mediaRoot),
      historyCount: history.length,
    };
  },

  async downloadModels(_params, ctx) {
    const dir = resolveModelsDir(ctx);
    fs.mkdirSync(dir, { recursive: true });
    // Use native Node fetch (not ctx.zagi.http.fetch, which caps responses at 5 MB and returns { status, base64 }).
    const fetchFn = globalThis.fetch;
    const results = [];
    for (const [name, urls] of Object.entries(MODEL_URLS)) {
      const dest = path.join(dir, name);
      if (fs.existsSync(dest) && fs.statSync(dest).size > 1024) {
        results.push({ name, skipped: true, sizeMB: +(fs.statSync(dest).size / 1024 / 1024).toFixed(2) });
        continue;
      }
      const dl = await downloadAndGunzip(urls, dest, fetchFn);
      results.push({ name, skipped: false, sizeMB: +(dl.sizeBytes / 1024 / 1024).toFixed(2) });
    }
    return { ok: true, results, models: getModelStatus(ctx) };
  },

  async listRecordings(params, ctx) {
    const mediaRoot = defaultZagiMediaRoot();
    const accountId = params && params.accountId ? String(params.accountId).trim() : '';
    const includeVoices = Boolean(params && params.includeVoices === true);
    const roots = [];
    if (accountId && fs.existsSync(path.join(mediaRoot, accountId))) {
      roots.push(path.join(mediaRoot, accountId));
    } else if (fs.existsSync(mediaRoot)) {
      roots.push(mediaRoot);
    }
    const items = [];
    for (const r of roots) {
      walkAudioFiles(r, 250, items, { onlyCalls: !includeVoices });
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const [history, speakerLabels] = await Promise.all([
      getHistoryList(ctx),
      getSpeakerLabelMap(ctx),
    ]);
    const byPath = new Map(history.map(h => [h.filePath, h]));
    const resolvedItems = await Promise.all(items.slice(0, 100).map(async (it) => {
      const prev = byPath.get(it.path);
      const peerId = parseCallPeerId(it.name);
      let remembered = (peerId && speakerLabels[peerId]) || '';
      let resolvedLeft = (prev && prev.leftLabel) || '';
      if ((!remembered || remembered === 'Khách hàng') && it.kind === 'call' && peerId) {
        const info = await resolveCallParticipants(ctx, it.path);
        if (info.rightLabel) {
          remembered = info.rightLabel;
          await saveSpeakerLabelForPeer(ctx, peerId, remembered);
        }
        if (!resolvedLeft && info.leftLabel) resolvedLeft = info.leftLabel;
      }
      const label = (prev && prev.rightLabel && prev.rightLabel !== 'Khách hàng')
        ? prev.rightLabel
        : (remembered || (it.kind === 'call' ? 'Cuoc_goi' : 'Voice'));
      const displayName = (prev && prev.rightLabel && prev.rightLabel !== 'Khách hàng' && prev.displayName)
        ? prev.displayName
        : formatRecordingDisplayName(label, it.mtimeMs);
      return {
        ...it,
        id: fileIdOf(it.path),
        peerId,
        displayName,
        savedRightLabel: remembered,
        savedLeftLabel: resolvedLeft,
        hasTranscript: Boolean(prev && prev.transcript),
        hasSummary: Boolean(prev && prev.summary),
      };
    }));
    return { ok: true, mediaRoot, items: resolvedItems };
  },

  async readAudioDataUrl(params, ctx) {
    const filePath = String((params && params.filePath) || '').trim();
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error('Không tìm thấy file ghi âm.');
    }
    const mediaRoot = defaultZagiMediaRoot();
    const history = await getHistoryList(ctx);
    const inHistory = history.some(h => h.filePath === filePath);
    if (!isPathInsideDir(filePath, mediaRoot) && !inHistory) {
      throw new Error('Không được phép phát file ngoài thư mục ghi âm Zagi.');
    }
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > MAX_AUDIO_PREVIEW_BYTES) {
      throw new Error('File ghi âm quá lớn để phát trực tiếp (>25 MB).');
    }
    const mime = audioMimeType(filePath);
    const data = fs.readFileSync(filePath).toString('base64');
    return { ok: true, dataUrl: `data:${mime};base64,${data}`, sizeBytes: st.size };
  },

  async transcribe(params, ctx) {
    const filePath = String((params && params.filePath) || '').trim();
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error('Không tìm thấy file ghi âm.');
    }
    const models = getModelStatus(ctx);
    if (!models.ready) {
      throw new Error('Chưa tải model Tiếng Việt tinyasr (vi.tzf & silero_vad.onnx). Bấm "Tải model (36 MB)" trước.');
    }
    const settings = ctx.settings || {};
    const lang = (params && params.lang) || settings.lang || 'vi';
    const threads = (params && params.threads) || settings.threads || 4;
    const baseName = path.basename(filePath);
    const peerId = parseCallPeerId(baseName);
    const speakerLabels = await getSpeakerLabelMap(ctx);
    const explicitRight = String((params && params.rightLabel) || '').trim();
    const explicitLeft = String((params && params.leftLabel) || '').trim();
    const explicitThreadId = String((params && params.threadId) || '').trim();
    let rightLabel = explicitRight;
    let leftLabel = explicitLeft;
    const needRight = !rightLabel || rightLabel === 'Khách hàng';
    const needLeft = !leftLabel || leftLabel === 'Tôi (Mic)';
    let resolved = null;
    if (needRight || needLeft) {
      resolved = await resolveCallParticipants(ctx, filePath, explicitThreadId);
    }
    if (needRight) {
      rightLabel = (peerId && speakerLabels[peerId])
        || (resolved && resolved.rightLabel)
        || 'Khách hàng';
    }
    if (needLeft) {
      leftLabel = (resolved && resolved.leftLabel) || 'Tôi (Mic)';
    }
    const splitStereo = (params && params.splitStereo !== false) && probeAudioChannels(filePath) >= 2;
    const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const tmpFiles = [];
    try {
      const asrPath = path.join(models.dir, 'vi.tzf');
      const vadPath = path.join(models.dir, 'silero_vad.onnx');
      const paraPath = path.join(models.dir, 'tinypar.tpar');
      const fileMtimeMs = (() => { try { return fs.statSync(filePath).mtimeMs; } catch { return Date.now(); } })();
      const displayName = formatRecordingDisplayName(rightLabel, fileMtimeMs);
      let entry;

      if (splitStereo) {
        const wavL = path.join(os.tmpdir(), `zagi_tinyasr_${stamp}_L.wav`);
        const wavR = path.join(os.tmpdir(), `zagi_tinyasr_${stamp}_R.wav`);
        tmpFiles.push(wavL, wavR);
        convertToWav16k(filePath, wavL, 0);
        convertToWav16k(filePath, wavR, 1);
        const resL = runTinyAsr({ wavPath: wavL, asrPath, vadPath, paraPath, lang, threads });
        const resR = runTinyAsr({ wavPath: wavR, asrPath, vadPath, paraPath, lang, threads });
        const merged = mergeStereoSegments(resL.segments, resR.segments, leftLabel, rightLabel);
        const transcript = formatSpeakerTranscript(merged, leftLabel, rightLabel);
        const elapsedSec = +((resL.elapsedSec || 0) + (resR.elapsedSec || 0)).toFixed(2);
        const durationSec = Math.max(resL.durationSec || 0, resR.durationSec || 0);
        entry = {
          id: fileIdOf(filePath),
          filePath,
          fileName: baseName,
          peerId,
          displayName,
          lang: resL.lang || lang,
          stereo: true,
          leftLabel,
          rightLabel,
          durationSec,
          elapsedSec,
          realtimeFactor: elapsedSec > 0 ? +(durationSec / elapsedSec).toFixed(1) : 0,
          transcript,
          segments: merged,
          transcriptTokens: estimateTokens(transcript),
          summary: '',
          createdAt: Date.now(),
        };
      } else {
        const tmpWav = path.join(os.tmpdir(), `zagi_tinyasr_${stamp}.wav`);
        tmpFiles.push(tmpWav);
        convertToWav16k(filePath, tmpWav, null);
        const result = runTinyAsr({ wavPath: tmpWav, asrPath, vadPath, paraPath, lang, threads });
        entry = {
          id: fileIdOf(filePath),
          filePath,
          fileName: baseName,
          peerId,
          displayName,
          lang: result.lang,
          stereo: false,
          leftLabel,
          rightLabel,
          durationSec: result.durationSec,
          elapsedSec: result.elapsedSec,
          realtimeFactor: result.realtimeFactor,
          transcript: result.text,
          segments: result.segments,
          transcriptTokens: estimateTokens(result.text),
          summary: '',
          createdAt: Date.now(),
        };
      }

      if (peerId && rightLabel && rightLabel !== 'Khách hàng') {
        await saveSpeakerLabelForPeer(ctx, peerId, rightLabel);
      }

      await historyQueue(async () => {
        const history = (await getHistoryList(ctx)).filter(h => h.filePath !== filePath);
        history.unshift(entry);
        await ctx.zagi.storage.set('history', history.slice(0, 200));
      });

      return { ok: true, entry };
    } finally {
      for (const f of tmpFiles) {
        try { fs.unlinkSync(f); } catch { /* ignore */ }
      }
    }
  },

  async batchTranscribe(params, ctx) {
    const requested = Array.isArray(params && params.filePaths) ? params.filePaths : [];
    const maxItems = Math.max(1, Math.min(MAX_BATCH_FILES, Number((params && params.limit) || MAX_BATCH_FILES)));
    let targets = requested.map(p => String(p || '').trim()).filter(Boolean).slice(0, maxItems);
    if (!targets.length) {
      const rec = await commands.listRecordings({ includeVoices: Boolean(params && params.includeVoices) }, ctx);
      targets = (rec.items || []).filter(it => !it.hasTranscript).slice(0, maxItems).map(it => it.path);
    }
    const done = [];
    const failed = [];
    for (const filePath of targets) {
      try {
        const res = await commands.transcribe({ filePath, splitStereo: true }, ctx);
        done.push({ filePath, displayName: res.entry.displayName, elapsedSec: res.entry.elapsedSec });
      } catch (err) {
        failed.push({ filePath, error: String((err && err.message) || err) });
      }
    }
    return { ok: true, total: targets.length, done, failed };
  },

  async renameSpeakers(params, ctx) {
    const filePath = String((params && params.filePath) || '').trim();
    const leftLabel = String((params && params.leftLabel) || 'Tôi (Mic)').trim() || 'Tôi (Mic)';
    const rightLabel = String((params && params.rightLabel) || 'Khách hàng').trim() || 'Khách hàng';
    let updatedEntry = null;
    await historyQueue(async () => {
      const history = await getHistoryList(ctx);
      const idx = history.findIndex(h => h.filePath === filePath);
      if (idx < 0) throw new Error('Chưa có transcript cho file này.');
      const cur = history[idx];
      const updatedSegments = (Array.isArray(cur.segments) ? cur.segments : []).map((s) => (
        s.speaker === 'left' ? { ...s, speakerLabel: leftLabel }
          : s.speaker === 'right' ? { ...s, speakerLabel: rightLabel }
            : s
      ));
      const transcript = cur.stereo
        ? formatSpeakerTranscript(updatedSegments, leftLabel, rightLabel)
        : cur.transcript;
      const fileMtimeMs = (() => { try { return fs.statSync(filePath).mtimeMs; } catch { return cur.createdAt || Date.now(); } })();
      updatedEntry = {
        ...cur,
        displayName: formatRecordingDisplayName(rightLabel, fileMtimeMs),
        leftLabel,
        rightLabel,
        segments: updatedSegments,
        transcript,
        transcriptTokens: estimateTokens(transcript),
      };
      history[idx] = updatedEntry;
      await ctx.zagi.storage.set('history', history);
    });
    const peerId = (updatedEntry && updatedEntry.peerId) || parseCallPeerId(path.basename(filePath));
    if (peerId && rightLabel !== 'Khách hàng') {
      await saveSpeakerLabelForPeer(ctx, peerId, rightLabel);
    }
    return { ok: true, entry: updatedEntry };
  },

  async refineTranscript(params, ctx) {
    const transcript = String((params && params.transcript) || '').trim();
    const filePath = String((params && params.filePath) || '').trim();
    if (!transcript) throw new Error('Chưa có bản chép lời để chuẩn hoá.');
    const prompt = buildRefinePrompt(transcript);
    const res = await runAiWithFallback(prompt, params, ctx);
    if (!res.ok || !res.text) {
      return {
        ok: true,
        mode: 'prompt_only',
        promptText: res.fullPromptText,
        errors: res.errors,
      };
    }
    const cleanText = res.text.replace(/^```[\w-]*\s*\n?|\n?```$/g, '').trim();
    let updatedEntry = null;
    if (filePath) {
      await historyQueue(async () => {
        const history = await getHistoryList(ctx);
        const updated = history.map((h) => {
          if (h.filePath !== filePath) return h;
          updatedEntry = {
            ...h,
            rawTranscript: h.rawTranscript || h.transcript,
            transcript: cleanText,
            segments: parseRefinedSegments(cleanText, h.segments),
            transcriptTokens: estimateTokens(cleanText),
            refinedModel: res.model,
            refinedAt: Date.now(),
          };
          return updatedEntry;
        });
        await ctx.zagi.storage.set('history', updated);
      });
    }
    return {
      ok: true,
      mode: 'ai',
      engine: res.engine,
      model: res.model,
      transcript: cleanText,
      entry: updatedEntry,
    };
  },

  async summarize(params, ctx) {
    const transcript = String((params && params.transcript) || '').trim();
    const filePath = String((params && params.filePath) || '').trim();
    if (!transcript) throw new Error('Chưa có nội dung text (transcript) để tóm tắt.');
    const settings = ctx.settings || {};
    const prompt = buildSummaryPrompt(transcript, (params && params.customPrompt) || settings.summaryPrompt);
    const res = await runAiWithFallback(prompt, params, ctx);
    if (!res.ok || !res.text) {
      return {
        ok: true,
        mode: 'prompt_only',
        promptText: res.fullPromptText,
        tokens: estimateTokens(transcript),
        errors: res.errors,
      };
    }
    const summary = res.text;
    if (filePath) {
      await historyQueue(async () => {
        const history = await getHistoryList(ctx);
        const updated = history.map(h => h.filePath === filePath ? { ...h, summary, summaryModel: res.model, summarizedAt: Date.now() } : h);
        await ctx.zagi.storage.set('history', updated);
      });
    }
    return {
      ok: true,
      mode: 'ai',
      engine: res.engine,
      model: res.model,
      summary,
      usage: res.usage,
      savedTextTokens: estimateTokens(transcript),
    };
  },

  async getTranscript(params, ctx) {
    const filePath = String((params && params.filePath) || '').trim();
    if (!filePath) return { ok: true, entry: null };
    const history = await getHistoryList(ctx);
    const entry = history.find(h => h.filePath === filePath) || null;
    return { ok: true, entry };
  },

  async exportSrt(params, ctx) {
    const filePath = String((params && params.filePath) || '').trim();
    let segments = Array.isArray(params && params.segments) ? params.segments : null;
    if (!segments && filePath) {
      const history = await getHistoryList(ctx);
      const found = history.find(h => h.filePath === filePath);
      segments = found && found.segments;
    }
    const srt = segmentsToSrt(segments || []);
    if (!srt) throw new Error('Chưa có dữ liệu mốc thời gian để xuất .SRT.');
    return { ok: true, srt };
  },

  async saveCrmNote(params, ctx) {
    const accountId = String((params && params.accountId) || '').trim();
    const contactId = String((params && params.contactId) || '').trim();
    if (!accountId || !contactId) {
      throw new Error('Thiếu accountId hoặc contactId của khách hàng.');
    }
    const content = formatCrmNoteContent({
      fileName: params && params.fileName,
      transcript: params && params.transcript,
      summary: params && params.summary,
      durationSec: params && params.durationSec,
    });
    if (!content) throw new Error('Không có nội dung transcript hoặc tóm tắt để lưu.');
    const res = await ctx.zagi.call('createCrmNote', { accountId, contactId, content });
    return { ok: true, noteId: res && res.id, chars: content.length };
  },

  async listErpProjects(_params, ctx) {
    const res = await ctx.zagi.call('listErpProjects', { archived: false });
    const projects = Array.isArray(res) ? res : (res && Array.isArray(res.projects) ? res.projects : []);
    return { ok: true, projects };
  },

  async suggestDueDate(params, ctx) {
    const filePath = String((params && params.filePath) || '').trim();
    let summary = String((params && params.summary) || '').trim();
    let transcript = String((params && params.transcript) || '').trim();
    if (!summary && !transcript && filePath) {
      const history = await getHistoryList(ctx);
      const found = history.find(h => h.filePath === filePath);
      if (found) {
        summary = String(found.summary || '').trim();
        transcript = String(found.transcript || '').trim();
      }
    }
    const sourceText = summary || transcript;
    const hit = sourceText ? extractDueDateFromText(sourceText) : null;
    if (!hit) return { ok: true, dueMs: null, datetimeLocal: '', displayVi: '', matchedText: '' };
    return {
      ok: true,
      dueMs: hit.dueAt,
      datetimeLocal: toDatetimeLocalValue(hit.dueAt),
      displayVi: formatDueVi(hit.dueAt),
      matchedText: hit.matchedText,
    };
  },

  async extractMultiTasks(params, ctx) {
    const filePath = String((params && params.filePath) || '').trim();
    let summary = String((params && params.summary) || '').trim();
    let transcript = String((params && params.transcript) || '').trim();
    let fileName = String((params && params.fileName) || '').trim();
    if (!summary && !transcript && filePath) {
      const history = await getHistoryList(ctx);
      const found = history.find(h => h.filePath === filePath);
      if (found) {
        summary = String(found.summary || '').trim();
        transcript = String(found.transcript || '').trim();
        fileName = fileName || found.displayName || found.fileName;
      }
    }
    const items = extractActionItems({ summary, transcript, fileName });
    return { ok: true, items };
  },

  async createErpTask(params, ctx) {
    const settings = ctx.settings || {};
    let filePath = String((params && params.filePath) || '').trim();
    let durationSec = params && params.durationSec;
    if ((!filePath || !durationSec) && params && params.fileName) {
      const history = await getHistoryList(ctx);
      const found = history.find(h => h.filePath === filePath || h.displayName === params.fileName || h.fileName === params.fileName);
      if (found) {
        if (!filePath) filePath = found.filePath || '';
        if (!durationSec) durationSec = found.durationSec;
      }
    }
    const payload = extractTaskDraft({
      title: params && params.title,
      fileName: params && params.fileName,
      filePath,
      durationSec,
      transcript: params && params.transcript,
      summary: params && params.summary,
      defaultProjectId: (params && params.projectId) || settings.defaultErpProjectId || '',
      priority: params && params.priority,
      dueDate: params ? params.dueDate : undefined,
    });
    if (!payload.description) {
      throw new Error('Chưa có transcript hoặc tóm tắt để tạo Task ERP.');
    }
    const res = await ctx.zagi.call('createErpTask', payload);
    return {
      ok: true,
      task: res,
      payload,
      dueDateMs: payload.due_date || null,
      dueDateVi: payload.due_date ? formatDueVi(payload.due_date) : '',
    };
  },

  async createMultiErpTasks(params, ctx) {
    const list = Array.isArray(params && params.tasks) ? params.tasks : [];
    if (!list.length) throw new Error('Chưa chọn đầu việc nào để tạo Task ERP.');
    const created = [];
    for (const item of list.slice(0, 10)) {
      const res = await commands.createErpTask({
        title: item.title,
        priority: item.priority || (params && params.priority),
        projectId: item.projectId || (params && params.projectId),
        dueDate: item.dueDate !== undefined ? item.dueDate : (params && params.dueDate),
        fileName: params && params.fileName,
        transcript: params && params.transcript,
        summary: params && params.summary,
      }, ctx);
      created.push(res.payload);
    }
    return { ok: true, count: created.length, tasks: created };
  },

  async getHistory(_params, ctx) {
    const history = await getHistoryList(ctx);
    return { ok: true, history };
  },

  async copyText(params) {
    const text = String((params && params.text) || '');
    if (!text) throw new Error('Không có nội dung để copy.');
    if (process.platform === 'darwin') {
      const r = childProcess.spawnSync('pbcopy', [], { input: text, encoding: 'utf8', timeout: 5000 });
      if (r.status !== 0) throw new Error('pbcopy thất bại');
    } else if (process.platform === 'win32') {
      const r = childProcess.spawnSync('clip', [], { input: text, encoding: 'utf8', windowsHide: true, timeout: 5000 });
      if (r.status !== 0) throw new Error('clip thất bại');
    } else {
      const r = childProcess.spawnSync('xclip', ['-selection', 'clipboard'], { input: text, encoding: 'utf8', timeout: 5000 });
      if (r.status !== 0) throw new Error('Không có công cụ clipboard (cài xclip).');
    }
    return { ok: true, chars: text.length };
  },

  async deleteHistoryItem(params, ctx) {
    const id = String((params && params.id) || '');
    let history = [];
    await historyQueue(async () => {
      history = (await getHistoryList(ctx)).filter(h => h.id !== id);
      await ctx.zagi.storage.set('history', history);
    });
    return { ok: true, history };
  },

  async deleteRecordings(params, ctx) {
    const rawPaths = Array.isArray(params && params.filePaths) ? params.filePaths : [];
    const targets = [...new Set(rawPaths.map(p => String(p || '').trim()).filter(Boolean))];
    if (!targets.length) throw new Error('Chưa chọn file ghi âm nào để xoá.');
    const mediaRoot = defaultZagiMediaRoot();
    let deletedCount = 0;
    let remainingHistory = [];
    const skipDbSync = Boolean(params && params.skipDbSync);
    await historyQueue(async () => {
      const history = await getHistoryList(ctx);
      const historySet = new Set(history.map(h => h.filePath));
      const allowed = new Set();
      for (const filePath of targets) {
        const insideMedia = isPathInsideDir(filePath, mediaRoot);
        const inHistory = historySet.has(filePath);
        if (!insideMedia && !inHistory) continue;
        allowed.add(filePath);
        // Best-effort sync delete with Zagi DB when initiated from the plugin UI
        if (!skipDbSync && insideMedia && ctx && ctx.zagi && typeof ctx.zagi.call === 'function') {
          try {
            const info = await resolveCallParticipants(ctx, filePath);
            if (info.accountId && info.threadId && info.callId) {
              const msgRes = await ctx.zagi.call('listMessages', { accountId: info.accountId, threadId: info.threadId, limit: 40 }).catch(() => null);
              const msgs = Array.isArray(msgRes) ? msgRes : ((msgRes && (msgRes.messages || msgRes.items || msgRes.results)) || []);
              const matched = msgs.find(m => m && (m.type === 'call.recording' || m.msg_type === 'call.recording' || JSON.stringify(m).includes(info.callId)));
              const msgId = matched && (matched.msg_id || matched.msgId || matched.id);
              if (msgId) {
                await ctx.zagi.call('deleteMessageForMe', { accountId: info.accountId, threadId: info.threadId, msgId }).catch(() => null);
              }
            }
          } catch { /* ignore if permission not granted or already deleted */ }
        }
        if (insideMedia && fs.existsSync(filePath)) {
          try { fs.unlinkSync(filePath); } catch { /* ignore */ }
        }
        deletedCount += 1;
      }
      remainingHistory = history.filter(h => !allowed.has(h.filePath));
      await ctx.zagi.storage.set('history', remainingHistory);
    });
    return { ok: true, deletedCount, history: remainingHistory };
  },
};

const nodes = {
  /** Workflow node: call-transcriber.audioToText */
  'call-transcriber.audioToText': async (cfg, _run, ctx) => {
    const filePath = String((cfg && cfg.filePath) || '').trim();
    if (!filePath) {
      throw new Error('Node Chép lời ghi âm thiếu đường dẫn file (filePath).');
    }
    const trRes = await commands.transcribe(
      { filePath, lang: cfg && cfg.lang, threads: cfg && cfg.threads },
      ctx
    );
    const entry = trRes.entry;
    let text = entry.transcript;
    if (cfg && cfg.refine && text) {
      const refRes = await commands.refineTranscript({ filePath, transcript: text }, ctx);
      if (refRes.mode === 'ai' && refRes.transcript) text = refRes.transcript;
    }
    let summary = '';
    if (cfg && cfg.summarize && text) {
      const sumRes = await commands.summarize(
        { filePath, transcript: text, customPrompt: cfg.customPrompt },
        ctx
      );
      summary = sumRes.mode === 'ai' ? sumRes.summary : '';
    }
    return {
      ok: true,
      filePath,
      fileName: entry.fileName,
      displayName: entry.displayName,
      lang: entry.lang,
      text,
      segments: entry.segments,
      durationSec: entry.durationSec,
      elapsedSec: entry.elapsedSec,
      realtimeFactor: entry.realtimeFactor,
      transcriptTokens: entry.transcriptTokens,
      summary,
    };
  },

  /** Workflow node: call-transcriber.refineTranscript */
  'call-transcriber.refineTranscript': async (cfg, _run, ctx) => {
    const transcript = String((cfg && cfg.transcript) || '').trim();
    if (!transcript) throw new Error('Node Chuẩn hoá bản chép lời thiếu nội dung transcript.');
    const res = await commands.refineTranscript({
      filePath: cfg && cfg.filePath,
      transcript,
    }, ctx);
    return {
      ok: true,
      transcript: res.mode === 'ai' ? res.transcript : transcript,
      model: res.model || '',
      mode: res.mode,
    };
  },

  /** Workflow node: call-transcriber.summarizeCall */
  'call-transcriber.summarizeCall': async (cfg, _run, ctx) => {
    const transcript = String((cfg && cfg.transcript) || '').trim();
    if (!transcript) throw new Error('Node Tóm tắt cuộc gọi thiếu nội dung transcript.');
    const res = await commands.summarize({
      filePath: cfg && cfg.filePath,
      transcript,
      customPrompt: cfg && cfg.customPrompt,
    }, ctx);
    const summary = res.mode === 'ai' ? res.summary : '';
    const dueHit = summary ? extractDueDateFromText(summary) : extractDueDateFromText(transcript);
    return {
      ok: true,
      summary,
      dueDateMs: dueHit ? dueHit.dueAt : null,
      dueDateVi: dueHit ? formatDueVi(dueHit.dueAt) : '',
      model: res.model || '',
      mode: res.mode,
    };
  },

  /** Workflow node: call-transcriber.extractTasks */
  'call-transcriber.extractTasks': async (cfg, _run, ctx) => {
    const res = await commands.extractMultiTasks({
      summary: cfg && cfg.summary,
      transcript: cfg && cfg.transcript,
      fileName: cfg && cfg.fileName,
    }, ctx);
    const tasks = res.items || [];
    return { ok: true, tasks, count: tasks.length };
  },
};

/** Public REST API routes mounted at /api/v1/plugins/io.github.trithucnen-max.call-transcriber/* */
const routes = {
  'GET /status': async (_req, ctx) => commands.status({}, ctx),
  'GET /recordings': async (req, ctx) => commands.listRecordings({
    accountId: req && req.query && req.query.accountId,
    includeVoices: req && req.query && String(req.query.includeVoices) === 'true',
  }, ctx),
  'POST /transcribe': async (req, ctx) => commands.transcribe((req && req.body) || {}, ctx),
  'POST /refine': async (req, ctx) => commands.refineTranscript((req && req.body) || {}, ctx),
  'POST /summarize': async (req, ctx) => commands.summarize((req && req.body) || {}, ctx),
  'POST /extract-tasks': async (req, ctx) => commands.extractMultiTasks((req && req.body) || {}, ctx),
};

module.exports = {
  async activate(ctx) {
    if (ctx && ctx.zagi && ctx.zagi.events && typeof ctx.zagi.events.on === 'function') {
      ctx.zagi.events.on('event:callRecording', async (ev) => {
        if (!ctx.settings || !ctx.settings.autoTranscribeCalls) return;
        const msg = ev && ev.message;
        if (!msg) return;
        let lp = {};
        try { lp = typeof msg.local_paths === 'string' ? JSON.parse(msg.local_paths || '{}') : (msg.local_paths || {}); } catch { lp = {}; }
        const filePath = String(lp.main || lp.file || lp.voice || '').trim();
        if (!filePath || !fs.existsSync(filePath)) return;
        const threadId = String(msg.thread_id || msg.threadId || '').trim();
        try {
          await commands.transcribe({ filePath, threadId, splitStereo: true }, ctx);
        } catch { /* silent background failure */ }
      });
    }
  },
  commands,
  nodes,
  routes,
};
