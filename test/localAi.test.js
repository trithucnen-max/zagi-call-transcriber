'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { parseAgyStreamJson, detectAiEngines } = require('../backend/localAi');
const { segmentsToSrt, formatSrtTime } = require('../backend/helpers');

describe('localAi & SRT — unit tests', () => {
  it('parseAgyStreamJson assembles agent_response text deltas cleanly', () => {
    const stdout = [
      JSON.stringify({ event: 'init', init: { model: 'gemini' } }),
      JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', step_index: 1, text_delta: '1. Tóm tắt: ' } }),
      JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', step_index: 1, text_delta: 'Khách hỏi giá.' } }),
      JSON.stringify({ event: 'result', result: { response: '' } }),
    ].join('\n');
    assert.equal(parseAgyStreamJson(stdout), '1. Tóm tắt: Khách hỏi giá.');
  });

  it('detectAiEngines prioritizes antigravity -> claude -> api -> none', () => {
    assert.equal(detectAiEngines({ apiKeyConfigured: true, preference: 'auto', findAgyFn: () => '/bin/agy', findClaudeFn: () => '/bin/claude' }).active, 'antigravity');
    assert.equal(detectAiEngines({ apiKeyConfigured: true, preference: 'auto', findAgyFn: () => '', findClaudeFn: () => '/bin/claude' }).active, 'claude');
    assert.equal(detectAiEngines({ apiKeyConfigured: true, preference: 'auto', findAgyFn: () => '', findClaudeFn: () => '' }).active, 'api');
    assert.equal(detectAiEngines({ apiKeyConfigured: false, preference: 'auto', findAgyFn: () => '', findClaudeFn: () => '' }).active, 'none');
    assert.equal(detectAiEngines({ apiKeyConfigured: true, preference: 'api', findAgyFn: () => '/bin/agy', findClaudeFn: () => '/bin/claude' }).active, 'api');
  });

  it('segmentsToSrt outputs valid SRT subtitle blocks with speaker labels', () => {
    assert.equal(formatSrtTime(65.32), '00:01:05,320');
    const srt = segmentsToSrt([
      { start: 0, end: 2.5, speakerLabel: 'A Hữu', text: 'Alo anh nghe.' },
      { start: 3.1, end: 5.0, speakerLabel: 'A Dương', text: 'Vâng em đây.' },
    ]);
    assert.match(srt, /^1\n00:00:00,000 --> 00:00:02,500\nA Hữu: Alo anh nghe\./);
    assert.match(srt, /2\n00:00:03,100 --> 00:00:05,000\nA Dương: Vâng em đây\./);
  });
});
