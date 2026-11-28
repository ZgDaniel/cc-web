#!/usr/bin/env node

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
  });
}

(async function main() {
  const args = process.argv.slice(2);
  const resumeIndex = args.indexOf('--resume');
  const inputFormatIndex = args.indexOf('--input-format');
  const sessionId = resumeIndex >= 0 && args[resumeIndex + 1]
    ? args[resumeIndex + 1]
    : crypto.randomUUID();

  const input = (await readStdin()).trim();
  const usesStreamJson = inputFormatIndex >= 0 && args[inputFormatIndex + 1] === 'stream-json';

  process.stdout.write(`${JSON.stringify({ type: 'system', session_id: sessionId })}\n`);

  // 真实 Claude CLI stream-json 的 result 事件带 usage（四字段均可能缺失），
  // 这里给非零值，保证回归链路能走到 lib/agent-runtime.js 的水位快照逻辑
  // （contextTokens = 120 + 3400 + 260 = 3780，regression 断言以此为准）
  const resultUsage = {
    input_tokens: 120,
    cache_read_input_tokens: 3400,
    cache_creation_input_tokens: 260,
    output_tokens: 45,
  };

  // Resolve effectiveInput so /goal detection works for both text stdin and stream-json input.
  let streamPayload = null;
  let effectiveInput = input;
  if (usesStreamJson) {
    try { streamPayload = JSON.parse(input.split('\n').find(Boolean) || '{}'); } catch {}
    const blocks = streamPayload?.message?.content || [];
    effectiveInput = blocks
      .filter((block) => block.type === 'text')
      .map((block) => block.text || '')
      .join(' ')
      .trim();
  }

  // Per-session compact state: mirrors mock-codex.js so the P0 auto-compact retry
  // chain (fail once with a token-limit error -> /compact -> replay) can be exercised.
  const statePath = path.join(os.tmpdir(), `cc-web-mock-claude-${sessionId}.json`);
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {}

  if (/^\/goal(?:\s|$)/i.test(effectiveInput)) {
    // Simulate two-turn goal: assistant -> synthetic user(Stop hook feedback) -> assistant -> result.
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      message: { content: [{ type: 'text', text: 'GOAL_TURN_1' }] },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'user',
      session_id: sessionId,
      isSynthetic: true,
      message: { role: 'user', content: [{ type: 'text', text: 'Stop hook feedback:\n[goal]: keep going' }] },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      message: { content: [{ type: 'text', text: 'GOAL_TURN_2' }] },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'result',
      session_id: sessionId,
      total_cost_usd: 0,
      usage: resultUsage,
    })}\n`);
    return;
  }

  // Token-limit error mode (P0 coverage): the first run of this prompt fails like the
  // real CLI does when the resumed transcript exceeds the model context window.
  // cc-web must detect it (isContextLimitError) and auto-inject /compact + replay.
  if (effectiveInput === 'trigger claude context limit' && !state.compacted) {
    process.stderr.write('API Error: Prompt is too long: 1048576 tokens > 1000000 maximum\n');
    process.exit(1);
  }

  if (effectiveInput === '/compact') {
    state.compacted = true;
    fs.writeFileSync(statePath, JSON.stringify(state));
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      message: { content: [{ type: 'text', text: 'Claude compact finished.' }] },
    })}\n`);
    // Compact boundary event exactly as emitted on stream-json stdout by Claude CLI
    // (snake_case compact_metadata; the on-disk transcript uses camelCase compactMetadata).
    process.stdout.write(`${JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: { trigger: 'manual', pre_tokens: 93158, post_tokens: 5762, duration_ms: 1234 },
      session_id: sessionId,
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'result',
      session_id: sessionId,
      total_cost_usd: 0,
      usage: resultUsage,
    })}\n`);
    return;
  }

  if (effectiveInput === 'trigger claude multi-turn usage') {
    // 模拟多步工具调用：两次主线 API 调用（第 1 步 15000，第 2 步 20000）+ 1 次子代理（parent_tool_use_id，50000 不得污染主线）
    // result.usage 是整轮累计 35000，modelUsage 报告 1M 窗口；cc-web 必须取单次真实水位 20000/1000000 而非累计 35000/200000
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: 'msg_multi_1',
        model: 'claude-opus-4-6[1m]',
        content: [{ type: 'tool_use', id: 'toolu_multi_1', name: 'Bash', input: { command: 'echo 1' } }],
        usage: { input_tokens: 2000, cache_creation_input_tokens: 8000, cache_read_input_tokens: 5000, output_tokens: 40 },
      },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      parent_tool_use_id: 'toolu_multi_1',
      isSidechain: true,
      message: {
        id: 'msg_subagent_1',
        model: 'claude-haiku-4-5-20251001',
        content: [{ type: 'text', text: '' }],
        usage: { input_tokens: 50000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 10 },
      },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: 'msg_multi_2',
        model: 'claude-opus-4-6[1m]',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_multi_1', content: '1' },
          { type: 'text', text: 'Multi-turn usage done.' },
        ],
        usage: { input_tokens: 3000, cache_creation_input_tokens: 1000, cache_read_input_tokens: 16000, output_tokens: 10 },
      },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'result',
      session_id: sessionId,
      num_turns: 2,
      total_cost_usd: 0.05,
      usage: { input_tokens: 5000, cache_creation_input_tokens: 9000, cache_read_input_tokens: 21000, output_tokens: 50 },
      modelUsage: {
        'claude-opus-4-6[1m]': {
          inputTokens: 5000,
          cacheCreationInputTokens: 9000,
          cacheReadInputTokens: 21000,
          outputTokens: 50,
          contextWindow: 1000000,
        },
        'claude-haiku-4-5-20251001': {
          inputTokens: 500,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
          outputTokens: 10,
          contextWindow: 200000,
        },
      },
    })}\n`);
    return;
  }

  if (effectiveInput === 'trigger claude context limit' && state.compacted) {
    try { fs.unlinkSync(statePath); } catch {}
  }

  let text = '';
  if (usesStreamJson) {
    const blocks = streamPayload?.message?.content || [];
    const imageCount = blocks.filter((block) => block.type === 'image').length;
    text = `Claude mock handled stream-json (${imageCount} image): ${effectiveInput || '[no text]'}`;
  } else {
    text = `Claude mock handled: ${input}`;
  }

  process.stdout.write(`${JSON.stringify({
    type: 'assistant',
    session_id: sessionId,
    message: { content: [{ type: 'text', text }] },
  })}\n`);

  process.stdout.write(`${JSON.stringify({
    type: 'result',
    session_id: sessionId,
    total_cost_usd: 0,
    usage: resultUsage,
  })}\n`);
})();
