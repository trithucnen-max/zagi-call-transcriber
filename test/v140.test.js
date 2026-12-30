'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createWriteQueue,
  parseCallPeerId,
  parseAccountIdFromPath,
  extractActionItems,
} = require('../backend/helpers');
const { audioMimeType, isPathInsideDir } = require('../backend/asrRunner');
const plugin = require('../backend/index.js');

describe('v1.4.0 helpers & safety guards', () => {
  it('createWriteQueue serializes concurrent updates without losing writes', async () => {
    const queue = createWriteQueue();
    let value = [];
    const work = [1, 2, 3, 4].map((n) => queue(async () => {
      const snapshot = [...value];
      await new Promise((r) => setTimeout(r, (5 - n) * 2));
      value = [...snapshot, n];
    }));
    await Promise.all(work);
    assert.deepEqual(value, [1, 2, 3, 4]);
  });

  it('parseCallPeerId and parseAccountIdFromPath extract IDs from Zagi call paths', () => {
    assert.equal(parseCallPeerId('call_1533087744_1798627903637.webm'), '1533087744');
    assert.equal(parseCallPeerId('voice_8378514785420.m4a'), '');
    assert.equal(
      parseAccountIdFromPath('/Users/u/Library/Application Support/Zagi/media/266746582522774820/calls/call_1533087744_1798627903637.webm'),
      '266746582522774820'
    );
  });

  it('extractActionItems parses multiple tasks with priorities and due dates from section 3', () => {
    const nowMs = new Date(2026, 11, 30, 19, 30, 0, 0).getTime();
    const summary = [
      '1. **Tóm tắt chính**',
      '- Trao đổi về đơn hàng gối cổ',
      '3. **Cam kết & Việc cần làm**',
      '- Gửi báo giá gối cổ N85 cho chị Lan sáng mai 9h00',
      '- Gấp: gọi lại anh Nam tối nay',
      '4. **Mốc thời gian / Lịch hẹn**',
      '- Sáng mai 9h00',
    ].join('\n');
    const items = extractActionItems({ summary, fileName: 'call_1.webm', nowMs });
    assert.equal(items.length, 2);
    assert.equal(items[0].priority, 'high');
    assert.equal(items[0].dueDateMs, new Date(2026, 11, 31, 9, 0, 0, 0).getTime());
    assert.equal(items[1].priority, 'urgent');
    assert.equal(items[1].dueDateMs, new Date(2026, 11, 30, 20, 0, 0, 0).getTime());
  });

  it('audioMimeType and isPathInsideDir enforce safe audio preview boundaries', () => {
    assert.equal(audioMimeType('/a/b/call.webm'), 'audio/webm');
    assert.equal(audioMimeType('/a/b/voice.m4a'), 'audio/mp4');
    assert.equal(isPathInsideDir('/tmp/zagi/calls/a.webm', '/tmp/zagi'), true);
    assert.equal(isPathInsideDir('/etc/passwd', '/tmp/zagi'), false);
    assert.equal(isPathInsideDir('/tmp/zagi-evil/a.webm', '/tmp/zagi'), false);
  });

  it('readAudioDataUrl rejects files outside Zagi media root and history', async () => {
    const fakeFile = path.join(os.tmpdir(), `zct_outside_${Date.now()}.webm`);
    fs.writeFileSync(fakeFile, 'fake');
    try {
      const ctx = {
        zagi: {
          storage: { get: async () => [] },
        },
      };
      await assert.rejects(
        () => plugin.commands.readAudioDataUrl({ filePath: fakeFile }, ctx),
        /Không được phép phát file/
      );
    } finally {
      try { fs.unlinkSync(fakeFile); } catch { /* ignore */ }
    }
  });

  it('createMultiErpTasks creates all selected tasks sequentially', async () => {
    const calls = [];
    const ctx = {
      settings: { defaultErpProjectId: 'proj-dl' },
      zagi: {
        call: async (op, params) => {
          calls.push({ op, params });
          return { id: calls.length };
        },
      },
    };
    const res = await plugin.commands.createMultiErpTasks({
      fileName: 'Anh_Huu_30_12_2026',
      transcript: 'Test multi task',
      tasks: [
        { title: 'Gửi báo giá', priority: 'high', dueDate: '2026-12-31T09:00' },
        { title: 'Gọi lại xác nhận', priority: 'normal', dueDate: '' },
      ],
    }, ctx);
    assert.equal(res.ok, true);
    assert.equal(res.count, 2);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].params.project_id, 'proj-dl');
    assert.equal(typeof calls[0].params.due_date, 'number');
    assert.equal(calls[1].params.due_date, undefined);
  });
});
