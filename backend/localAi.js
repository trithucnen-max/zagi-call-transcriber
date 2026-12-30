'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

function firstExecutable(candidates) {
  for (const bin of candidates) {
    if (!bin) continue;
    try {
      if (path.isAbsolute(bin)) {
        if (fs.existsSync(bin)) {
          fs.accessSync(bin, fs.constants.X_OK);
          return bin;
        }
        continue;
      }
      const r = childProcess.spawnSync(bin, ['--version'], { stdio: 'ignore', windowsHide: true, timeout: 4000 });
      if (r.status === 0) return bin;
    } catch { /* try next */ }
  }
  return '';
}

function findAgy() {
  const home = os.homedir();
  const exe = process.platform === 'win32' ? 'agy.cmd' : 'agy';
  return firstExecutable([
    path.join(home, '.local', 'bin', exe),
    path.join(home, '.antigravity', 'bin', exe),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
    'agy',
  ]);
}

function findClaude() {
  const home = os.homedir();
  const exe = process.platform === 'win32' ? 'claude.cmd' : 'claude';
  return firstExecutable([
    path.join(home, '.npm-global', 'bin', exe),
    path.join(home, '.local', 'bin', exe),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    'claude',
  ]);
}

function parseAgyStreamJson(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  const byStep = new Map();
  let lastResultText = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line[0] !== '{') continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== 'object') continue;
    if (ev.event === 'step_update' && ev.step_update && ev.step_update.step_type === 'agent_response') {
      const idx = ev.step_update.step_index ?? 0;
      if (ev.step_update.text_delta) {
        byStep.set(idx, (byStep.get(idx) || '') + ev.step_update.text_delta);
      }
    } else if (ev.event === 'result' && ev.result && typeof ev.result.response === 'string') {
      lastResultText = ev.result.response;
    } else if (ev.type === 'result' && typeof ev.result === 'string') {
      lastResultText = ev.result;
    }
  }
  const assembled = Array.from(byStep.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v)
    .join('\n')
    .trim();
  return (assembled || lastResultText || '').trim();
}

function runSpawnAsync(bin, args, { input = '', timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = childProcess.spawn(bin, args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      reject(new Error(`Quá thời gian chờ (${Math.round(timeoutMs / 1000)}s).`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 8 * 1024 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 1 * 1024 * 1024) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    try {
      if (input) child.stdin.write(input);
      child.stdin.end();
    } catch { /* ignore broken pipe */ }
  });
}

async function runAgyPrompt(promptText, opts = {}) {
  const bin = opts.bin || findAgy();
  if (!bin) throw new Error('Không tìm thấy Google Antigravity CLI (agy).');
  const args = [`-p=${String(promptText || '')}`, '--output-format', 'stream-json', '--no-server', '--disable-slash-commands'];
  const res = opts.spawnSync
    ? opts.spawnSync(bin, args, { encoding: 'utf8', windowsHide: true, timeout: opts.timeoutMs || 120_000, maxBuffer: 8 * 1024 * 1024 })
    : await runSpawnAsync(bin, args, { timeoutMs: opts.timeoutMs || 120_000 });
  if (res.error) throw new Error(`Lỗi chạy agy CLI: ${res.error.message}`);
  const text = parseAgyStreamJson(res.stdout);
  if (!text) {
    throw new Error(`agy CLI không trả nội dung (exit ${res.status}): ${String(res.stderr || res.stdout || '').slice(-300)}`);
  }
  return { text, engine: 'antigravity', model: 'Google Antigravity (cục bộ)' };
}

async function runClaudePrompt(promptText, opts = {}) {
  const bin = opts.bin || findClaude();
  if (!bin) throw new Error('Không tìm thấy Claude Code CLI (claude).');
  const args = ['-p', '--output-format', 'json', '--tools', '', '--max-turns', '1', '--disallowedTools', 'mcp__*', '--strict-mcp-config'];
  const res = opts.spawnSync
    ? opts.spawnSync(bin, args, { input: promptText, encoding: 'utf8', windowsHide: true, timeout: opts.timeoutMs || 120_000, maxBuffer: 8 * 1024 * 1024 })
    : await runSpawnAsync(bin, args, { input: promptText, timeoutMs: opts.timeoutMs || 120_000 });
  if (res.error) throw new Error(`Lỗi chạy claude CLI: ${res.error.message}`);
  let data;
  try { data = JSON.parse(String(res.stdout || '').trim()); } catch {
    throw new Error(`claude CLI trả kết quả không hợp lệ (exit ${res.status}): ${String(res.stderr || res.stdout || '').slice(-300)}`);
  }
  const text = String((data && (data.result || data.text)) || '').trim();
  if (!text || /not logged in|please run \/login|authentication required/i.test(text)) {
    throw new Error(`claude CLI chưa đăng nhập hoặc không trả nội dung: ${text || String(res.stderr || '').slice(-200)}`);
  }
  return { text, engine: 'claude', model: 'Claude Code (cục bộ)' };
}

function detectAiEngines({ apiKeyConfigured = false, preference = 'auto', findAgyFn = findAgy, findClaudeFn = findClaude } = {}) {
  const antigravityPath = findAgyFn();
  const claudePath = findClaudeFn();
  const antigravityReady = Boolean(antigravityPath);
  const claudeReady = Boolean(claudePath);
  let active = 'none';
  if (preference === 'antigravity') active = antigravityReady ? 'antigravity' : 'none';
  else if (preference === 'claude') active = claudeReady ? 'claude' : 'none';
  else if (preference === 'api') active = apiKeyConfigured ? 'api' : 'none';
  else {
    if (antigravityReady) active = 'antigravity';
    else if (claudeReady) active = 'claude';
    else if (apiKeyConfigured) active = 'api';
  }
  return { active, preference, antigravityReady, claudeReady, apiKeyConfigured };
}

module.exports = {
  findAgy,
  findClaude,
  parseAgyStreamJson,
  runAgyPrompt,
  runClaudePrompt,
  detectAiEngines,
};
