'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const childProcess = require('node:child_process');
const { isCallRecordingPath, isVoiceMessagePath } = require('./helpers');

const AUDIO_EXTS = new Set(['.webm', '.wav', '.m4a', '.mp3', '.ogg', '.opus', '.flac', '.aac']);
const MODEL_URLS = {
  'vi.tzf': [
    'https://raw.githubusercontent.com/dkaraush/tinyasr/main/models/vi.tzf.gz',
    'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/vi.tzf.gz',
  ],
  'silero_vad.onnx': [
    'https://raw.githubusercontent.com/dkaraush/tinyasr/main/models/silero_vad.onnx.gz',
    'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/silero_vad.onnx.gz',
  ],
  'tinypar.tpar': [
    'https://raw.githubusercontent.com/dkaraush/tinyasr/main/models/tinypar.tpar.gz',
    'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/tinypar.tpar.gz',
  ],
};

function pluginRoot() {
  return path.resolve(__dirname, '..');
}

function tinyasrBinPath() {
  const exe = process.platform === 'win32' ? 'tinyasr-cli.exe' : 'tinyasr-cli';
  return path.join(pluginRoot(), 'bin', exe);
}

function findFfmpeg() {
  const candidates = process.platform === 'darwin'
    ? ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg']
    : ['ffmpeg'];
  for (const bin of candidates) {
    try {
      const r = childProcess.spawnSync(bin, ['-version'], { stdio: 'ignore', windowsHide: true, timeout: 3000 });
      if (r.status === 0) return bin;
    } catch { /* try next */ }
  }
  return '';
}

function findFfprobe() {
  const candidates = process.platform === 'darwin'
    ? ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', 'ffprobe']
    : ['ffprobe'];
  for (const bin of candidates) {
    try {
      const r = childProcess.spawnSync(bin, ['-version'], { stdio: 'ignore', windowsHide: true, timeout: 3000 });
      if (r.status === 0) return bin;
    } catch { /* try next */ }
  }
  return '';
}

function defaultZagiMediaRoot() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Zagi', 'media');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || os.homedir(), 'Zagi', 'media');
  }
  return path.join(os.homedir(), '.config', 'Zagi', 'media');
}

function resolveModelsDir(ctx) {
  const base = (ctx && ctx.dataDir) || path.join(pluginRoot(), '.data');
  return path.join(base, 'models');
}

function getModelStatus(ctx) {
  const dir = resolveModelsDir(ctx);
  const files = Object.keys(MODEL_URLS).map((name) => {
    const p = path.join(dir, name);
    let size = 0;
    let exists = false;
    try {
      const st = fs.statSync(p);
      exists = st.isFile() && st.size > 1024;
      size = st.size;
    } catch { /* missing */ }
    return { name, path: p, exists, sizeMB: +(size / 1024 / 1024).toFixed(2) };
  });
  const requiredOk = files.filter(f => f.name !== 'tinypar.tpar').every(f => f.exists);
  return { dir, files, ready: requiredOk };
}

function walkAudioFiles(dir, maxFiles = 200, out = [], opts = {}) {
  if (out.length >= maxFiles) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const ent of entries) {
    if (out.length >= maxFiles) break;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkAudioFiles(full, maxFiles, out, opts);
      continue;
    }
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (!AUDIO_EXTS.has(ext)) continue;
    const isCall = isCallRecordingPath(full, ent.name);
    const isVoice = isVoiceMessagePath(full, ent.name);
    if (opts.onlyCalls ? !isCall : (!isCall && !isVoice)) continue;
    try {
      const st = fs.statSync(full);
      if (st.size < 256) continue;
      out.push({
        path: full,
        name: ent.name,
        ext,
        kind: isCall ? 'call' : 'voice',
        sizeBytes: st.size,
        sizeMB: +(st.size / 1024 / 1024).toFixed(2),
        mtimeMs: Math.round(st.mtimeMs),
      });
    } catch { /* ignore unreadable */ }
  }
  return out;
}

function probeAudioChannels(inputPath) {
  const ffprobe = findFfprobe();
  if (!ffprobe) return 1;
  try {
    const r = childProcess.spawnSync(
      ffprobe,
      ['-v', 'quiet', '-select_streams', 'a:0', '-show_entries', 'stream=channels', '-of', 'default=noprint_wrappers=1:nokey=1', inputPath],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }
    );
    const n = parseInt(String(r.stdout || '').trim(), 10);
    return Number.isFinite(n) && n >= 1 ? n : 1;
  } catch {
    return 1;
  }
}

function convertToWav16k(inputPath, outWavPath, channelIndex = null) {
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) throw new Error('Chưa tìm thấy ffmpeg trên máy (cài: brew install ffmpeg).');
  const args = ['-y', '-i', inputPath];
  if (channelIndex === 0) {
    args.push('-af', 'pan=mono|c0=c0');
  } else if (channelIndex === 1) {
    args.push('-af', 'pan=mono|c0=c1');
  } else {
    args.push('-ac', '1');
  }
  args.push('-ar', '16000', '-c:a', 'pcm_s16le', outWavPath);
  const res = childProcess.spawnSync(
    ffmpeg,
    args,
    { encoding: 'utf8', windowsHide: true, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }
  );
  if (res.status !== 0 || !fs.existsSync(outWavPath)) {
    const errText = String(res.stderr || '');
    if (/does not contain any stream/i.test(errText)) {
      throw new Error('File này không có kênh âm thanh (có thể là video sticker câm).');
    }
    throw new Error(`Lỗi chuyển đổi audio bằng ffmpeg: ${errText.slice(-300)}`);
  }
}

function runTinyAsr({ wavPath, asrPath, vadPath, paraPath, lang, threads }) {
  const bin = tinyasrBinPath();
  if (!fs.existsSync(bin)) {
    throw new Error(`Chưa có binary tinyasr-cli tại ${bin}.`);
  }
  if (process.platform !== 'win32') {
    try { fs.chmodSync(bin, 0o755); } catch { /* ignore if read-only */ }
  }
  const args = [
    '--wav', wavPath,
    '--asr', asrPath,
    '--vad', vadPath,
    '--lang', lang || 'vi',
    '--threads', String(Math.max(1, Math.min(16, Number(threads) || 4))),
  ];
  if (paraPath && fs.existsSync(paraPath)) {
    args.push('--para', paraPath);
  }
  const res = childProcess.spawnSync(bin, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 600_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const line = String(res.stdout || '').trim().split('\n').pop() || '';
  let parsed;
  try { parsed = JSON.parse(line); } catch {
    throw new Error(`tinyasr-cli trả kết quả không hợp lệ (exit ${res.status}): ${(res.stderr || res.stdout || '').slice(-300)}`);
  }
  if (!parsed || !parsed.ok) {
    throw new Error((parsed && parsed.error) || 'tinyasr-cli thất bại.');
  }
  return parsed;
}

async function downloadAndGunzip(urls, destPath, fetchFn = globalThis.fetch) {
  let lastErr;
  for (const url of urls) {
    try {
      const res = await fetchFn(url, { redirect: 'follow' });
      const status = typeof res.status === 'number' ? res.status : (res.ok ? 200 : 0);
      const isOk = typeof res.ok === 'boolean' ? res.ok : (status >= 200 && status < 300);
      if (!isOk) throw new Error(`HTTP ${status || 'unknown'}`);
      if (res.truncated) throw new Error('Phản hồi bị cắt do vượt giới hạn kích thước.');
      let gzBuf;
      if (typeof res.arrayBuffer === 'function') {
        gzBuf = Buffer.from(await res.arrayBuffer());
      } else if (typeof res.base64 === 'string') {
        gzBuf = Buffer.from(res.base64, 'base64');
      } else {
        throw new Error('Không đọc được dữ liệu nhị phân từ phản hồi.');
      }
      const rawBuf = zlib.gunzipSync(gzBuf);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const tmp = `${destPath}.tmp`;
      fs.writeFileSync(tmp, rawBuf);
      fs.renameSync(tmp, destPath);
      return { url, sizeBytes: rawBuf.length };
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Không tải được ${path.basename(destPath)}: ${lastErr && lastErr.message}`);
}

function audioMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  const map = {
    '.webm': 'audio/webm',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
    '.opus': 'audio/ogg',
    '.flac': 'audio/flac',
    '.aac': 'audio/aac',
  };
  return map[ext] || 'application/octet-stream';
}

function isPathInsideDir(targetPath, baseDir) {
  const resolvedTarget = path.resolve(String(targetPath || ''));
  const resolvedBase = path.resolve(String(baseDir || ''));
  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(resolvedBase + path.sep);
}

module.exports = {
  AUDIO_EXTS,
  MODEL_URLS,
  pluginRoot,
  tinyasrBinPath,
  findFfmpeg,
  findFfprobe,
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
};
