'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const plugin = require('../backend/index.js');

function createMockCtx(overrides = {}) {
  const store = new Map();
  const calls = [];
  const ctx = {
    dataDir: overrides.dataDir || '/Users/kimtrungduong/Downloads/04_Projects/zagi-call-transcriber/.data',
    settings: { lang: 'vi', threads: 4, defaultErpProjectId: 'proj-default', ...(overrides.settings || {}) },
    calls,
    zagi: {
      storage: {
        get: async (k) => store.get(k),
        set: async (k, v) => { store.set(k, v); },
      },
      secrets: {
        get: async (k) => (overrides.secrets && overrides.secrets[k]) || '',
      },
      http: {
        fetch: overrides.fetch || (async () => { throw new Error('unexpected fetch'); }),
      },
      call: async (op, params) => {
        calls.push({ op, params });
        if (overrides.onCall) return overrides.onCall(op, params);
        return { id: 42 };
      },
    },
  };
  return ctx;
}

describe('zagi-plugin.json manifest contract', () => {
  it('should satisfy Zagi 4 manifest rules and workflow node prefix', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'zagi-plugin.json'), 'utf8'));
    assert.equal(manifest.apiVersion, 1);
    assert.equal(manifest.runtime, 'local');
    assert.match(manifest.id, /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/);
    const shortName = manifest.id.split('.').pop();
    for (const bad of ['admin', 'plugins:manage', 'employees:manage', 'settings:write']) {
      assert.equal(manifest.permissions.includes(bad), false);
    }
    for (const reqPerm of ['crm:write', 'erp:read', 'erp:write', 'workflow:nodes', 'ui:pages', 'ui:chat-panel']) {
      assert.equal(manifest.permissions.includes(reqPerm), true);
    }
    const workflowNodes = manifest.contributes.workflowNodes || [];
    assert.ok(workflowNodes.length >= 4);
    for (const node of workflowNodes) {
      assert.ok(node.type.startsWith(`${shortName}.`));
      assert.equal(typeof plugin.nodes[node.type], 'function');
      assert.ok(Array.isArray(node.outputs) && node.outputs.length > 0);
    }
    const routes = manifest.contributes.routes || [];
    assert.ok(routes.length >= 6);
    for (const r of routes) {
      assert.equal(typeof plugin.routes[`${r.method} ${r.path}`], 'function');
    }
  });
});

describe('plugin commands — integration tests', () => {
  it('saveCrmNote calls createCrmNote with formatted content', async () => {
    const ctx = createMockCtx();
    const res = await plugin.commands.saveCrmNote({
      accountId: 'acc_1',
      contactId: 'usr_9',
      fileName: 'call_1.webm',
      transcript: 'Khách hỏi mua 2 gối cổ.',
      summary: 'Chốt báo giá gối cổ.',
      durationSec: 32,
    }, ctx);
    assert.equal(res.ok, true);
    assert.equal(res.noteId, 42);
    assert.equal(ctx.calls[0].op, 'createCrmNote');
    assert.equal(ctx.calls[0].params.accountId, 'acc_1');
    assert.equal(ctx.calls[0].params.contactId, 'usr_9');
    assert.match(ctx.calls[0].params.content, /call_1\.webm/);
  });

  it('saveCrmNote rejects when accountId or contactId missing', async () => {
    const ctx = createMockCtx();
    await assert.rejects(() => plugin.commands.saveCrmNote({ transcript: 'hello' }, ctx), /accountId/);
  });

  it('createErpTask sends payload with defaultErpProjectId from settings', async () => {
    const ctx = createMockCtx({ onCall: () => ({ task: { id: 't-1' } }) });
    const res = await plugin.commands.createErpTask({
      fileName: 'call_2.webm',
      transcript: 'Mai gửi hợp đồng nhé.',
      summary: 'Gửi hợp đồng cho khách',
      priority: 'high',
    }, ctx);
    assert.equal(res.ok, true);
    assert.equal(ctx.calls[0].op, 'createErpTask');
    assert.equal(ctx.calls[0].params.project_id, 'proj-default');
    assert.equal(ctx.calls[0].params.priority, 'high');
  });

  it('listErpProjects normalizes response array', async () => {
    const ctx = createMockCtx({ onCall: () => ({ projects: [{ id: 'p1', name: 'Doctorloan' }] }) });
    const res = await plugin.commands.listErpProjects({}, ctx);
    assert.equal(res.ok, true);
    assert.equal(res.projects.length, 1);
    assert.equal(res.projects[0].name, 'Doctorloan');
  });

  it('summarize returns prompt_only when no API key is configured and engine=api', async () => {
    const ctx = createMockCtx();
    const res = await plugin.commands.summarize({ transcript: 'Xin chào', engine: 'api' }, ctx);
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'prompt_only');
    assert.match(res.promptText, /Xin chào/);
  });

  it('summarize calls OpenAI-compatible endpoint when API key is configured and engine=api', async () => {
    const ctx = createMockCtx({
      secrets: { aiApiKey: 'test-key' },
      fetch: async () => ({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '1. Tóm tắt test' } }],
          usage: { total_tokens: 42 },
        }),
      }),
    });
    const res = await plugin.commands.summarize({ transcript: 'Khách cần tư vấn gối', engine: 'api' }, ctx);
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'ai');
    assert.equal(res.summary, '1. Tóm tắt test');
  });

  it('summarize prioritizes injected localAi antigravity without API key', async () => {
    const ctx = createMockCtx();
    ctx.localAi = {
      runAgyPrompt: async () => ({ text: '1. Tóm tắt từ Antigravity', engine: 'antigravity', model: 'Google Antigravity (cục bộ)' }),
    };
    const res = await plugin.commands.summarize({ transcript: 'Alo chốt đơn' }, ctx);
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'ai');
    assert.equal(res.engine, 'antigravity');
    assert.equal(res.summary, '1. Tóm tắt từ Antigravity');
  });

  it('workflow node rejects missing filePath cleanly', async () => {
    const ctx = createMockCtx();
    await assert.rejects(() => plugin.nodes['call-transcriber.audioToText']({}, {}, ctx), /filePath/);
  });

  it('workflow node transcribes a real audio file locally with tinyasr', async () => {
    const sample = '/Users/kimtrungduong/Library/Application Support/Zagi/media/266746582522774820/2026-10-15/voice_8378514785420.m4a';
    if (!fs.existsSync(sample)) return;
    const ctx = createMockCtx();
    const out = await plugin.nodes['call-transcriber.audioToText']({ filePath: sample, lang: 'vi', summarize: false }, {}, ctx);
    assert.equal(out.ok, true);
    assert.ok(out.text.length > 5);
    assert.ok(out.durationSec > 0);
  });
});
