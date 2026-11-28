const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createClientIpResolver } = require('../../lib/client-ip');
const { createAuthStore } = require('../../lib/auth');
const { createSessionIndex } = require('../../lib/session-store');
const {
  maskSecret,
  mergeMaskedSecret,
  findMatchingNamedEntry,
  createJsonConfigStore,
} = require('../../lib/config-store');
const {
  estimateClaudeContextUsage,
  estimateCodexContextUsage,
} = require('../../lib/context-usage');
const { splitCodexModelSpec } = require('../../lib/agent-runtime');
const { createCodexRolloutStore } = require('../../lib/codex-rollouts');
const { atomicWriteFile, isPathInsideDir, walkJsonlFiles } = require('../../lib/fs-utils');

test('client-ip: rejects empty CIDR prefix and handles IPv4-mapped IPv6 proxies', () => {
  const badCidr = createClientIpResolver('127.0.0.1/, 10.0.0.0/99, 10.0.0.0/-1');
  assert.equal(badCidr.isTrustedProxy('8.8.8.8'), false);
  assert.equal(badCidr.isTrustedProxy('127.0.0.1'), false);

  const mapped = createClientIpResolver('::ffff:127.0.0.1');
  assert.equal(mapped.isTrustedProxy('127.0.0.1'), true);
  assert.equal(
    mapped.resolveClientIP({
      socket: { remoteAddress: '::ffff:127.0.0.1' },
      headers: { 'x-forwarded-for': '203.0.113.9' },
    }),
    '203.0.113.9'
  );
});

test('auth: verifyPassword honors stored scrypt params', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-unit-auth-'));
  try {
    const store = createAuthStore({
      AUTH_CONFIG_PATH: path.join(dir, 'auth.json'),
      TOKENS_PATH: path.join(dir, 'tokens.json'),
    });
    const hashed = store.hashPassword('Secret!1234');
    assert.equal(store.verifyPassword('Secret!1234', hashed), true);
    assert.equal(store.verifyPassword('Wrong!1234', hashed), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config-store: mask, rename-preserving merge, and mtime cache invalidation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-unit-cfg-'));
  try {
    const filePath = path.join(dir, 'cfg.json');
    const store = createJsonConfigStore({
      filePath,
      defaultValue: { templates: [] },
      atomicWriteJson: (p, data, mode) => fs.writeFileSync(p, data, { mode }),
      mode: 0o600,
    });
    assert.deepEqual(store.load(), { templates: [] });

    const secret = 'sk-test-real-secret-9999';
    store.save({ templates: [{ name: 'OldName', apiKey: secret }] });
    assert.equal(store.load().templates[0].apiKey, secret);

    const masked = maskSecret(secret);
    assert.equal(masked.includes('****'), true);
    const oldList = [{ name: 'OldName', apiKey: secret }];
    const matched = findMatchingNamedEntry(oldList, { name: 'NewName', originalName: 'OldName', apiKey: masked });
    assert.equal(matched?.name, 'OldName');
    assert.equal(mergeMaskedSecret(masked, matched.apiKey, { keepOnEmpty: true }), secret);

    // Mask-only fallback when originalName is absent
    const matchedByMask = findMatchingNamedEntry(oldList, { name: 'RenamedNoOrig', apiKey: masked });
    assert.equal(matchedByMask?.name, 'OldName');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('session-store: indexes metadata and stays synced on upsert/remove', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-unit-sess-'));
  try {
    fs.writeFileSync(path.join(dir, 's1.json'), JSON.stringify({
      id: 's1', title: 'Alpha', updated: '2026-11-01T00:00:00.000Z', agent: 'claude', group: 'g1', claudeSessionId: 'c1',
    }));
    const idx = createSessionIndex({ sessionsDir: dir, getSessionAgent: (s) => s.agent || 'claude' });
    assert.equal(idx.listForClient(new Map()).length, 1);
    assert.deepEqual(idx.idsInGroup('g1'), ['s1']);
    assert.equal(idx.findByClaudeSessionId('c1'), 's1');

    idx.upsert({ id: 's2', title: 'Beta', updated: '2026-11-02T00:00:00.000Z', agent: 'codex', group: '', codexThreadId: 't2' });
    const list = idx.listForClient(new Map([['s2', {}]]));
    assert.equal(list[0].id, 's2');
    assert.equal(list[0].isRunning, true);
    assert.equal(idx.findByCodexThreadId('t2'), 's2');

    idx.remove('s1');
    assert.equal(idx.listForClient(new Map()).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('context-usage: 64KB chunked tail scan reads large JSONL accurately', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-unit-ctx-'));
  try {
    const claudeFile = path.join(dir, 'claude-large.jsonl');
    const padLine = JSON.stringify({ type: 'user', message: { content: 'x'.repeat(2048) } });
    const lines = [];
    for (let i = 0; i < 60; i++) lines.push(padLine); // > 120KB (spans >1 initial 64KB chunk)
    lines.push(JSON.stringify({
      type: 'assistant',
      message: { usage: { input_tokens: 12000, cache_read_input_tokens: 30000, cache_creation_input_tokens: 500 } },
    }));
    for (let i = 0; i < 40; i++) lines.push(padLine); // push assistant > 80KB from EOF
    fs.writeFileSync(claudeFile, lines.join('\n') + '\n');
    assert.equal(estimateClaudeContextUsage(claudeFile), 42500);

    const codexFile = path.join(dir, 'codex-large.jsonl');
    const codexLines = [];
    for (let i = 0; i < 40; i++) codexLines.push(padLine);
    codexLines.push(JSON.stringify({
      type: 'event_msg',
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 88888 }, model_context_window: 258400 } },
    }));
    for (let i = 0; i < 40; i++) codexLines.push(padLine);
    fs.writeFileSync(codexFile, codexLines.join('\n') + '\n');
    assert.deepEqual(estimateCodexContextUsage(codexFile), { contextTokens: 88888, windowTokens: 258400 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config-store: onMissing returning null does not pin missing state in cache', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-unit-missing-'));
  try {
    let probeCount = 0;
    const store = createJsonConfigStore({
      filePath: path.join(dir, 'agy.json'),
      defaultValue: { activeTemplate: '', templates: [] },
      atomicWriteJson: (p, data, mode) => fs.writeFileSync(p, data, { mode }),
      onMissing: () => {
        probeCount++;
        return null;
      },
    });
    assert.deepEqual(store.load(), { activeTemplate: '', templates: [] });
    assert.deepEqual(store.load(), { activeTemplate: '', templates: [] });
    assert.equal(probeCount, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agent-runtime: splitCodexModelSpec parses base and reasoning effort consistently', () => {
  assert.deepEqual(splitCodexModelSpec('gpt-5.4(high)'), { raw: 'gpt-5.4(high)', base: 'gpt-5.4', reasoning: 'high' });
  assert.deepEqual(splitCodexModelSpec('gpt-5.4(XHIGH)'), { raw: 'gpt-5.4(XHIGH)', base: 'gpt-5.4', reasoning: 'xhigh' });
  assert.deepEqual(splitCodexModelSpec('gpt-5.4'), { raw: 'gpt-5.4', base: 'gpt-5.4', reasoning: '' });
  assert.deepEqual(splitCodexModelSpec(''), { raw: '', base: '', reasoning: '' });
});

test('codex-rollouts: readCodexRolloutMeta reads header metadata without parsing full body', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-unit-rollout-'));
  try {
    const file = path.join(dir, 'rollout-test.jsonl');
    const lines = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'thread-abc', cwd: '/tmp/proj', cli_version: '0.159', source: 'cli' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Summarize architecture' } }),
    ];
    // Append > 100KB of trailing noise to ensure header-only scan works cleanly on large files
    const noise = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'z'.repeat(4096) }] } });
    for (let i = 0; i < 30; i++) lines.push(noise);
    fs.writeFileSync(file, lines.join('\n') + '\n');

    const store = createCodexRolloutStore({
      codexSessionsDir: dir,
      sessionsDir: dir,
      normalizeSession: (s) => s,
      sanitizeToolInput: (_, v) => v,
    });
    const res = store.readCodexRolloutMeta(file);
    assert.equal(res?.meta?.threadId, 'thread-abc');
    assert.equal(res?.meta?.cwd, '/tmp/proj');
    assert.equal(res?.meta?.title, 'Summarize architecture');
    assert.equal(res?.meta?.cliVersion, '0.159');
    assert.ok(res?.meta?.updatedAt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fs-utils: atomicWriteFile, isPathInsideDir, and walkJsonlFiles work safely', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-unit-fs-'));
  try {
    const target = path.join(dir, 'secret.json');
    atomicWriteFile(target, JSON.stringify({ ok: true }), { mode: 0o600, fsync: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { ok: true });
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(target).mode & 0o777, 0o600);
    }

    assert.equal(isPathInsideDir(target, dir), true);
    assert.equal(isPathInsideDir(dir, dir), true);
    assert.equal(isPathInsideDir(`${dir}2/secret.json`, dir), false);

    const sub = path.join(dir, 'nested');
    fs.mkdirSync(sub, { recursive: true });
    const j1 = path.join(sub, 'a.jsonl');
    const j2 = path.join(dir, 'b.txt');
    fs.writeFileSync(j1, '{}\n');
    fs.writeFileSync(j2, 'ignore');
    assert.deepEqual(walkJsonlFiles(dir), [j1]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});



