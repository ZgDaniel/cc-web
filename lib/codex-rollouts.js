const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Codex rollout JSONL 历史解析（工厂模式，约 205 行）。
 *
 * 工厂 createCodexRolloutStore(deps) 注入 codexSessionsDir / sessionsDir /
 * normalizeSession / sanitizeToolInput 依赖，返回 4 个函数：
 *   parseCodexRolloutLines / getCodexRolloutFiles /
 *   getImportedCodexThreadIds / parseCodexRolloutFile
 *
 * 输入：~/.codex/sessions/ 下的 rollout JSONL
 * 输出：cc-web session/message 结构
 *   - message: { role, content, toolCalls?, timestamp }
 *   - meta: { threadId, cwd, title, updatedAt, cliVersion, source }
 *
 * Tool call 解析：response_item type=function_call 建立 toolCalls 入 pendingToolCalls map；
 *   function_call_output 按 call_id 匹配并标 done + result（截断 2000 字符）。
 * （v1.6.1 起 token_count 事件的累计 usage 不再解析：全站改为上下文窗口水位口径，
 *   运行期水位由 lib/agent-runtime.js turn.completed 快照提供）
 *
 * 错误边界：目录不存在返回 []，单行 JSON.parse 异常跳过，单文件异常返回 null。
 */
function createCodexRolloutStore(deps) {
  const { codexSessionsDir, sessionsDir, normalizeSession, sanitizeToolInput } = deps;

  function extractCodexMessageText(content) {
    if (!Array.isArray(content)) return '';
    return content
      .filter((item) => item && (item.type === 'input_text' || item.type === 'output_text'))
      .map((item) => item.text || '')
      .join('');
  }

  function appendAssistantContent(turn, text) {
    if (!turn || !text || !text.trim()) return;
    turn.content = turn.content ? `${turn.content}\n\n${text}` : text;
  }

  /**
   * 核心：rollout JSONL 行数组 → { meta, messages }。
   *
   * @param {string[]} lines - JSONL 文件按行分割
   * @returns {{ meta: object, messages: Array }}
   */
  function parseCodexRolloutLines(lines) {
    const messages = [];
    const pendingToolCalls = new Map();
    const meta = { threadId: null, cwd: null, title: '', updatedAt: null, cliVersion: null, source: null };
    let currentAssistant = null;
    let sawRealUserMessage = false;
    const fallbackUserMessages = [];

    function ensureAssistant(ts) {
      if (!currentAssistant) {
        currentAssistant = { role: 'assistant', content: '', toolCalls: [], timestamp: ts || null };
      } else if (!currentAssistant.timestamp && ts) {
        currentAssistant.timestamp = ts;
      }
      return currentAssistant;
    }

    function flushAssistant() {
      if (!currentAssistant) return;
      if ((currentAssistant.content || '').trim() || currentAssistant.toolCalls.length > 0) {
        messages.push(currentAssistant);
      }
      currentAssistant = null;
      pendingToolCalls.clear();
    }

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry;
      try { entry = JSON.parse(trimmed); } catch { continue; }
      const ts = entry.timestamp || null;
      if (ts) meta.updatedAt = ts;

      if (entry.type === 'session_meta') {
        meta.threadId = entry.payload?.id || meta.threadId;
        meta.cwd = entry.payload?.cwd || meta.cwd;
        meta.cliVersion = entry.payload?.cli_version || meta.cliVersion;
        meta.source = entry.payload?.source || meta.source;
        continue;
      }

      if (entry.type === 'event_msg' && entry.payload?.type === 'token_count') {
        // v1.6.1 起不再解析累计 token usage（全站改为上下文窗口水位口径）
        continue;
      }

      if (entry.type === 'event_msg' && entry.payload?.type === 'user_message') {
        const text = String(entry.payload?.message || '').trim();
        if (text) {
          sawRealUserMessage = true;
          flushAssistant();
          if (!meta.title) meta.title = text.slice(0, 80).replace(/\n/g, ' ');
          messages.push({ role: 'user', content: text, timestamp: ts });
        }
        continue;
      }

      if (entry.type !== 'response_item') continue;

      const payload = entry.payload || {};
      switch (payload.type) {
      case 'message': {
        if (payload.role === 'assistant') {
          const text = extractCodexMessageText(payload.content);
          if (text.trim()) {
            if (currentAssistant && ((currentAssistant.content || '').trim() || currentAssistant.toolCalls.length > 0)) {
              flushAssistant();
            }
            appendAssistantContent(ensureAssistant(ts), text);
          }
        } else if (payload.role === 'user' && !sawRealUserMessage) {
          const text = extractCodexMessageText(payload.content);
          if (text.trim()) {
              fallbackUserMessages.push({ role: 'user', content: text, timestamp: ts });
          }
        }
        break;
      }
        case 'function_call': {
          const assistant = ensureAssistant(ts);
          const toolUseId = payload.call_id || payload.id || crypto.randomUUID();
          const tc = {
            name: payload.name || 'FunctionCall',
            id: toolUseId,
            input: sanitizeToolInput(payload.name || 'FunctionCall', payload.arguments || ''),
            done: false,
          };
          assistant.toolCalls.push(tc);
          pendingToolCalls.set(toolUseId, tc);
          break;
        }
        case 'function_call_output': {
          const assistant = ensureAssistant(ts);
          const toolUseId = payload.call_id || crypto.randomUUID();
          let tc = pendingToolCalls.get(toolUseId);
          if (!tc) {
            tc = { name: 'FunctionCall', id: toolUseId, input: null, done: false };
            assistant.toolCalls.push(tc);
            pendingToolCalls.set(toolUseId, tc);
          }
          tc.done = true;
          tc.result = (typeof payload.output === 'string'
            ? payload.output
            : JSON.stringify(payload.output || '')).slice(0, 2000);
          break;
        }
        default:
          break;
      }
    }

    flushAssistant();
    if (!sawRealUserMessage && fallbackUserMessages.length > 0) {
      const fallback = fallbackUserMessages[0];
      if (!meta.title) meta.title = fallback.content.trim().slice(0, 80).replace(/\n/g, ' ');
      return { meta, messages: fallbackUserMessages.concat(messages) };
    }
    return { meta, messages };
  }

  function walkFiles(dir, files = []) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return files;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) walkFiles(fullPath, files);
      else if (entry.isFile()) files.push(fullPath);
    }
    return files;
  }

  /**
   * 递归收集 codexSessionsDir 下所有 .jsonl 文件，按修改时间逆序。
   * 目录不存在时返回 []。
   */
  function getCodexRolloutFiles() {
    if (!fs.existsSync(codexSessionsDir)) return [];
    return walkFiles(codexSessionsDir, []).filter((filePath) => filePath.endsWith('.jsonl')).sort().reverse();
  }

  /**
   * 快速提取 rollout JSONL 列表元信息（只读文件头部 64KB + mtime，避免列表展示时把所有大文件全量读盘解析）。
   */
  function readCodexRolloutMeta(filePath) {
    let fd;
    try {
      fd = fs.openSync(filePath, 'r');
    } catch {
      return null;
    }
    try {
      const stat = fs.fstatSync(fd);
      const readLen = Math.min(stat.size, 64 * 1024);
      const meta = {
        threadId: null,
        cwd: null,
        title: '',
        updatedAt: stat.mtime ? stat.mtime.toISOString() : null,
        cliVersion: null,
        source: null,
      };
      if (readLen <= 0) return null;
      const buf = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
      const text = buf.toString('utf8', 0, bytesRead);
      const lines = text.split('\n');
      // 若文件超过 readLen，丢弃最后可能被截断的半行
      if (stat.size > readLen) lines.pop();
      let fallbackTitle = '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let entry;
        try { entry = JSON.parse(trimmed); } catch { continue; }
        if (entry.type === 'session_meta') {
          meta.threadId = entry.payload?.id || meta.threadId;
          meta.cwd = entry.payload?.cwd || meta.cwd;
          meta.cliVersion = entry.payload?.cli_version || meta.cliVersion;
          meta.source = entry.payload?.source || meta.source;
        } else if (entry.type === 'event_msg' && entry.payload?.type === 'user_message' && !meta.title) {
          const msgText = String(entry.payload?.message || '').trim();
          if (msgText) meta.title = msgText.slice(0, 80).replace(/\n/g, ' ');
        } else if (entry.type === 'response_item' && entry.payload?.type === 'message' && entry.payload?.role === 'user' && !fallbackTitle) {
          const msgText = extractCodexMessageText(entry.payload?.content).trim();
          if (msgText) fallbackTitle = msgText.slice(0, 80).replace(/\n/g, ' ');
        }
        if (meta.threadId && meta.title) break;
      }
      if (!meta.title && fallbackTitle) meta.title = fallbackTitle;
      if (!meta.threadId) return null;
      return { meta, filePath };
    } catch {
      return null;
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
  }

  /**
   * 读取单文件并调用 parseCodexRolloutLines，附 filePath。
   * 异常返回 null（不抛错）。
   */
  function parseCodexRolloutFile(filePath) {
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      const parsed = parseCodexRolloutLines(content.split('\n'));
      parsed.filePath = filePath;
      return parsed;
    } catch {
      return null;
    }
  }

  return {
    parseCodexRolloutLines,
    getCodexRolloutFiles,
    readCodexRolloutMeta,
    parseCodexRolloutFile,
  };
}

module.exports = { createCodexRolloutStore };
