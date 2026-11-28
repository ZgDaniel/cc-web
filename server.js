/**
 * cc-web 服务端主应用（约 5200 行）。
 *
 * 浏览器 UI → 本地 Claude Code / Codex / Antigravity(agy) CLI 会话的网关。
 * 文件级持久化（无 DB，配合 lib/session-store.js 内存索引与 lib/config-store.js 缓存），
 * detached 子进程 + FileTailer JSONL tail 推回前端。
 *
 * 核心模块分工：
 *   - lib/agent-runtime.js   三端 spawn 构造、事件归一化、错误格式化与超限识别
 *   - lib/session-store.js   会话元数据内存索引（写穿同步）
 *   - lib/config-store.js    五套配置文件 mtime 缓存、0600 原子写与掩码往返合并
 *   - lib/context-usage.js   64KB 反向尾扫真实水位估算与窗口解析
 *   - lib/auth.js            scrypt 密码哈希、token sha256 指纹与原子撤销
 *   - lib/client-ip.js       防 XFF 伪造的客户端 IP 解析
 *   - lib/codex-rollouts.js  Codex rollout 头部快扫与完整历史解析
 *   - lib/fs-utils.js        统一原子写、路径越界校验与 JSONL 扫描
 *
 * 协议契约：WS C→S 与 S→C 完整清单见 docs/PROTOCOL.md。
 * 详细架构、运行时模型、契约、配置见 docs/。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const { spawn, spawnSync } = require('child_process');
const { WebSocketServer } = require('ws');
const { atomicWriteFile, isPathInsideDir, walkJsonlFiles } = require('./lib/fs-utils');
const { createAgentRuntime, splitCodexModelSpec } = require('./lib/agent-runtime');
const {
  estimateClaudeContextUsage,
  estimateCodexContextUsage,
  shouldPreemptiveCompact,
  resolveClaudeContextWindow,
  resolveCodexContextWindow,
  readCodexModelContextWindow,
} = require('./lib/context-usage');
const { createAuthStore } = require('./lib/auth');
const { createCodexRolloutStore } = require('./lib/codex-rollouts');
const { createClientIpResolver } = require('./lib/client-ip');
const { createSessionIndex } = require('./lib/session-store');
const {
  maskSecret,
  mergeMaskedSecret,
  findMatchingNamedEntry,
  createJsonConfigStore,
} = require('./lib/config-store');

// Load .env
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^([^#=]+)=(.*)$/);
    if (m && !process.env[m[1].trim()]) process.env[m[1].trim()] = m[2].trim();
  }
}

const PORT = parseInt(process.env.PORT) || 8002;
const CLAUDE_PATH = process.env.CLAUDE_PATH || 'claude';
const CODEX_PATH = process.env.CODEX_PATH || 'codex';
// agy 默认装在用户目录（npm i -g @google-antigravity/cli → ~/.local/bin/agy），
// 找不到时回落 PATH 查找，spawn 失败由 formatRuntimeError 给出安装提示
const AGY_PATH = process.env.AGY_PATH
  || (process.env.HOME ? path.join(process.env.HOME, '.local', 'bin', 'agy') : 'agy');
const CONFIG_DIR = process.env.CC_WEB_CONFIG_DIR || path.join(__dirname, 'config');
const SESSIONS_DIR = process.env.CC_WEB_SESSIONS_DIR || path.join(__dirname, 'sessions');
const PUBLIC_DIR = process.env.CC_WEB_PUBLIC_DIR || path.join(__dirname, 'public');
const LOGS_DIR = process.env.CC_WEB_LOGS_DIR || path.join(__dirname, 'logs');
const ATTACHMENTS_DIR = path.join(SESSIONS_DIR, '_attachments');
const ATTACHMENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024;
const MAX_MESSAGE_ATTACHMENTS = 4;
const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
// 通用文件上传（v1.6.0）：非图片附件按扩展名白名单放行（取最后一段扩展名、小写比较，
// tar.gz 经 gz 命中、tgz 单列；可执行/脚本/风险类不在名单内，白名单外一律 415 拒绝）
const FILE_EXTENSION_WHITELIST = new Set([
  // 文档
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'csv', 'tsv',
  'json', 'log', 'xml', 'yaml', 'yml', 'ini', 'conf', 'toml', 'html', 'htm',
  // 代码
  'js', 'mjs', 'ts', 'jsx', 'tsx', 'py', 'go', 'rs', 'java', 'c', 'h', 'cpp',
  'hpp', 'cc', 'cs', 'php', 'rb', 'kt', 'swift', 'sql', 'css', 'vue', 'svelte',
  // 压缩包
  'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar',
]);
const NOTIFY_CONFIG_PATH = path.join(CONFIG_DIR, 'notify.json');
const AUTH_CONFIG_PATH = path.join(CONFIG_DIR, 'auth.json');
const TOKENS_PATH = path.join(CONFIG_DIR, 'tokens.json');
const MODEL_CONFIG_PATH = path.join(CONFIG_DIR, 'model.json');
const CODEX_CONFIG_PATH = path.join(CONFIG_DIR, 'codex.json');
const AGY_CONFIG_PATH = path.join(CONFIG_DIR, 'agy.json');
const BANNED_IPS_PATH = path.join(CONFIG_DIR, 'banned_ips.json');
const GROUPS_CONFIG_PATH = path.join(CONFIG_DIR, 'groups.json');
// WS 心跳间隔（毫秒）：每轮 ping 全部客户端，连续两轮无 pong 判定死连接 terminate
const WS_PING_INTERVAL_MS = parseInt(process.env.CC_WEB_WS_PING_INTERVAL_MS, 10) || 25000;

fs.mkdirSync(SESSIONS_DIR, { recursive: true });
fs.mkdirSync(LOGS_DIR, { recursive: true });
fs.mkdirSync(CONFIG_DIR, { recursive: true });
fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });

// === Process Lifecycle Logger ===
const LOG_FILE = path.join(LOGS_DIR, 'process.log');
const LOG_MAX_SIZE = 2 * 1024 * 1024; // 2MB per file

/**
 * 进程生命周期日志写入器。JSONL 格式，自动轮转（>2MB 重命名为 .old.log）。
 *
 * 事件类型：process_spawn / process_complete / ws_connect / ws_disconnect /
 * recovery_alive / recovery_dead / heartbeat（活跃进程每 60s 一次）。
 *
 * @param {'INFO'|'WARN'|'ERROR'} level
 * @param {string} event - 事件名（如 'process_spawn'）
 * @param {object} [data={}] - 事件数据
 */
function plog(level, event, data = {}) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    ...data,
  };
  const line = JSON.stringify(entry) + '\n';
  try {
    // Simple rotation: if file > 2MB, rename to .old and start fresh
    try {
      const stat = fs.statSync(LOG_FILE);
      if (stat.size > LOG_MAX_SIZE) {
        const oldFile = LOG_FILE.replace('.log', '.old.log');
        try { fs.unlinkSync(oldFile); } catch {}
        fs.renameSync(LOG_FILE, oldFile);
      }
    } catch {}
    fs.appendFileSync(LOG_FILE, line);
  } catch {}
}

// === Notification System ===
const DEFAULT_SUMMARY_CONFIG = {
  enabled: false,
  trigger: 'background', // 'background' | 'always'
  apiSource: 'claude',   // 'claude' | 'codex' | 'agy' | 'custom'
  apiBase: '',
  apiKey: '',
  model: '',
};

const notifyConfigStore = createJsonConfigStore({
  filePath: NOTIFY_CONFIG_PATH,
  atomicWriteJson: (...args) => atomicWriteJson(...args),
  mode: 0o600,
  normalize: (raw) => {
    const cfg = raw && typeof raw === 'object' ? raw : {};
    if (!cfg.summary) cfg.summary = { ...DEFAULT_SUMMARY_CONFIG };
    return cfg;
  },
  onMissing: () => {
    const token = process.env.PUSHPLUS_TOKEN || '';
    const config = {
      provider: token ? 'pushplus' : 'off',
      pushplus: { token },
      telegram: { botToken: '', chatId: '' },
      serverchan: { sendKey: '' },
      feishu: { webhook: '' },
      qqbot: { qmsgKey: '' },
      summary: { ...DEFAULT_SUMMARY_CONFIG },
    };
    saveNotifyConfig(config);
    return config;
  },
  defaultValue: () => ({
    provider: 'off',
    pushplus: { token: '' },
    telegram: { botToken: '', chatId: '' },
    serverchan: { sendKey: '' },
    feishu: { webhook: '' },
    qqbot: { qmsgKey: '' },
    summary: { ...DEFAULT_SUMMARY_CONFIG },
  }),
});

function loadNotifyConfig() {
  return notifyConfigStore.load();
}

function saveNotifyConfig(config) {
  // notify.json 可能含推送通道 token（pushplus/telegram/serverchan/feishu/qq），强制 0600
  // atomicWriteJson(NOTIFY_CONFIG_PATH, ...) 由 notifyConfigStore.save 统一执行并写穿更新缓存
  notifyConfigStore.save(config);
}

function maskToken(str) {
  return maskSecret(str);
}

function getNotifyConfigMasked() {
  const config = loadNotifyConfig();
  const s = config.summary || {};
  return {
    provider: config.provider,
    pushplus: { token: maskToken(config.pushplus?.token) },
    telegram: { botToken: maskToken(config.telegram?.botToken), chatId: config.telegram?.chatId || '' },
    serverchan: { sendKey: maskToken(config.serverchan?.sendKey) },
    feishu: { webhook: maskToken(config.feishu?.webhook) },
    qqbot: { qmsgKey: maskToken(config.qqbot?.qmsgKey) },
    summary: {
      enabled: !!s.enabled,
      trigger: s.trigger || 'background',
      apiSource: s.apiSource || 'claude',
      apiBase: s.apiBase || '',
      apiKey: maskToken(s.apiKey),
      model: s.model || '',
    },
  };
}

// === Notification Summary ===

// Per-channel content length limits (chars)
const NOTIFY_CONTENT_LIMITS = {
  telegram: 3800,
  qqbot: 3800,
  serverchan: 30000,
  pushplus: 18000,
  feishu: 18000,
};

function truncateForChannel(text, provider) {
  const limit = NOTIFY_CONTENT_LIMITS[provider] || 18000;
  if (text.length <= limit) return text;
  return text.slice(0, limit - 20) + '\n\n[内容已截断]';
}

function getSummaryApiCredentials(summaryConfig) {
  // Returns { apiBase, apiKey, model } or null
  const src = summaryConfig.apiSource || 'claude';
  if (src === 'claude') {
    const modelCfg = loadModelConfig();
    if (modelCfg.mode === 'custom' && modelCfg.activeTemplate) {
      const tpl = (modelCfg.templates || []).find(t => t.name === modelCfg.activeTemplate);
      if (tpl && tpl.apiKey && tpl.apiBase) {
        return { apiBase: tpl.apiBase, apiKey: tpl.apiKey, model: tpl.defaultModel || tpl.opusModel || '' };
      }
    }
    return null; // local mode — no API credentials available
  }
  if (src === 'codex') {
    const codexCfg = loadCodexConfig();
    if (codexCfg.mode === 'custom' && codexCfg.activeProfile) {
      const profile = (codexCfg.profiles || []).find(p => p.name === codexCfg.activeProfile);
      if (profile && profile.apiKey && profile.apiBase) {
        const resolvedModel = splitCodexModelSpec(summaryConfig.model || profile.model || DEFAULT_CODEX_MODEL).base || DEFAULT_CODEX_MODEL;
        return { apiBase: profile.apiBase, apiKey: profile.apiKey, model: resolvedModel };
      }
    }
    return null;
  }
  if (src === 'agy') {
    const agyCfg = loadAgyConfig();
    const tpl = resolveAgyTemplate(agyCfg, null);
    if (tpl && tpl.apiKey && tpl.apiBase) {
      return { apiBase: tpl.apiBase, apiKey: tpl.apiKey, model: summaryConfig.model || tpl.defaultModel || 'gemini-2.5-pro', protocol: 'gemini' };
    }
    return null;
  }
  if (src === 'custom') {
    if (summaryConfig.apiBase && summaryConfig.apiKey) {
      return { apiBase: summaryConfig.apiBase, apiKey: summaryConfig.apiKey, model: summaryConfig.model || '' };
    }
    return null;
  }
  return null;
}

function callSummaryApi(creds, prompt) {
  return new Promise((resolve) => {
    try {
      const base = creds.apiBase.replace(/\/+$/, '');
      if (creds.protocol === 'gemini') {
        const model = encodeURIComponent(creds.model || 'gemini-2.5-pro');
        const url = new URL(`${base}/v1beta/models/${model}:generateContent`);
        const mod = url.protocol === 'https:' ? require('https') : require('http');
        const body = JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: 1024 },
        });
        const req = mod.request(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': creds.apiKey,
            'Content-Length': Buffer.byteLength(body),
          },
          timeout: 20000,
        }, (res) => {
          let data = '';
          res.on('data', c => data += c);
          res.on('end', () => {
            try {
              const json = JSON.parse(data);
              const parts = json.candidates?.[0]?.content?.parts;
              const text = Array.isArray(parts) ? parts.map((p) => p?.text || '').join('') : '';
              resolve({ ok: !!text.trim(), text: text.trim() });
            } catch {
              resolve({ ok: false, text: '' });
            }
          });
        });
        req.on('error', () => resolve({ ok: false, text: '' }));
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, text: '' }); });
        req.write(body);
        req.end();
        return;
      }
      const url = new URL(base + '/v1/chat/completions');
      const mod = url.protocol === 'https:' ? require('https') : require('http');
      const model = creds.model || 'claude-opus-4-6';
      const body = JSON.stringify({
        model,
        max_tokens: 1024,
        messages: [{ role: 'user', content: prompt }],
      });
      const req = mod.request(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${creds.apiKey}`,
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: 20000,
      }, (res) => {
        let data = '';
        res.on('data', c => data += c);
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            const text = json.choices?.[0]?.message?.content || json.content?.[0]?.text || '';
            resolve({ ok: !!text, text: text.trim() });
          } catch {
            resolve({ ok: false, text: '' });
          }
        });
      });
      req.on('error', () => resolve({ ok: false, text: '' }));
      req.on('timeout', () => { req.destroy(); resolve({ ok: false, text: '' }); });
      req.write(body);
      req.end();
    } catch {
      resolve({ ok: false, text: '' });
    }
  });
}

function buildSummaryPrompt(sessionTitle, lastUserMsg, fullText, isError, errorDesc) {
  const userSnip = (lastUserMsg || '').slice(0, 300);
  const outputSnip = (fullText || '').slice(0, 15000);
  const base = `会话：${sessionTitle}\n用户请求：${userSnip}\n\n以下是助手的输出内容：\n${outputSnip}`;
  if (isError) {
    return base + `\n\n错误信息：${(errorDesc || '').slice(0, 300)}\n\n` +
      `请用纯文本简要说明本次任务做了什么、遇到了什么问题。` +
      `要求：1. 不超过 200 字  2. 可以有序号和适当分段  3. 不要罗列具体代码、函数名、文件路径等细节  4. 不使用 markdown 格式（无星号、井号、横线等符号）`;
  }
  return base + `\n\n请用纯文本简要说明本次任务做了什么、结论是否成功。` +
    `要求：1. 不超过 200 字  2. 可以有序号和适当分段  3. 不要罗列具体代码、函数名、文件路径等细节  4. 不使用 markdown 格式（无星号、井号、横线等符号）`;
}

async function buildNotifyContent(entry, session, completionError, contextLimitExceeded) {
  const title = session?.title || 'Untitled';
  const agent = entry.agent || 'claude';
  const agentLabel = agent === 'codex' ? 'Codex' : agent === 'agy' ? 'Antigravity' : 'Claude';
  const hasTools = (entry.toolCalls || []).length > 0;

  // Determine notify title
  let notifyTitle;
  if (contextLimitExceeded) {
    notifyTitle = `⚠ ${title} 上下文已压缩`;
  } else if (completionError) {
    notifyTitle = `✗ ${title} 任务异常`;
  } else if (hasTools) {
    notifyTitle = `✓ ${title} 任务完成`;
  } else {
    notifyTitle = `✓ ${title} 回复就绪`;
  }

  // Context limit: fixed message, no AI
  if (contextLimitExceeded) {
    return { title: notifyTitle, content: `${agentLabel} 会话上下文已达上限，已自动触发压缩。\n会话: ${title}` };
  }

  // Check if summary is enabled and applicable
  const notifyCfg = loadNotifyConfig();
  const summaryCfg = notifyCfg.summary || {};
  const summaryEnabled = !!summaryCfg.enabled;

  if (!summaryEnabled) {
    // Fallback: simple content
    const lines = [`会话: ${title}`];
    if (completionError) lines.push(`错误: ${completionError.slice(0, 200)}`);
    return { title: notifyTitle, content: lines.join('\n') };
  }

  const creds = getSummaryApiCredentials(summaryCfg);
  if (!creds) {
    // No credentials — fallback
    const lines = [`会话: ${title}`];
    if (completionError) lines.push(`错误: ${completionError.slice(0, 200)}`);
    return { title: notifyTitle, content: lines.join('\n') };
  }

  // Get last user message from session
  const messages = session?.messages || [];
  const lastUser = [...messages].reverse().find(m => m.role === 'user');
  const lastUserMsg = typeof lastUser?.content === 'string' ? lastUser.content : '';

  const prompt = buildSummaryPrompt(title, lastUserMsg, entry.fullText || '', !!completionError, completionError || '');
  const result = await callSummaryApi(creds, prompt);

  let bodyText;
  if (result.ok && result.text) {
    bodyText = result.text;
  } else {
    // Fallback on API failure
    const lines = [`会话: ${title}`];
    if (completionError) lines.push(`错误: ${completionError.slice(0, 200)}`);
    if (!result.ok) lines.push('（摘要生成失败，以上为原始信息）');
    bodyText = lines.join('\n');
  }

  return { title: notifyTitle, content: bodyText };
}

function sendNotification(title, content) {
  const config = loadNotifyConfig();
  if (!config.provider || config.provider === 'off') return Promise.resolve({ ok: true, skipped: true });
  const https = require('https');
  const truncated = truncateForChannel(content, config.provider);

  return new Promise((resolve) => {
    let url, data;
    let isFormData = false;
    switch (config.provider) {
      case 'pushplus': {
        if (!config.pushplus?.token) return resolve({ ok: false, error: 'PushPlus token 未配置' });
        url = 'https://www.pushplus.plus/send';
        data = JSON.stringify({ token: config.pushplus.token, title, content: truncated, template: 'txt' });
        break;
      }
      case 'telegram': {
        if (!config.telegram?.botToken || !config.telegram?.chatId) return resolve({ ok: false, error: 'Telegram botToken 或 chatId 未配置' });
        url = `https://api.telegram.org/bot${config.telegram.botToken}/sendMessage`;
        data = JSON.stringify({ chat_id: config.telegram.chatId, text: `${title}\n\n${truncated}` });
        break;
      }
      case 'serverchan': {
        if (!config.serverchan?.sendKey) return resolve({ ok: false, error: 'Server酱 sendKey 未配置' });
        url = `https://sctapi.ftqq.com/${config.serverchan.sendKey}.send`;
        data = JSON.stringify({ title, desp: truncated });
        break;
      }
      case 'feishu': {
        if (!config.feishu?.webhook) return resolve({ ok: false, error: '飞书 Webhook 未配置' });
        url = config.feishu.webhook;
        data = JSON.stringify({ msg_type: 'text', content: { text: `${title}\n\n${truncated}` } });
        break;
      }
      case 'qqbot': {
        if (!config.qqbot?.qmsgKey) return resolve({ ok: false, error: 'Qmsg Key 未配置' });
        url = `https://qmsg.zendee.cn/send/${config.qqbot.qmsgKey}`;
        data = `msg=${encodeURIComponent(`${title}\n\n${truncated}`)}`;
        isFormData = true;
        break;
      }
      default:
        return resolve({ ok: false, error: `未知通知方式: ${config.provider}` });
    }

    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return resolve({ ok: false, error: `无效的通知 URL: ${url}` });
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return resolve({ ok: false, error: `不支持的通知协议: ${parsed.protocol}` });
    }
    const contentType = isFormData ? 'application/x-www-form-urlencoded' : 'application/json';
    const reqOptions = {
      method: 'POST',
      headers: { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(data) },
    };
    const transport = parsed.protocol === 'http:' ? http : https;
    const req = transport.request(parsed, reqOptions, (res) => {
      let body = '';
      res.on('data', (c) => body += c);
      res.on('end', () => {
        plog('INFO', 'notify_response', { provider: config.provider, status: res.statusCode, body: body.slice(0, 200) });
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: body.slice(0, 200) });
      });
    });
    req.on('error', (e) => {
      plog('WARN', 'notify_error', { provider: config.provider, error: e.message });
      resolve({ ok: false, error: e.message });
    });
    req.write(data);
    req.end();
  });
}

// Load config on startup (ensures migration)
loadNotifyConfig();

// === Auth Config ===
function generateRandomPassword(length = 12) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  const bytes = crypto.randomBytes(length);
  for (let i = 0; i < length; i++) {
    result += chars[bytes[i] % chars.length];
  }
  return result;
}

const authStore = createAuthStore({ AUTH_CONFIG_PATH, TOKENS_PATH });

function saveAuthConfigAtomic(config) {
  // 原子写 auth.json（tmp + fsync + rename, 0600，委托 lib/fs-utils.js）
  atomicWriteFile(AUTH_CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600, fsync: true });
}

function loadAuthConfig() {
  // Priority 1: config/auth.json exists
  try {
    if (fs.existsSync(AUTH_CONFIG_PATH)) {
      const raw = JSON.parse(fs.readFileSync(AUTH_CONFIG_PATH, 'utf8'));
      // 新 schema（alg=scrypt）：直接用
      if (raw && raw.alg === 'scrypt' && raw.hash) return raw;
      // 旧 schema（含明文 password）：自动迁移为哈希
      const migrated = authStore.migrateFromPlaintext(raw);
      if (migrated) {
        migrated.mustChange = !!raw.mustChange;
        saveAuthConfigAtomic(migrated);
        plog('INFO', 'auth_migrated', { from: 'plaintext', to: 'scrypt' });
        return migrated;
      }
    }
  } catch (e) {
    plog('WARN', 'auth_load_failed', { error: String(e && e.message) });
  }

  // Priority 2: .env has CC_WEB_PASSWORD → migrate
  const envPw = process.env.CC_WEB_PASSWORD;
  if (envPw && envPw !== 'changeme') {
    const config = { ...authStore.hashPassword(envPw), mustChange: false, version: 2 };
    saveAuthConfigAtomic(config);
    return config;
  }

  // Priority 3: Generate random password
  const pw = generateRandomPassword(12);
  const config = { ...authStore.hashPassword(pw), mustChange: true, version: 2 };
  saveAuthConfigAtomic(config);
  console.log('========================================');
  console.log('  自动生成初始密码: ' + pw);
  console.log('  首次登录后将要求修改密码');
  console.log('========================================');
  return config;
}

function validatePasswordStrength(pw) {
  if (!pw || pw.length < 8) {
    return { valid: false, message: '密码长度至少 8 位' };
  }
  let types = 0;
  if (/[a-z]/.test(pw)) types++;
  if (/[A-Z]/.test(pw)) types++;
  if (/[0-9]/.test(pw)) types++;
  if (/[^a-zA-Z0-9]/.test(pw)) types++;
  if (types < 2) {
    return { valid: false, message: '密码需包含至少 2 种字符类型（大写/小写/数字/特殊字符）' };
  }
  return { valid: true, message: '' };
}

let authConfig = null;

function ensureAuthLoaded() {
  if (!authConfig) {
    authConfig = loadAuthConfig();
    // 启动时加载持久化 token（清过期）
    const { map, dirty } = authStore.loadTokens();
    tokenDiskMtimeMs = getTokensFileMtimeMs();
    // 转换为统一内存结构：digest -> { record, lastActive }
    tokenMemory = new Map();
    for (const [digest, rec] of map) {
      tokenMemory.set(digest, { record: rec, lastActive: Date.now() });
    }
    if (dirty) persistTokens();
  }
  return authConfig;
}

// 活跃 token：digest（sha256）-> { record, lastActive }
// record 含 issuedAt/expiresAt，lastActive 用于内存活跃续期
let tokenMemory = new Map();
let tokenDirty = false;
let tokenDiskMtimeMs = null;
const TOKEN_TTL = authStore.TOKEN_TTL_MS;

function getTokensFileMtimeMs() {
  try { return fs.statSync(TOKENS_PATH).mtimeMs; } catch { return null; }
}

function persistTokens() {
  const records = Array.from(tokenMemory.values()).map((entry) => entry.record);
  authStore.saveTokens(records);
  tokenDirty = false;
  tokenDiskMtimeMs = getTokensFileMtimeMs();
}

function reloadTokensIfChangedOnDisk() {
  const mtimeMs = getTokensFileMtimeMs();
  if (mtimeMs === null || mtimeMs === tokenDiskMtimeMs) return false;
  const { map, dirty } = authStore.loadTokens();
  tokenDiskMtimeMs = mtimeMs;
  if (dirty) {
    authStore.saveTokens(Array.from(map.values()));
    tokenDiskMtimeMs = getTokensFileMtimeMs();
  }
  const now = Date.now();
  // 以磁盘最新集合为准同步内存（新增外部签发 token，并移除已在磁盘被撤销的 token）
  for (const digest of Array.from(tokenMemory.keys())) {
    if (!map.has(digest)) tokenMemory.delete(digest);
  }
  for (const [digest, rec] of map) {
    if (!tokenMemory.has(digest)) {
      tokenMemory.set(digest, { record: rec, lastActive: now });
    }
  }
  return true;
}

// 校验 token：内存命中优先（续期 lastActive + expiresAt），未命中仅在磁盘 mtime 变化时重载（防无效 token 触发磁盘读放大）
function isTokenValid(token) {
  if (!token || typeof token !== 'string') return false;
  ensureAuthLoaded();
  const digest = authStore.digestOf(token);
  const now = Date.now();
  let hit = tokenMemory.get(digest);
  if (!hit && reloadTokensIfChangedOnDisk()) {
    hit = tokenMemory.get(digest);
  }
  if (!hit) return false;
  // 绝对过期（7d）：拒绝，不滚动续期
  const absExp = Date.parse(hit.record.absoluteExpiresAt || '');
  if (Number.isFinite(absExp) && absExp < now) {
    tokenMemory.delete(digest);
    persistTokens();
    return false;
  }
  const exp = Date.parse(hit.record.expiresAt || '');
  if (Number.isFinite(exp) && exp < now) {
    tokenMemory.delete(digest);
    persistTokens();
    return false;
  }
  // 续期：滚动 24h 活跃窗口（不动 absoluteExpiresAt），标记脏由定时刷盘持久化
  const prevExp = Date.parse(hit.record.expiresAt || '');
  hit.lastActive = now;
  const nextExp = now + TOKEN_TTL;
  if (!Number.isFinite(prevExp) || nextExp - prevExp > 5 * 60 * 1000) {
    hit.record.expiresAt = new Date(nextExp).toISOString();
    tokenDirty = true;
  }
  return true;
}

setInterval(() => {
  const now = Date.now();
  let changed = tokenDirty;
  for (const [digest, entry] of tokenMemory) {
    const exp = Date.parse(entry.record.expiresAt || '');
    const absExp = Date.parse(entry.record.absoluteExpiresAt || '');
    if ((Number.isFinite(exp) && exp < now) || (Number.isFinite(absExp) && absExp < now)) {
      tokenMemory.delete(digest);
      changed = true;
    }
  }
  if (changed) persistTokens();
}, 15 * 60 * 1000).unref();

// === Anti-brute-force ===
const AUTH_FAIL_WINDOW = 5 * 60 * 1000; // 5 minutes
const AUTH_FAIL_MAX = 3;
const BAN_DURATION = 7 * 24 * 60 * 60 * 1000; // 7 days
const authFailures = new Map(); // ip -> [timestamp, ...]
let bannedIPs = new Map(); // ip -> expireTimestamp

// Tailscale / loopback whitelist — never ban these IPs.
// Extra whitelist can be provided via env var (comma/space separated):
//   CC_WEB_IP_WHITELIST="<ip1>,<ip2>"
const EXTRA_WHITELIST_IPS = new Set(
  String(process.env.CC_WEB_IP_WHITELIST || '')
    .split(/[\s,]+/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => s.replace(/^::ffff:/, ''))
);

// 可信代理 CIDR/IP 列表（仅这些来源的 X-Forwarded-For 才被信任）：
//   CC_WEB_TRUSTED_PROXIES="127.0.0.1,10.0.0.0/8,::1,2001:db8::/32"
// 默认空 = 不信任任何 XFF（最严格，clientIP = socket.remoteAddress）
// 文档必须强调：反向代理需主动清洗客户端伪造的 XFF 头
// （Nginx: proxy_set_header X-Forwarded-For $remote_addr;）
// 实现与单测见 lib/client-ip.js。
const clientIpResolver = createClientIpResolver(process.env.CC_WEB_TRUSTED_PROXIES);
const isTrustedProxy = clientIpResolver.isTrustedProxy;
const resolveClientIP = clientIpResolver.resolveClientIP;

function isTailscaleIP(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  return a === 100 && b >= 64 && b <= 127;
}

function isWhitelistedIP(ip) {
  if (!ip) return false;
  const cleaned = ip.replace(/^::ffff:/, '');
  return cleaned === '127.0.0.1'
    || cleaned === '::1'
    || isTailscaleIP(cleaned)
    || EXTRA_WHITELIST_IPS.has(cleaned);
}

function loadBannedIPs() {
  try {
    if (fs.existsSync(BANNED_IPS_PATH)) {
      const data = JSON.parse(fs.readFileSync(BANNED_IPS_PATH, 'utf8'));
      if (Array.isArray(data)) {
        const exp = Date.now() + BAN_DURATION;
        bannedIPs = new Map(data.map(ip => [ip, exp]));
      } else {
        bannedIPs = new Map(Object.entries(data).map(([ip, t]) => [ip, Number(t)]));
      }
    }
  } catch { bannedIPs = new Map(); }
}
function saveBannedIPs() {
  const obj = Object.fromEntries(bannedIPs);
  atomicWriteJson(BANNED_IPS_PATH, JSON.stringify(obj, null, 2));
}
loadBannedIPs();

function isBanned(ip) {
  if (!ip || !bannedIPs.has(ip)) return false;
  const exp = bannedIPs.get(ip);
  if (exp !== -1 && Date.now() > exp) {
    bannedIPs.delete(ip);
    saveBannedIPs();
    return false;
  }
  return true;
}

function recordAuthFailure(ip) {
  if (!ip || isWhitelistedIP(ip)) return false;
  const now = Date.now();
  let list = authFailures.get(ip) || [];
  list.push(now);
  list = list.filter(t => now - t < AUTH_FAIL_WINDOW);
  authFailures.set(ip, list);
  if (list.length >= AUTH_FAIL_MAX) {
    bannedIPs.set(ip, Date.now() + BAN_DURATION);
    saveBannedIPs();
    authFailures.delete(ip);
    plog('WARN', 'ip_banned', { ip, reason: `${AUTH_FAIL_MAX} failed auth in ${AUTH_FAIL_WINDOW / 1000}s` });
    return true;
  }
  return false;
}

// Pending slash command metadata: sessionId -> { kind: string }
const pendingSlashCommands = new Map();

// Pending compact retry metadata: sessionId -> { text: string, mode: string, reason: string }
const pendingCompactRetries = new Map();

// P2 预防性水位压缩阈值（%）：Claude resume 前读 transcript jsonl 水位，
// 达到 窗口大小 × 该比例 则先自动 /compact 再重放原消息（CC_WEB_AUTOCOMPACT_PCT 可调，收敛到 10-99）
const AUTOCOMPACT_PCT = Math.min(99, Math.max(10, parseInt(process.env.CC_WEB_AUTOCOMPACT_PCT, 10) || 80));

// P2 防循环护栏：已对本会话做过预防压缩、且尚未观察到一次正常完成前，不再重复预防压缩。
// 非压缩进程正常退出 / 手动 /compact / 删除会话 时解除。
const preemptCompactGuard = new Set();

// Per-session loop timers. Schedule data itself is persisted on session.loop.
const activeLoops = new Map();
const LOOP_MIN_INTERVAL_MS = 1000;
const LOOP_MAX_INTERVAL_MS = 24 * 60 * 60 * 1000;

// Active processes: sessionId -> { pid, proc, fullText, toolCalls, lastCost, tailer, ... }
// 在线查看端由 wsSessionMap 动态维护，支持多标签页/多终端同时实时观看同一运行中会话
const activeProcesses = new Map();

// Track which session each ws is viewing: ws -> sessionId
const wsSessionMap = new Map();

// Default fallback MODEL_MAP (overridden by model config at runtime)
// v1.6.1 起模型名原样传递，不再追加 [1m] 后缀（窗口大小由 lib/context-usage.js 按 CLI 配置解析）
let MODEL_MAP = {
  opus: 'claude-opus-4-6',
  sonnet: 'claude-sonnet-4-6',
  haiku: 'claude-haiku-4-5-20251001',
};

const VALID_AGENTS = new Set(['claude', 'codex', 'agy']);

// Final fallback only. New Codex sessions prefer:
// 1) active custom profile model
// 2) ~/.codex/config.toml top-level model
// 3) this constant
const DEFAULT_CODEX_MODEL = 'gpt-5.5';

// === Model Config ===
const DEFAULT_MODEL_CONFIG = {
  mode: 'local',      // 'local' | 'custom'
  templates: [],      // array of { name, apiKey, apiBase, defaultModel, opusModel, sonnetModel, haikuModel }
  activeTemplate: '', // name of active template (for 'custom' mode)
  localSnapshot: {},  // saved snapshot of local ~/.claude/settings.json API config
};

const DEFAULT_CODEX_CONFIG = {
  mode: 'local',
  activeProfile: '',
  profiles: [],
  enableSearch: false,
  supportsSearch: false,
  localSnapshot: {},  // saved snapshot of local ~/.codex config (archive-only, no restore)
};

function normalizeCodexModelList(models, defaultModel = '') {
  const seen = new Set();
  const list = [];

  function addModel(value) {
    const model = String(value || '').trim();
    if (!model || seen.has(model)) return;
    seen.add(model);
    list.push(model);
  }

  if (Array.isArray(models)) {
    models.forEach(addModel);
  }
  addModel(defaultModel);
  return list;
}

function readCodexLocalConfigSnapshot() {
  const homeDir = process.env.HOME || process.env.USERPROFILE || '';
  const config = { apiKey: '', apiBase: '', model: '' };
  let sourceFound = false;
  let hasApiKey = false;

  const codexConfigToml = path.join(homeDir, '.codex', 'config.toml');
  try {
    if (fs.existsSync(codexConfigToml)) {
      sourceFound = true;
      const toml = fs.readFileSync(codexConfigToml, 'utf8');
      const baseMatch = toml.match(/base_url\s*=\s*"([^"]+)"/);
      const modelMatch = toml.match(/^\s*model\s*=\s*"([^"]+)"/m);
      if (baseMatch) config.apiBase = baseMatch[1];
      if (modelMatch) config.model = modelMatch[1];
    }
  } catch {}

  const codexAuthJson = path.join(homeDir, '.codex', 'auth.json');
  try {
    if (fs.existsSync(codexAuthJson)) {
      sourceFound = true;
      const auth = JSON.parse(fs.readFileSync(codexAuthJson, 'utf8'));
      if (auth.OPENAI_API_KEY) {
        config.apiKey = auth.OPENAI_API_KEY;
        hasApiKey = true;
      }
    }
  } catch {}

  return { config, sourceFound, hasApiKey };
}

function resolveDefaultCodexModel() {
  const codexConfig = loadCodexConfig();
  if (codexConfig.mode === 'custom' && codexConfig.activeProfile) {
    const activeProfile = (codexConfig.profiles || []).find((profile) => profile.name === codexConfig.activeProfile);
    const profileModel = String(activeProfile?.model || '').trim();
    return profileModel || DEFAULT_CODEX_MODEL;
  }
  const localModel = String(readCodexLocalConfigSnapshot().config.model || '').trim();
  return localModel || DEFAULT_CODEX_MODEL;
}

// agy 模型跟随 agy 专属配置（config/agy.json）的激活模板，与 claude/codex 配置无关
function resolveDefaultAgyModel() {
  const cfg = loadAgyConfig();
  const tpl = (cfg.templates || []).find((t) => t.name === cfg.activeTemplate);
  return String(tpl?.defaultModel || '').trim();
}

const modelConfigStore = createJsonConfigStore({
  filePath: MODEL_CONFIG_PATH,
  atomicWriteJson: (...args) => atomicWriteJson(...args),
  mode: 0o600,
  defaultValue: DEFAULT_MODEL_CONFIG,
  normalize: (raw) => {
    const cfg = raw && typeof raw === 'object' ? raw : { ...DEFAULT_MODEL_CONFIG };
    if (!cfg.localSnapshot) cfg.localSnapshot = {};
    return cfg;
  },
});

function loadModelConfig() {
  return modelConfigStore.load();
}

function saveModelConfig(config) {
  // atomicWriteJson(MODEL_CONFIG_PATH, ...) 由 modelConfigStore.save 统一执行（0600 + 写穿缓存）
  modelConfigStore.save(config);
}

const codexConfigStore = createJsonConfigStore({
  filePath: CODEX_CONFIG_PATH,
  atomicWriteJson: (...args) => atomicWriteJson(...args),
  mode: 0o600,
  defaultValue: DEFAULT_CODEX_CONFIG,
  normalize: (raw) => ({
    mode: raw?.mode === 'custom' ? 'custom' : 'local',
    activeProfile: raw?.activeProfile || '',
    profiles: Array.isArray(raw?.profiles) ? raw.profiles.map((profile) => ({
      name: String(profile?.name || '').trim(),
      apiKey: String(profile?.apiKey || ''),
      apiBase: String(profile?.apiBase || '').trim(),
      model: String(profile?.model || '').trim(),
      models: normalizeCodexModelList(profile?.models, profile?.model),
    })).filter((profile) => profile.name) : [],
    enableSearch: false,
    supportsSearch: false,
    storedEnableSearch: !!raw?.enableSearch,
    localSnapshot: raw?.localSnapshot || {},
  }),
  serialize: (config) => ({
    mode: config.mode === 'custom' ? 'custom' : 'local',
    activeProfile: config.activeProfile || '',
    profiles: Array.isArray(config.profiles) ? config.profiles.map((profile) => ({
      name: String(profile?.name || '').trim(),
      apiKey: String(profile?.apiKey || ''),
      apiBase: String(profile?.apiBase || '').trim(),
      model: String(profile?.model || '').trim(),
      models: normalizeCodexModelList(profile?.models, profile?.model),
    })).filter((profile) => profile.name) : [],
    enableSearch: false,
    localSnapshot: config.localSnapshot || {},
  }),
});

function loadCodexConfig() {
  return codexConfigStore.load();
}

function saveCodexConfig(config) {
  // atomicWriteJson(CODEX_CONFIG_PATH, ...) 由 codexConfigStore.save 统一执行（0600 + 写穿缓存）
  codexConfigStore.save(config);
}

function maskSnapshotSecret(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return {};
  const copy = { ...snapshot };
  if (typeof copy.apiKey === 'string' && copy.apiKey) {
    copy.apiKey = maskSecret(copy.apiKey);
  }
  return copy;
}

function mergeLocalSnapshot(incomingSnapshot, existingSnapshot) {
  const existing = existingSnapshot && typeof existingSnapshot === 'object' ? existingSnapshot : {};
  if (!incomingSnapshot || typeof incomingSnapshot !== 'object' || Object.keys(incomingSnapshot).length === 0) {
    return existing;
  }
  return {
    ...incomingSnapshot,
    apiKey: mergeMaskedSecret(incomingSnapshot.apiKey, existing.apiKey || '', { keepOnEmpty: true }),
  };
}

function readClaudeLocalConfigSnapshot() {
  let settings = {};
  let sourceFound = false;
  try {
    if (fs.existsSync(CLAUDE_SETTINGS_PATH)) {
      settings = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf8'));
      sourceFound = true;
    }
  } catch {}
  const env = settings.env || {};
  const config = {
    apiKey: env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '',
    apiBase: env.ANTHROPIC_BASE_URL || '',
    defaultModel: env.ANTHROPIC_MODEL || '',
    opusModel: env.ANTHROPIC_DEFAULT_OPUS_MODEL || '',
    sonnetModel: env.ANTHROPIC_DEFAULT_SONNET_MODEL || '',
    haikuModel: env.ANTHROPIC_DEFAULT_HAIKU_MODEL || '',
  };
  return { config, sourceFound };
}

function getCodexConfigMasked() {
  const config = loadCodexConfig();
  return {
    mode: config.mode === 'custom' ? 'custom' : 'local',
    activeProfile: config.activeProfile || '',
    profiles: (config.profiles || []).map((profile) => ({
      name: profile.name,
      apiKey: maskSecret(profile.apiKey),
      apiBase: profile.apiBase || '',
      model: profile.model || '',
      models: normalizeCodexModelList(profile.models, profile.model),
    })),
    enableSearch: false,
    supportsSearch: false,
    storedEnableSearch: !!config.storedEnableSearch,
    localSnapshot: maskSnapshotSecret(config.localSnapshot),
  };
}

// === Antigravity(agy) 专属 API 配置 ===
// 与 claude 的 model.json、codex 的 codex.json 完全独立，只服务 agy(Gemini 原生协议)。
const DEFAULT_AGY_CONFIG = { activeTemplate: '', templates: [] };

function normalizeAgyConfig(raw) {
  return {
    activeTemplate: String(raw?.activeTemplate || '').trim(),
    templates: Array.isArray(raw?.templates) ? raw.templates.map((t) => ({
      name: String(t?.name || '').trim(),
      apiKey: String(t?.apiKey || ''),
      apiBase: String(t?.apiBase || '').trim(),
      defaultModel: String(t?.defaultModel || '').trim(),
    })).filter((t) => t.name) : [],
  };
}

// 首次启动自动初始化：从 model.json 里找第一个 defaultModel 为 gemini 系列且填全的模板
// 复制为唯一模板并激活；找不到则返回 null（空配置，由设置界面引导填写）。
function initializeAgyConfigFromModelConfig() {
  const modelCfg = loadModelConfig();
  const geminiTpl = (modelCfg.templates || []).find(
    (t) => t && t.name && t.apiKey && t.apiBase && /^gemini/i.test(String(t.defaultModel || '').trim())
  );
  if (!geminiTpl) return null;
  const config = {
    activeTemplate: geminiTpl.name,
    templates: [{
      name: String(geminiTpl.name).trim(),
      apiKey: String(geminiTpl.apiKey),
      apiBase: String(geminiTpl.apiBase || '').trim(),
      defaultModel: String(geminiTpl.defaultModel || '').trim(),
    }],
  };
  saveAgyConfig(config);
  plog('INFO', 'agy_config_initialized', { activeTemplate: config.activeTemplate });
  return config;
}

const agyConfigStore = createJsonConfigStore({
  filePath: AGY_CONFIG_PATH,
  atomicWriteJson: (...args) => atomicWriteJson(...args),
  mode: 0o600,
  defaultValue: DEFAULT_AGY_CONFIG,
  normalize: normalizeAgyConfig,
  serialize: (config) => ({
    activeTemplate: config.activeTemplate || '',
    templates: (config.templates || []).map((t) => ({
      name: String(t?.name || '').trim(),
      apiKey: String(t?.apiKey || ''),
      apiBase: String(t?.apiBase || '').trim(),
      defaultModel: String(t?.defaultModel || '').trim(),
    })).filter((t) => t.name),
  }),
  onMissing: initializeAgyConfigFromModelConfig,
  onLoadError: (e) => plog('ERROR', 'agy_config_load_failed', { error: String(e && e.message || e) }),
});

function loadAgyConfig() {
  return agyConfigStore.load();
}

function saveAgyConfig(config) {
  // atomicWriteJson(AGY_CONFIG_PATH, ...) 由 agyConfigStore.save 统一执行（0600 + 写穿缓存）
  agyConfigStore.save(config);
}

function getAgyConfigMasked() {
  const config = loadAgyConfig();
  return {
    activeTemplate: config.activeTemplate,
    templates: config.templates.map((t) => ({
      name: t.name,
      apiKey: maskSecret(t.apiKey),
      apiBase: t.apiBase,
      defaultModel: t.defaultModel,
    })),
  };
}

function getModelConfigMasked() {
  const config = loadModelConfig();
  return {
    mode: config.mode,
    activeTemplate: config.activeTemplate,
    templates: (config.templates || []).map(t => ({
      name: t.name,
      apiKey: maskSecret(t.apiKey),
      apiBase: t.apiBase || '',
      defaultModel: t.defaultModel || '',
      opusModel: t.opusModel || '',
      sonnetModel: t.sonnetModel || '',
      haikuModel: t.haikuModel || '',
    })),
    localSnapshot: maskSnapshotSecret(config.localSnapshot),
  };
}

// === Dev Config (GitHub / SSH) ===
const DEV_CONFIG_PATH = path.join(CONFIG_DIR, 'dev.json');
const DEFAULT_DEV_CONFIG = { github: { token: '', repos: [] }, ssh: { hosts: [] }, cloudflare: { apiToken: '', zones: [] } };

const devConfigStore = createJsonConfigStore({
  filePath: DEV_CONFIG_PATH,
  atomicWriteJson: (...args) => atomicWriteJson(...args),
  mode: 0o600,
  defaultValue: DEFAULT_DEV_CONFIG,
  normalize: (raw) => ({
    github: {
      token: raw?.github?.token || '',
      repos: Array.isArray(raw?.github?.repos) ? raw.github.repos : [],
    },
    ssh: {
      hosts: Array.isArray(raw?.ssh?.hosts) ? raw.ssh.hosts : [],
    },
    cloudflare: {
      apiToken: raw?.cloudflare?.apiToken || '',
      zones: Array.isArray(raw?.cloudflare?.zones) ? raw.cloudflare.zones : [],
    },
  }),
});

function loadDevConfig() {
  return devConfigStore.load();
}

function saveDevConfig(config) {
  // atomicWriteJson(DEV_CONFIG_PATH, ...) 由 devConfigStore.save 统一执行（0600 + 写穿缓存）
  devConfigStore.save(config);
}

function getDevConfigMasked() {
  const config = loadDevConfig();
  return {
    github: {
      token: maskSecret(config.github.token),
      repos: config.github.repos || [],
    },
    ssh: {
      hosts: (config.ssh.hosts || []).map(h => ({
        id: h.id || '',
        name: h.name || '',
        host: h.host || '',
        port: h.port || 22,
        user: h.user || '',
        authType: h.authType || 'key',
        identityFile: h.identityFile || '',
        password: maskSecret(h.password || ''),
        description: h.description || '',
      })),
    },
    cloudflare: {
      apiToken: maskSecret(config.cloudflare.apiToken),
      zones: (config.cloudflare.zones || []).map(z => ({
        id: z.id || '',
        name: z.name || '',
        notes: z.notes || '',
      })),
    },
  };
}

function handleSaveDevConfig(ws, msg) {
  if (!msg.config || typeof msg.config !== 'object') {
    return wsSend(ws, { type: 'error', message: '无效的开发者配置' });
  }
  const current = loadDevConfig();
  const token = mergeMaskedSecret(msg.config.github?.token, current.github?.token || '');
  const repos = Array.isArray(msg.config.github?.repos) ? msg.config.github.repos.map(r => ({
    id: r.id || ('r_' + crypto.randomBytes(4).toString('hex')),
    name: String(r.name || '').trim(),
    url: String(r.url || '').trim(),
    branch: String(r.branch || 'main').trim(),
    notes: String(r.notes || '').trim(),
  })).filter(r => r.name && r.url) : [];
  const oldHosts = Array.isArray(current.ssh?.hosts) ? current.ssh.hosts : [];
  const hosts = Array.isArray(msg.config.ssh?.hosts) ? msg.config.ssh.hosts.map(h => {
    const old = oldHosts.find(oh => oh.id === h.id || oh.name === h.name);
    const authType = h.authType === 'password' ? 'password' : 'key';
    const password = mergeMaskedSecret(h.password, old?.password || '');
    return {
      id: h.id || ('h_' + crypto.randomBytes(4).toString('hex')),
      name: String(h.name || '').trim(),
      host: String(h.host || '').trim(),
      port: parseInt(h.port) || 22,
      user: String(h.user || '').trim(),
      authType,
      identityFile: authType === 'key' ? String(h.identityFile || '').trim() : '',
      password: authType === 'password' ? password : '',
      description: String(h.description || '').trim(),
    };
  }).filter(h => h.name && h.host) : [];
  const resolvedCfToken = mergeMaskedSecret(msg.config.cloudflare?.apiToken, current.cloudflare?.apiToken || '');
  const zones = Array.isArray(msg.config.cloudflare?.zones) ? msg.config.cloudflare.zones.map(z => ({
    id: z.id || ('z_' + crypto.randomBytes(4).toString('hex')),
    name: String(z.name || '').trim(),
    notes: String(z.notes || '').trim(),
  })).filter(z => z.name) : [];
  const merged = { github: { token, repos }, ssh: { hosts }, cloudflare: { apiToken: resolvedCfToken, zones } };
  saveDevConfig(merged);
  plog('INFO', 'dev_config_saved', { repoCount: repos.length, hostCount: hosts.length, zoneCount: zones.length });
  wsSend(ws, { type: 'dev_config', config: getDevConfigMasked() });
  wsSend(ws, { type: 'system_message', message: '开发者配置已保存' });
}

const CODEX_RUNTIME_HOME = path.join(CONFIG_DIR, 'codex-runtime-home');

function tomlString(value) {
  return JSON.stringify(String(value || ''));
}

function normalizeCodexRuntimeApiBase(apiBase) {
  const raw = String(apiBase || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (!url.pathname || url.pathname === '/') {
      url.pathname = '/v1';
      return url.toString().replace(/\/+$/, '');
    }
    return url.toString().replace(/\/+$/, '');
  } catch {
    return raw;
  }
}

const CODEX_SESSION_HOME_ROOT = path.join(CONFIG_DIR, 'codex-session-home');
const CODEX_PROFILE_HOME_ROOT = path.join(CONFIG_DIR, 'codex-profile-home');

function codexProfileHomeDir(runtimeKey) {
  const key = String(runtimeKey || 'local');
  if (key === 'local') {
    return path.join(CODEX_PROFILE_HOME_ROOT, 'local');
  }
  const hash = crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);
  return path.join(CODEX_PROFILE_HOME_ROOT, `profile-${hash}`);
}

function copyCodexThreadRollouts(threadId, targetHomeDir, extraSourceDirs = []) {
  if (!threadId || !targetHomeDir) return;
  const targetSessionsDir = path.join(targetHomeDir, 'sessions');
  fs.mkdirSync(targetSessionsDir, { recursive: true });
  // 目标目录若已含该 thread 的 rollout，直接跳过（避免每次发消息递归扫描复制）
  try {
    if (walkJsonlFiles(targetSessionsDir).some((f) => f.includes(threadId))) return;
  } catch {}
  const sourceDirs = [
    ...extraSourceDirs,
    CODEX_SESSIONS_DIR,
    path.join(CODEX_RUNTIME_HOME, 'sessions'),
  ].filter(Boolean);
  for (const sourceDir of sourceDirs) {
    if (path.resolve(sourceDir) === path.resolve(targetSessionsDir)) continue;
    try {
      for (const filePath of walkJsonlFiles(sourceDir)) {
        if (!filePath.includes(threadId)) continue;
        const rel = path.relative(sourceDir, filePath);
        if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
        const target = path.join(targetSessionsDir, rel);
        if (fs.existsSync(target)) continue;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(filePath, target);
      }
    } catch {}
  }
}

function prepareCodexLocalRuntimeHome(homeDir) {
  fs.mkdirSync(homeDir, { recursive: true });
  const sourceHome = path.join(process.env.HOME || process.env.USERPROFILE || '', '.codex');
  for (const filename of ['config.toml', 'auth.json']) {
    try {
      const source = path.join(sourceHome, filename);
      if (!fs.existsSync(source)) continue;
      const target = path.join(homeDir, filename);
      const data = fs.readFileSync(source);
      atomicWriteJson(target, data, 0o600);
    } catch {}
  }
}

function cleanupOrphanCodexSessionHomes() {
  try {
    if (!fs.existsSync(CODEX_SESSION_HOME_ROOT)) return;
    const referencedDirs = new Set();
    for (const meta of sessionIndex.getAll()) {
      if (meta.codexHomeDir && isPathInsideDir(meta.codexHomeDir, CODEX_SESSION_HOME_ROOT)) {
        referencedDirs.add(path.resolve(meta.codexHomeDir));
      }
      referencedDirs.add(path.resolve(path.join(CODEX_SESSION_HOME_ROOT, sanitizeId(meta.id))));
    }
    let removed = 0;
    let tmpCleaned = 0;
    for (const entry of fs.readdirSync(CODEX_SESSION_HOME_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.resolve(path.join(CODEX_SESSION_HOME_ROOT, entry.name));
      if (!referencedDirs.has(fullPath)) {
        try {
          fs.rmSync(fullPath, { recursive: true, force: true });
          removed++;
        } catch {}
        continue;
      }
      // 历史 per-session 目录仅用于兜底读取 sessions/*.jsonl 与 config.toml，不再作为活跃 CODEX_HOME；
      // 清理 Codex CLI 留下的大型运行时垃圾（.tmp/、tmp/、shell_snapshots/、skills/、sqlite 缓存库等），保留 sessions/ 与 config.toml。
      const legacyGarbage = [
        '.tmp', 'tmp', 'shell_snapshots', 'skills', 'thread-writer-locks',
        'thread_history_1.sqlite', 'thread_history_1.sqlite-wal', 'thread_history_1.sqlite-shm',
        'state_5.sqlite', 'state_5.sqlite-wal', 'state_5.sqlite-shm',
        'logs_2.sqlite', 'logs_2.sqlite-wal', 'logs_2.sqlite-shm',
        'memories_1.sqlite', 'memories_1.sqlite-wal', 'memories_1.sqlite-shm',
        'goals_1.sqlite', 'queue_1.sqlite',
      ];
      for (const name of legacyGarbage) {
        const target = path.join(fullPath, name);
        if (isPathInsideDir(target, CODEX_SESSION_HOME_ROOT) && fs.existsSync(target)) {
          try {
            fs.rmSync(target, { recursive: true, force: true });
            tmpCleaned++;
          } catch {}
        }
      }
    }
    if (removed > 0 || tmpCleaned > 0) {
      plog('INFO', 'codex_orphan_homes_cleaned', { removed, tmpCleaned });
    }
  } catch {}
}

function cleanupLegacyCodexSessionHomeAfterMigration(prevHomeDir, nextHomeDir) {
  if (!prevHomeDir || !nextHomeDir) return;
  if (path.resolve(prevHomeDir) === path.resolve(nextHomeDir)) return;
  if (!isPathInsideDir(prevHomeDir, CODEX_SESSION_HOME_ROOT)) return;
  try {
    if (fs.existsSync(prevHomeDir)) {
      fs.rmSync(prevHomeDir, { recursive: true, force: true });
    }
  } catch {}
}

function prepareCodexCustomRuntime(config, session = null) {
  const prevHomeDir = session?.codexHomeDir || '';
  if (!config || config.mode !== 'custom') {
    const homeDir = codexProfileHomeDir('local');
    prepareCodexLocalRuntimeHome(homeDir);
    if (session?.codexThreadId) {
      copyCodexThreadRollouts(session.codexThreadId, homeDir, prevHomeDir ? [path.join(prevHomeDir, 'sessions')] : []);
    }
    if (session) {
      session.codexHomeDir = homeDir;
      session.codexRuntimeKey = 'local';
    }
    cleanupLegacyCodexSessionHomeAfterMigration(prevHomeDir, homeDir);
    return { mode: 'local', homeDir, runtimeKey: 'local' };
  }
  const profiles = Array.isArray(config.profiles) ? config.profiles : [];
  const activeProfile = profiles.find((profile) => profile.name === config.activeProfile) || null;
  if (!activeProfile) {
    return { error: 'Codex 自定义配置缺少已激活的 profile。请先在设置中创建并激活一个 API 配置。' };
  }
  if (!activeProfile.apiKey || !activeProfile.apiBase) {
    return { error: `Codex profile「${activeProfile.name}」缺少 API Key 或 API Base URL。` };
  }

  const runtimeKey = `custom:${activeProfile.name}`;
  const homeDir = codexProfileHomeDir(runtimeKey);
  fs.mkdirSync(homeDir, { recursive: true });
  if (session?.codexThreadId) {
    copyCodexThreadRollouts(session.codexThreadId, homeDir, prevHomeDir ? [path.join(prevHomeDir, 'sessions')] : []);
  }
  const modelSpec = splitCodexModelSpec(activeProfile.model || DEFAULT_CODEX_MODEL);
  const runtimeApiBase = normalizeCodexRuntimeApiBase(activeProfile.apiBase);
  // 继承用户 ~/.codex/config.toml 顶层 model_context_window（C：存量 bug 修复）。
  // 仅在用户显式配置时写入副本；无值不写该键，让 Codex 按自身内置表回退。
  const userContextWindow = readCodexModelContextWindow(
    path.join(process.env.HOME || process.env.USERPROFILE || '', '.codex', 'config.toml')
  );
  const configToml = [
    'preferred_auth_method = "apikey"',
    'model_provider = "openai_compat"',
    ...(modelSpec.base ? [`model = ${tomlString(modelSpec.base)}`] : []),
    ...(modelSpec.reasoning ? [`model_reasoning_effort = ${tomlString(modelSpec.reasoning)}`] : []),
    ...(userContextWindow ? [`model_context_window = ${userContextWindow}`] : []),
    '',
    '[model_providers.openai_compat]',
    `name = ${tomlString(activeProfile.name || 'OpenAI Compat')}`,
    `base_url = ${tomlString(runtimeApiBase)}`,
    'env_key = "OPENAI_API_KEY"',
    'wire_api = "responses"',
    '',
  ].join('\n');
  atomicWriteJson(path.join(homeDir, 'config.toml'), configToml, 0o600);
  if (session) {
    session.codexHomeDir = homeDir;
    session.codexRuntimeKey = runtimeKey;
  }
  cleanupLegacyCodexSessionHomeAfterMigration(prevHomeDir, homeDir);

  return {
    mode: 'custom',
    homeDir,
    apiKey: activeProfile.apiKey,
    apiBase: runtimeApiBase,
    model: activeProfile.model || '',
    runtimeKey,
    profileName: activeProfile.name,
  };
}

// Read ~/.claude.json for model name overrides
function loadClaudeJsonModelMap() {
  try {
    const p = path.join(process.env.HOME || process.env.USERPROFILE || '', '.claude.json');
    if (!fs.existsSync(p)) return null;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const env = raw?.env || {};
    const map = {};
    // v1.6.1 起模型名原样传递，不追加 [1m]（窗口大小按 CLI 自身配置解析）
    if (env.ANTHROPIC_DEFAULT_OPUS_MODEL) map.opus = env.ANTHROPIC_DEFAULT_OPUS_MODEL;
    if (env.ANTHROPIC_DEFAULT_SONNET_MODEL) map.sonnet = env.ANTHROPIC_DEFAULT_SONNET_MODEL;
    if (env.ANTHROPIC_DEFAULT_HAIKU_MODEL) map.haiku = env.ANTHROPIC_DEFAULT_HAIKU_MODEL;
    // Fallback: ANTHROPIC_MODEL maps to opus slot
    if (!map.opus && env.ANTHROPIC_MODEL) map.opus = env.ANTHROPIC_MODEL;
    return Object.keys(map).length > 0 ? map : null;
  } catch {
    return null;
  }
}

// Apply model config to runtime MODEL_MAP only (env vars are injected per-spawn via isolated --settings file)
const CLAUDE_SETTINGS_PATH = path.join(process.env.HOME || process.env.USERPROFILE || '', '.claude', 'settings.json');
const CLAUDE_RUNTIME_SETTINGS_DIR = path.join(CONFIG_DIR, 'claude-runtime-settings');
const SETTINGS_API_KEYS = ['ANTHROPIC_AUTH_TOKEN','ANTHROPIC_API_KEY','ANTHROPIC_BASE_URL','ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL','ANTHROPIC_DEFAULT_SONNET_MODEL','ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_REASONING_MODEL'];

// 为 Claude 自定义模板生成 cc-web 私有的 0600 settings 文件（通过 --settings <file> 传给 CLI）：
// - 彻底不改写本机 ~/.claude/settings.json（多并发会话/本机终端互不踩踏）
// - 密钥不落 CLI 参数字符串（ps / /proc/pid/cmdline / process.log 均不可见）
// - 对 SETTINGS_API_KEYS 中模板未配置的键显式置空字符串，屏蔽 ~/.claude/settings.json 中残留的旧 API Key / Base URL
function prepareClaudeCustomSettingsFile(tpl) {
  if (!tpl) return null;
  fs.mkdirSync(CLAUDE_RUNTIME_SETTINGS_DIR, { recursive: true, mode: 0o700 });
  const env = {};
  for (const key of SETTINGS_API_KEYS) env[key] = '';
  if (tpl.apiKey)       env.ANTHROPIC_AUTH_TOKEN = tpl.apiKey;
  if (tpl.apiBase)      env.ANTHROPIC_BASE_URL = tpl.apiBase;
  if (tpl.defaultModel) env.ANTHROPIC_MODEL = tpl.defaultModel;
  if (tpl.opusModel)    env.ANTHROPIC_DEFAULT_OPUS_MODEL = tpl.opusModel;
  if (tpl.sonnetModel)  env.ANTHROPIC_DEFAULT_SONNET_MODEL = tpl.sonnetModel;
  if (tpl.haikuModel)   env.ANTHROPIC_DEFAULT_HAIKU_MODEL = tpl.haikuModel;

  const key = crypto.createHash('sha256').update(String(tpl.name || 'default')).digest('hex').slice(0, 16);
  const filePath = path.join(CLAUDE_RUNTIME_SETTINGS_DIR, `tpl-${key}.json`);
  atomicWriteJson(filePath, JSON.stringify({ env }, null, 2), 0o600);
  return filePath;
}

// 仅保留给用户显式点击「恢复快照」按钮时恢复历史 ~/.claude/settings.json 备份
function applyCustomTemplateToSettings(tpl) {
  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf8')); } catch {}
  const cleanedEnv = {};
  for (const [k, v] of Object.entries(settings.env || {})) {
    if (!SETTINGS_API_KEYS.includes(k)) cleanedEnv[k] = v;
  }
  if (tpl.apiKey)       { cleanedEnv.ANTHROPIC_AUTH_TOKEN = tpl.apiKey; }
  if (tpl.apiBase)      cleanedEnv.ANTHROPIC_BASE_URL = tpl.apiBase;
  if (tpl.defaultModel) cleanedEnv.ANTHROPIC_MODEL = tpl.defaultModel;
  if (tpl.opusModel)    cleanedEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = tpl.opusModel;
  if (tpl.sonnetModel)  cleanedEnv.ANTHROPIC_DEFAULT_SONNET_MODEL = tpl.sonnetModel;
  if (tpl.haikuModel)   cleanedEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = tpl.haikuModel;
  settings.env = cleanedEnv;
  try {
    atomicWriteFile(CLAUDE_SETTINGS_PATH, JSON.stringify(settings, null, 2), { mode: 0o600 });
  } catch {}
}

function applyModelConfig() {
  const config = loadModelConfig();
  if (config.mode === 'custom' && config.activeTemplate) {
    const tpl = (config.templates || []).find(t => t.name === config.activeTemplate);
    if (tpl) {
      // v1.6.1 起模板模型名原样写入，不追加 [1m]
      if (tpl.opusModel) MODEL_MAP.opus = tpl.opusModel;
      if (tpl.sonnetModel) MODEL_MAP.sonnet = tpl.sonnetModel;
      if (tpl.haikuModel) MODEL_MAP.haiku = tpl.haikuModel;
      return;
    }
  }
  // mode === 'local': read model names from ~/.claude.json
  const localMap = loadClaudeJsonModelMap();
  if (localMap) {
    if (localMap.opus) MODEL_MAP.opus = localMap.opus;
    if (localMap.sonnet) MODEL_MAP.sonnet = localMap.sonnet;
    if (localMap.haiku) MODEL_MAP.haiku = localMap.haiku;
  }
}

// Apply on startup
applyModelConfig();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// === Utility Functions ===

const WS_BACKLOG_LIMIT = 4 * 1024 * 1024; // 4MB per socket

function wsSend(ws, data, dropIfBacklogged = false) {
  if (!ws || ws.readyState !== 1) return;
  if (dropIfBacklogged && ws.bufferedAmount > WS_BACKLOG_LIMIT) return;
  try {
    ws.send(JSON.stringify(data));
  } catch (err) {
    plog('WARN', 'ws_send_failed', { error: err?.message || String(err) });
  }
}

function sanitizeId(id) {
  return String(id).replace(/[^a-zA-Z0-9\-]/g, '');
}

function sessionPath(id) {
  return path.join(SESSIONS_DIR, `${sanitizeId(id)}.json`);
}

function runDir(sessionId) {
  return path.join(SESSIONS_DIR, `${sanitizeId(sessionId)}-run`);
}

function attachmentDataPath(id, ext = '') {
  return path.join(ATTACHMENTS_DIR, `${sanitizeId(id)}${ext}`);
}

function attachmentMetaPath(id) {
  return path.join(ATTACHMENTS_DIR, `${sanitizeId(id)}.json`);
}

function safeFilename(name) {
  return String(name || 'image')
    .replace(/[\/\\?%*:|"<>]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'image';
}

function extFromMime(mime) {
  switch (mime) {
    case 'image/png': return '.png';
    case 'image/jpeg': return '.jpg';
    case 'image/webp': return '.webp';
    case 'image/gif': return '.gif';
    default: return '';
  }
}

// 取文件名最后一段扩展名（小写）；无扩展名 / 以点开头的隐藏文件 / 以点结尾 → ''
function fileExtensionOf(name) {
  const base = path.basename(String(name || '')).toLowerCase();
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1);
}

function isAllowedFileExtension(name) {
  return FILE_EXTENSION_WHITELIST.has(fileExtensionOf(name));
}

// 会话工作目录落盘目标名：仅取 basename、剔除路径分隔符与控制字符、限 80 字符（保留扩展名）；
// 空名 / '.' / '..' 兜底为 attachment（防路径穿越，normalize 前的 meta 文件名已过 safeFilename，
// 此处为第二道防线）
function sanitizeUploadTargetName(name) {
  let base = path.basename(String(name || ''))
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[/\\]/g, '')
    .trim();
  if (base.length > 80) {
    const ext = path.extname(base);
    base = `${base.slice(0, Math.max(1, 80 - ext.length)).trim()}${ext}`;
  }
  if (!base || base === '.' || base === '..') return 'attachment';
  return base;
}

// 会话工作目录重名冲突自动加 -1/-2 序号（保留扩展名）；999 次仍冲突用时间戳兜底
function reserveUniqueTargetPath(dir, name) {
  let candidate = path.join(dir, name);
  if (!fs.existsSync(candidate)) return candidate;
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, name.length - ext.length) : name;
  for (let i = 1; i <= 999; i++) {
    candidate = path.join(dir, `${stem}-${i}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${stem}-${Date.now()}${ext}`);
}

function loadAttachmentMeta(id) {
  try {
    return JSON.parse(fs.readFileSync(attachmentMetaPath(id), 'utf8'));
  } catch {
    return null;
  }
}

function saveAttachmentMeta(meta) {
  atomicWriteJson(attachmentMetaPath(meta.id), JSON.stringify(meta, null, 2));
}

function removeAttachmentById(id) {
  const meta = loadAttachmentMeta(id);
  const paths = new Set([attachmentMetaPath(id)]);
  if (meta?.path) paths.add(meta.path);
  for (const filePath of paths) {
    try {
      if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {}
  }
}

function currentAttachmentState(meta) {
  if (!meta) return 'missing';
  const expiresAtMs = new Date(meta.expiresAt || 0).getTime();
  if (expiresAtMs && Date.now() > expiresAtMs) return 'expired';
  if (!meta.path || !fs.existsSync(meta.path)) return 'missing';
  return 'available';
}

function normalizeMessageAttachments(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const normalized = [];
  for (const attachment of attachments) {
    const id = sanitizeId(attachment?.id || '');
    if (!id) continue;
    const meta = loadAttachmentMeta(id);
    const state = currentAttachmentState(meta);
    if (state === 'expired') removeAttachmentById(id);
    // kind 以附件库 meta 为准（'image' | 'file'）；旧附件无 meta 时回退为 image
    const kind = meta?.kind === 'file' ? 'file' : 'image';
    normalized.push({
      id,
      kind,
      filename: meta?.filename || attachment?.filename || (kind === 'file' ? 'attachment' : 'image'),
      mime: meta?.mime || attachment?.mime || (kind === 'file' ? 'application/octet-stream' : 'image/png'),
      size: meta?.size || attachment?.size || 0,
      createdAt: meta?.createdAt || attachment?.createdAt || null,
      expiresAt: meta?.expiresAt || attachment?.expiresAt || null,
      storageState: state === 'available' ? 'available' : 'expired',
    });
  }
  return normalized;
}

function resolveMessageAttachments(attachments) {
  const resolved = [];
  for (const attachment of normalizeMessageAttachments(attachments)) {
    if (attachment.storageState !== 'available') continue;
    const meta = loadAttachmentMeta(attachment.id);
    if (!meta?.path || !fs.existsSync(meta.path)) continue;
    resolved.push({
      ...attachment,
      path: meta.path,
    });
  }
  return resolved;
}

function cleanupExpiredAttachments() {
  try {
    const files = fs.readdirSync(ATTACHMENTS_DIR).filter((name) => name.endsWith('.json'));
    for (const file of files) {
      const id = file.replace(/\.json$/, '');
      const meta = loadAttachmentMeta(id);
      if (!meta || currentAttachmentState(meta) === 'expired') {
        removeAttachmentById(id);
      }
    }
  } catch {}
}

function collectSessionAttachmentIds(session) {
  const ids = new Set();
  for (const message of Array.isArray(session?.messages) ? session.messages : []) {
    for (const attachment of Array.isArray(message?.attachments) ? message.attachments : []) {
      const id = sanitizeId(attachment?.id || '');
      if (id) ids.add(id);
    }
  }
  return Array.from(ids);
}

function extractBearerToken(req) {
  const authHeader = String(req.headers.authorization || '');
  const m = authHeader.match(/^Bearer\s+(.+)$/i);
  return m ? m[1] : '';
}

function jsonResponse(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
  res.end(JSON.stringify(payload));
}

const INITIAL_HISTORY_COUNT = 12;
const HISTORY_CHUNK_SIZE = 24;

// 前端/历史数据里可能出现的别名统一收敛到 'agy'
const AGENT_ALIASES = { antigravity: 'agy', 'antigravity-cli': 'agy', gemini: 'agy' };

function normalizeAgent(agent) {
  if (AGENT_ALIASES[agent]) return AGENT_ALIASES[agent];
  return VALID_AGENTS.has(agent) ? agent : 'claude';
}

/**
 * 会话对象加载时归一化字段默认值（前向兼容）。
 *
 * **新增字段必须在此设默认值**，否则旧 session 加载时会是 undefined。
 *
 * 当前在此设默认值的字段：agent / claudeSessionId / codexThreadId /
 * agyConversationId / codexHomeDir / codexRuntimeKey / totalCost / contextUsage / taskMode /
 * sshHostId / remoteCwd / messages。
 *
 * 注意：permissionMode / hasUnread / updated **不**在此设默认值：
 *   - permissionMode 由 handleNewSession / handleMessage 创建时显式赋值（默认 'yolo'）
 *   - hasUnread 由消息处理路径动态置位
 *   - updated 由各业务路径写入
 *
 * 详见 docs/RUNTIME.md "Session 对象关键字段"。
 *
 * @param {object} session - 原始 session 对象
 * @returns {object} 归一化后的 session（原地修改）
 */
function normalizeSession(session) {
  if (!session || typeof session !== 'object') return session;
  session.agent = normalizeAgent(session.agent);
  if (!Object.prototype.hasOwnProperty.call(session, 'claudeSessionId')) session.claudeSessionId = null;
  if (!Object.prototype.hasOwnProperty.call(session, 'codexThreadId')) session.codexThreadId = null;
  // agy 的 resume 标识（init 事件回写的 conversation_id，spawn 时 -r 复用）与建会话绑定模板
  if (!Object.prototype.hasOwnProperty.call(session, 'agyConversationId')) session.agyConversationId = null;
  if (!Object.prototype.hasOwnProperty.call(session, 'agyTemplate')) session.agyTemplate = '';
  if (!Object.prototype.hasOwnProperty.call(session, 'codexHomeDir')) session.codexHomeDir = '';
  if (!Object.prototype.hasOwnProperty.call(session, 'codexRuntimeKey')) session.codexRuntimeKey = '';
  if (!Object.prototype.hasOwnProperty.call(session, 'totalCost')) session.totalCost = 0;
  // v1.6.1：上下文窗口水位快照（最近一次任务完成点的 contextTokens/windowTokens，不累计）
  if (!Object.prototype.hasOwnProperty.call(session, 'contextUsage')) session.contextUsage = null;
  if (!Object.prototype.hasOwnProperty.call(session, 'taskMode')) session.taskMode = 'local';
  if (!Object.prototype.hasOwnProperty.call(session, 'sshHostId')) session.sshHostId = '';
  if (!Object.prototype.hasOwnProperty.call(session, 'remoteCwd')) session.remoteCwd = '';
  if (!Object.prototype.hasOwnProperty.call(session, 'group')) session.group = '';
  if (!Object.prototype.hasOwnProperty.call(session, 'loop')) session.loop = null;
  if (session.loop) {
    const intervalMs = Number(session.loop.intervalMs);
    const prompt = typeof session.loop.prompt === 'string' ? session.loop.prompt.trim() : '';
    if (!Number.isFinite(intervalMs) || intervalMs < LOOP_MIN_INTERVAL_MS || intervalMs > LOOP_MAX_INTERVAL_MS || !prompt) {
      session.loop = null;
    } else {
      session.loop = {
        intervalMs,
        prompt,
        nextRunAt: typeof session.loop.nextRunAt === 'string' ? session.loop.nextRunAt : new Date().toISOString(),
      };
    }
  }
  if (!Object.prototype.hasOwnProperty.call(session, 'messages')) session.messages = [];
  if (Array.isArray(session.messages)) {
    session.messages = session.messages.map((message) => {
      if (!message || typeof message !== 'object') return message;
      if (message.attachments) {
        return { ...message, attachments: normalizeMessageAttachments(message.attachments) };
      }
      return message;
    });
  }
  return session;
}

function getSessionAgent(session) {
  return normalizeAgent(session?.agent);
}

function isClaudeSession(session) {
  return getSessionAgent(session) === 'claude';
}

function getRuntimeSessionId(session) {
  if (!session) return null;
  const agent = getSessionAgent(session);
  if (agent === 'codex') return session.codexThreadId || null;
  if (agent === 'agy') return session.agyConversationId || null;
  return session.claudeSessionId || null;
}

function setRuntimeSessionId(session, runtimeId) {
  if (!session) return;
  const agent = getSessionAgent(session);
  if (agent === 'codex') {
    session.codexThreadId = runtimeId || null;
  } else if (agent === 'agy') {
    session.agyConversationId = runtimeId || null;
  } else {
    session.claudeSessionId = runtimeId || null;
  }
}

function clearRuntimeSessionId(session) {
  setRuntimeSessionId(session, null);
}

const sessionIndex = createSessionIndex({
  sessionsDir: SESSIONS_DIR,
  getSessionAgent,
});

function loadSession(id) {
  try {
    const session = normalizeSession(JSON.parse(fs.readFileSync(sessionPath(id), 'utf8')));
    sessionIndex.upsert(session);
    return session;
  } catch {
    return null;
  }
}

// 原子写 JSON（tmp + rename，委托 lib/fs-utils.js）：防止崩溃导致 JSON 文件半写状态损坏。
// 不 fsync（session 数据非高敏感，重启丢失可接受；敏感数据如 tokens.json 由 auth.js 开启 fsync）。
// mode 可选：含密钥的配置（dev.json/codex.json）必须传 0o600 防止 umask 漏洞让同机用户读到。
function atomicWriteJson(filePath, data, mode) {
  atomicWriteFile(filePath, data, mode != null ? { mode } : undefined);
}

function saveSession(session) {
  normalizeSession(session);
  atomicWriteJson(sessionPath(session.id), JSON.stringify(session, null, 2));
  sessionIndex.upsert(session);
}

function modelShortName(fullModel) {
  if (!fullModel) return null;
  const entry = Object.entries(MODEL_MAP).find(([, v]) => v === fullModel);
  return entry ? entry[0] : null;
}

function sessionModelLabel(session) {
  if (!session?.model) return null;
  return isClaudeSession(session) ? (modelShortName(session.model) || session.model) : session.model;
}

function splitHistoryMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length <= INITIAL_HISTORY_COUNT) {
    return { recentMessages: list, olderChunks: [] };
  }
  const recentMessages = list.slice(-INITIAL_HISTORY_COUNT);
  const older = list.slice(0, -INITIAL_HISTORY_COUNT);
  const olderChunks = [];
  for (let end = older.length; end > 0; end -= HISTORY_CHUNK_SIZE) {
    const start = Math.max(0, end - HISTORY_CHUNK_SIZE);
    olderChunks.push(older.slice(start, end));
  }
  return { recentMessages, olderChunks };
}

const IS_WIN = process.platform === 'win32';

function isProcessRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killProcess(pid, force = false) {
  if (!pid) return;
  const signal = force ? 'SIGKILL' : 'SIGTERM';
  try {
    if (IS_WIN) {
      // taskkill /T 递归杀整棵进程树
      const args = ['/T', '/PID', String(pid)];
      if (force) args.unshift('/F');
      spawn('taskkill', args, { windowsHide: true, stdio: 'ignore' });
    } else {
      // detached spawn 时子进程是 pgid leader，杀整个进程组（避免孙子进程成孤儿继续烧 token）
      // 先尝试 -pid（进程组），失败回退到单 pid
      try {
        process.kill(-pid, signal);
      } catch {
        process.kill(pid, signal);
      }
    }
  } catch {}
}

function cleanRunDir(sessionId) {
  const dir = runDir(sessionId);
  try {
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true });
  } catch {}
}

// 统一发送 session_info（含可选历史分块懒加载），消除 /clear、new_session、load_session、handleMessage、导入 6 处手拼漂移
function sendSessionInfo(ws, session, options = {}) {
  const {
    chunkHistory = false,
    hasUnread = false,
    cwdOverride = null,
    contextUsageOverride = undefined,
    isRunning = activeProcesses.has(session.id),
    activeOutput = undefined,
  } = options;
  const allMessages = Array.isArray(session.messages) ? session.messages : [];
  const { recentMessages, olderChunks } = chunkHistory
    ? splitHistoryMessages(allMessages)
    : { recentMessages: allMessages, olderChunks: [] };

  wsSend(ws, {
    type: 'session_info',
    sessionId: session.id,
    messages: recentMessages,
    title: session.title,
    mode: session.permissionMode || 'yolo',
    model: sessionModelLabel(session),
    agent: getSessionAgent(session),
    hasUnread: !!hasUnread,
    cwd: cwdOverride !== null ? cwdOverride : (session.cwd || null),
    totalCost: session.totalCost || 0,
    contextUsage: contextUsageOverride !== undefined ? contextUsageOverride : (session.contextUsage || null),
    historyTotal: allMessages.length,
    historyBuffered: recentMessages.length,
    historyPending: olderChunks.length > 0,
    updated: session.updated,
    isRunning: !!isRunning,
    activeOutput,
    taskMode: session.taskMode || 'local',
    sshHostId: session.sshHostId || '',
    remoteCwd: session.remoteCwd || '',
  });

  if (olderChunks.length > 0) {
    olderChunks.forEach((chunk, index) => {
      wsSend(ws, {
        type: 'session_history_chunk',
        sessionId: session.id,
        messages: chunk,
        remaining: Math.max(0, olderChunks.length - index - 1),
      });
    });
  }
}

function buildSessionListPayload() {
  return { type: 'session_list', sessions: sessionIndex.listForClient(activeProcesses) };
}

function sendSessionList(ws) {
  try {
    wsSend(ws, buildSessionListPayload());
  } catch {
    wsSend(ws, { type: 'session_list', sessions: [] });
  }
}

// 多标签页/多设备同步：构造一次 session_list payload，广播给所有已认证在线连接
function broadcastSessionList() {
  let payload;
  try {
    payload = buildSessionListPayload();
  } catch {
    payload = { type: 'session_list', sessions: [] };
  }
  for (const client of wss.clients) {
    if (client._ccwebAuthed && client.readyState === 1) {
      wsSend(client, payload);
    }
  }
}

// === 会话分组（groups.json） ===
// 损坏文件容错：解析失败回退空分组（会话侧仅丢失归组信息，不阻塞启动）
function loadGroups() {
  try {
    const raw = JSON.parse(fs.readFileSync(GROUPS_CONFIG_PATH, 'utf8'));
    if (!raw || !Array.isArray(raw.groups)) return [];
    return raw.groups
      .filter((g) => g && typeof g.id === 'string' && typeof g.name === 'string' && g.id && g.name)
      .map((g) => ({ id: g.id, name: g.name, created: typeof g.created === 'string' ? g.created : new Date().toISOString() }));
  } catch {
    return [];
  }
}

const groups = loadGroups();

function saveGroups() {
  atomicWriteJson(GROUPS_CONFIG_PATH, JSON.stringify({ groups }, null, 2));
}

function sendGroupList(ws) {
  wsSend(ws, { type: 'group_list', groups: groups.map((g) => ({ id: g.id, name: g.name })) });
}

// 分组/归组变更后向所有已认证连接广播 group_list + session_list（多设备同步，
// 预先构造 payload 一次，避免每个客户端重复扫描目录）
function broadcastGroupUpdate() {
  const groupPayload = { type: 'group_list', groups: groups.map((g) => ({ id: g.id, name: g.name })) };
  const sessionPayload = buildSessionListPayload();
  for (const client of wss.clients) {
    if (client._ccwebAuthed && client.readyState === 1) {
      wsSend(client, groupPayload);
      wsSend(client, sessionPayload);
    }
  }
}

function getSessionIdsInGroup(groupId) {
  return sessionIndex.idsInGroup(groupId);
}

function handleGroupCreate(ws, msg) {
  const name = typeof msg?.name === 'string' ? msg.name.trim() : '';
  if (!name) return wsSend(ws, { type: 'error', message: '分组名不能为空' });
  if (groups.some((g) => g.name === name)) {
    return wsSend(ws, { type: 'error', message: `分组「${name}」已存在` });
  }
  groups.push({ id: 'g_' + crypto.randomBytes(4).toString('hex'), name: name.slice(0, 50), created: new Date().toISOString() });
  saveGroups();
  plog('INFO', 'group_create', {});
  broadcastGroupUpdate();
}

function handleGroupRename(ws, msg) {
  const group = groups.find((g) => g.id === msg?.groupId);
  if (!group) return wsSend(ws, { type: 'error', message: '分组不存在' });
  const name = typeof msg?.name === 'string' ? msg.name.trim() : '';
  if (!name) return wsSend(ws, { type: 'error', message: '分组名不能为空' });
  if (groups.some((g) => g.name === name && g.id !== group.id)) {
    return wsSend(ws, { type: 'error', message: `分组「${name}」已存在` });
  }
  group.name = name.slice(0, 50);
  saveGroups();
  plog('INFO', 'group_rename', {});
  broadcastGroupUpdate();
}

function handleGroupDelete(ws, msg) {
  const group = groups.find((g) => g.id === msg?.groupId);
  if (!group) return wsSend(ws, { type: 'error', message: '分组不存在' });
  // 语义：先删组内全部会话（复用单删清理逻辑），再移除分组
  const sessionIds = getSessionIdsInGroup(group.id);
  groups.splice(groups.indexOf(group), 1);
  saveGroups();
  for (const sessionId of sessionIds) {
    try { deleteSessionCleanup(sessionId); } catch {}
  }
  plog('INFO', 'group_delete', { deletedSessions: sessionIds.length });
  broadcastGroupUpdate();
}

function handleSessionMove(ws, msg) {
  const sessionId = msg?.sessionId;
  const groupId = msg?.groupId == null ? '' : String(msg.groupId);
  if (!sessionId) return wsSend(ws, { type: 'error', message: '缺少 sessionId' });
  if (groupId && !groups.some((g) => g.id === groupId)) {
    return wsSend(ws, { type: 'error', message: '分组不存在' });
  }
  const session = loadSession(sessionId);
  if (!session) return wsSend(ws, { type: 'error', message: '会话不存在' });
  if ((session.group || '') === groupId) return; // no-op：归组未变化直接忽略
  session.group = groupId;
  // 注意：不改 session.updated —— 归组不算会话活动，避免列表时间戳跳动
  saveSession(session);
  plog('INFO', 'session_move', { sessionId: sessionId.slice(0, 8) });
  broadcastGroupUpdate();
}

function parseLoopInterval(value) {
  const match = String(value || '').trim().match(/^(\d+)(s|m|h)$/i);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multiplier = unit === 'h' ? 60 * 60 * 1000 : unit === 'm' ? 60 * 1000 : 1000;
  const intervalMs = amount * multiplier;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < LOOP_MIN_INTERVAL_MS || intervalMs > LOOP_MAX_INTERVAL_MS) return null;
  return intervalMs;
}

function formatLoopInterval(intervalMs) {
  if (intervalMs % (60 * 60 * 1000) === 0) return `${intervalMs / (60 * 60 * 1000)}h`;
  if (intervalMs % (60 * 1000) === 0) return `${intervalMs / (60 * 1000)}m`;
  return `${intervalMs / 1000}s`;
}

function getSessionViewers(sessionId) {
  if (!sessionId) return [];
  const viewers = [];
  for (const [ws, viewedSessionId] of wsSessionMap) {
    if (ws && viewedSessionId === sessionId && ws._ccwebAuthed && ws.readyState === 1) {
      viewers.push(ws);
    }
  }
  return viewers;
}

function getSessionSocket(sessionId) {
  return getSessionViewers(sessionId)[0] || null;
}

function broadcastToSession(sessionId, data, dropIfBacklogged = false) {
  const viewers = getSessionViewers(sessionId);
  for (const viewer of viewers) {
    wsSend(viewer, data, dropIfBacklogged);
  }
  return viewers.length;
}

// 切换或离开某会话视图时，仅当该会话的最后一个在线查看端离开，才记录 wsDisconnectTime
function setWsViewingSession(ws, nextSessionId) {
  if (!ws) return;
  const prevSessionId = wsSessionMap.get(ws) || null;
  if (nextSessionId) wsSessionMap.set(ws, nextSessionId);
  else wsSessionMap.delete(ws);

  if (prevSessionId && prevSessionId !== nextSessionId) {
    const prevEntry = activeProcesses.get(prevSessionId);
    if (prevEntry && getSessionViewers(prevSessionId).length === 0) {
      prevEntry.wsDisconnectTime = new Date().toISOString();
    }
  }
  if (nextSessionId) {
    const nextEntry = activeProcesses.get(nextSessionId);
    if (nextEntry) nextEntry.wsDisconnectTime = null;
  }
}

function stopSessionLoop(sessionId) {
  const timer = activeLoops.get(sessionId);
  if (timer) clearTimeout(timer);
  activeLoops.delete(sessionId);
}

function scheduleSessionLoop(sessionId) {
  stopSessionLoop(sessionId);
  const session = loadSession(sessionId);
  if (!session?.loop) return;
  const dueAt = Date.parse(session.loop.nextRunAt);
  const delay = Math.max(0, (Number.isFinite(dueAt) ? dueAt : Date.now()) - Date.now());
  activeLoops.set(sessionId, setTimeout(() => runSessionLoop(sessionId), delay));
}

function runSessionLoop(sessionId) {
  activeLoops.delete(sessionId);
  const session = loadSession(sessionId);
  if (!session?.loop) return;

  const { intervalMs, prompt } = session.loop;
  session.loop.nextRunAt = new Date(Date.now() + intervalMs).toISOString();
  session.updated = new Date().toISOString();
  saveSession(session);
  scheduleSessionLoop(sessionId);

  const ws = getSessionSocket(sessionId);
  if (activeProcesses.has(sessionId)) {
    wsSend(ws, { type: 'system_message', message: `◎ Loop · 当前任务仍在运行，已跳过本轮；下次 ${formatLoopInterval(intervalMs)} 后重试。` });
    return;
  }

  wsSend(ws, { type: 'system_message', message: `◎ Loop · 正在执行周期提示：${prompt}` });
  handleMessage(ws, {
    text: prompt,
    sessionId,
    mode: session.permissionMode || 'yolo',
    agent: getSessionAgent(session),
  }, { hideInHistory: true });
}

function restoreSessionLoops() {
  try {
    // 复用 sessionIndex（启动已扫过一次 SESSIONS_DIR），仅对带 loop 字段的会话按需 loadSession
    for (const meta of sessionIndex.getAll()) {
      if (meta.hasLoop) scheduleSessionLoop(meta.id);
    }
  } catch (err) {
    plog('WARN', 'loop_restore_failed', { error: err.message });
  }
}

// === File Tailer ===
/**
 * 增量 tail 文件，遇到完整行回调 onLine。
 *
 * 双保险机制：fs.watch() 监听 + 500ms 备份轮询。按字节偏移只读新内容，
 * 缓冲半截 JSON 行直到 newline。
 *
 * 主要用途：tail sessions/<id>-run/output.jsonl 把 Claude/Codex 流式输出
 * 推回前端。详见 docs/RUNTIME.md "FileTailer"。
 */
class FileTailer {
  constructor(filePath, onLine) {
    this.filePath = filePath;
    this.onLine = onLine;
    this.offset = 0;
    this.buffer = '';
    this.decoder = new StringDecoder('utf8');
    this.watcher = null;
    this.interval = null;
    this.stopped = false;
  }

  start() {
    this.readNew();
    try {
      this.watcher = fs.watch(this.filePath, () => {
        if (!this.stopped) this.readNew();
      });
      this.watcher.on('error', () => {});
    } catch {}
    // Backup poll every 500ms (fs.watch not always reliable on all systems)
    this.interval = setInterval(() => {
      if (!this.stopped) this.readNew();
    }, 500);
  }

  readNew() {
    try {
      const stat = fs.statSync(this.filePath);
      if (stat.size <= this.offset) return;
      const buf = Buffer.alloc(stat.size - this.offset);
      const fd = fs.openSync(this.filePath, 'r');
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, buf, 0, buf.length, this.offset);
      } finally {
        fs.closeSync(fd);
      }
      if (bytesRead <= 0) return;
      this.offset += bytesRead;
      this.buffer += this.decoder.write(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop();
      for (const line of lines) {
        if (line.trim()) this.onLine(line);
      }
    } catch {}
  }

  // 一次性终结刷新：调用 decoder.end() 输出末尾残行，仅供 handleProcessComplete 在 stop() 前调用
  flush() {
    this.readNew();
    try {
      const trailing = this.decoder.end();
      if (trailing) this.buffer += trailing;
      const rest = this.buffer.trim();
      this.buffer = '';
      if (rest) this.onLine(rest);
    } catch {}
  }

  stop() {
    this.stopped = true;
    if (this.watcher) { this.watcher.close(); this.watcher = null; }
    if (this.interval) { clearInterval(this.interval); this.interval = null; }
  }
}

// === Process Lifecycle (delegated to lib/agent-runtime.js descriptors) ===

function compactStartMessage(agent) {
  return getAgentDescriptor(agent).compactStart;
}

function compactDoneMessage(agent) {
  return getAgentDescriptor(agent).compactDone;
}

function initStartMessage(agent) {
  return getAgentDescriptor(agent).initStart;
}

function buildAgentsInitPrompt(cwd, agent = 'codex') {
  const targetPath = path.join(cwd || process.cwd(), 'AGENTS.md');
  const agentPhrase = agent === 'agy' ? 'an Antigravity' : 'a Codex';
  return [
    `You are running cc-web's /init for ${agentPhrase} session.`,
    'Analyze the current workspace and create or update AGENTS.md at the repository root.',
    `The file path to write is: ${targetPath}`,
    'Requirements:',
    '- Actually write the file; do not stop after summarizing in chat.',
    '- If AGENTS.md already exists, update it in place instead of creating a duplicate.',
    '- Keep the document concise and practical for future coding agents working in this repo.',
    '- Include the project purpose, key entry points, dev/test commands, important workflows, and repo-specific safety constraints.',
    '- Prefer facts from the actual codebase over README claims when they differ.',
    '- After editing the file, reply with a brief summary of what you wrote.',
  ].join('\n');
}

function compactAutoStartMessage(agent) {
  return getAgentDescriptor(agent).compactAutoStart;
}

function compactAutoResumeMessage(agent) {
  return getAgentDescriptor(agent).compactAutoResume;
}

/**
 * 子进程退出后的统一处理（约 193 行，server.js 最复杂的函数）。
 *
 * 职责混合：
 *   1. 累计 cost / usage 到 session
 *   2. 检测 context limit → 自动注入 /compact + 重放原 prompt（pendingCompactRetries）
 *   3. 驱动 /goal 多轮自治（pendingSlashCommands）
 *   4. 触发 background_done 通知（仅 WS 断开期间完成时）
 *   5. 清理 activeProcesses Map
 *
 * 详见 docs/RUNTIME.md "Detached 进程生命周期" 与 "自动 compact 重试"。
 *
 * @param {string} sessionId
 * @param {number} exitCode
 * @param {string|null} signal
 */
function handleProcessComplete(sessionId, exitCode, signal) {
  const entry = activeProcesses.get(sessionId);
  if (!entry) return;

  const completeTime = new Date().toISOString();
  const initialViewers = getSessionViewers(sessionId);
  const wsConnected = initialViewers.length > 0;
  const disconnectGap = entry.wsDisconnectTime
    ? ((new Date(completeTime) - new Date(entry.wsDisconnectTime)) / 1000).toFixed(1) + 's'
    : null;

  const pendingRetry = pendingCompactRetries.get(sessionId) || null;
  let contextLimitExceeded = false;

  // 先把 output.jsonl 剩余内容（含末尾无换行残行）读完并停掉 tailer，确保 entry.fullText / entry.toolCalls /
  // entry.lastError / entry.agyResultSuccess 已包含子进程退出前最后几行事件（如短任务/compact 的 result）
  if (entry.tailer) {
    entry.tailer.flush();
    entry.tailer.stop();
  }

  // Read stderr for error clues
  let stderrSnippet = '';
  try {
    const errPath = path.join(runDir(sessionId), 'error.log');
    if (fs.existsSync(errPath)) {
      const content = fs.readFileSync(errPath, 'utf8').trim();
      if (content) stderrSnippet = content.slice(-500);
    }
  } catch {}

  const isAbnormalSignal = !!signal && signal !== 'SIGTERM' && signal !== 'unknown (detected by monitor)';
  const agyEmptyWithoutResult = entry.agent === 'agy' && !entry.agyResultSuccess && !entry.fullText && !(entry.toolCalls || []).length;
  const rawCompletionError = entry.lastError || (
    ((typeof exitCode === 'number' && exitCode !== 0) || isAbnormalSignal)
      ? (stderrSnippet || null)
      // agy 特例：API 报错（鉴权失败/超时/模型不存在）时 exit code 仍可能为 0，
      // 且不产生任何 NDJSON result(SUCCESS) 事件（AGY_ERROR 文本只落 stderr）。
      // 若已收到 result.status === 'SUCCESS'（如 /compact 成功无文本输出但 stderr 打印 warning），
      // 则不得误判为报错；若既无 result(SUCCESS) 也无任何文本/工具调用，明确提示避免静默空结束。
      : agyEmptyWithoutResult
        ? (stderrSnippet || 'Antigravity 未返回有效结果就退出了，请检查日志或重试')
        : null
  );
  contextLimitExceeded = isContextLimitError(entry.agent || 'claude', `${entry.fullText || ''}\n${stderrSnippet || ''}\n${rawCompletionError || ''}`);
  let completionError = rawCompletionError ? formatRuntimeError(entry.agent || 'claude', rawCompletionError, { exitCode, signal }) : null;
  if (!entry.lastError && rawCompletionError) entry.lastError = rawCompletionError;

  plog(exitCode === 0 || exitCode === null ? 'INFO' : 'WARN', 'process_complete', {
    sessionId: sessionId.slice(0, 8),
    pid: entry.pid,
    agent: entry.agent || 'claude',
    exitCode,
    signal,
    wsConnected,
    wsDisconnectTime: entry.wsDisconnectTime || null,
    disconnectToDeathGap: disconnectGap,
    responseLen: (entry.fullText || '').length,
    toolCallCount: (entry.toolCalls || []).length,
    cost: entry.lastCost,
    usage: entry.lastUsage || null,
    error: rawCompletionError,
    stderr: stderrSnippet || null,
    requestTooLarge: contextLimitExceeded,
  });

  const pendingSlash = pendingSlashCommands.get(sessionId) || null;
  if (pendingSlash) pendingSlashCommands.delete(sessionId);
  // P2 护栏解除：一次正常（非 slash 注入）运行完成 = 预防压缩 → 重放 的完整闭环走通，
  // 后续消息可再次按水位触发预防压缩；压缩运行本身不清除（防 compact→重放→再预防死循环）
  else preemptCompactGuard.delete(sessionId);

  // Save result to session
  const session = loadSession(sessionId);
  const retryCodexWithoutResume = !!(
    session
    && entry.agent === 'codex'
    && entry.codexResumed
    && !entry.codexResumeFallbackAttempted
    && /custom tool call output is missing/i.test(`${stderrSnippet}\n${rawCompletionError || ''}`)
  );
  // 合并本轮结果落盘：一次性写入 contextUsage、assistant 消息、compact cost 调整，避免每轮多次全量原子写
  if (session) {
    let dirty = false;
    if (entry.contextUsageDirty) {
      session.contextUsage = entry.contextUsage;
      dirty = true;
    }
    if (retryCodexWithoutResume) {
      clearRuntimeSessionId(session);
      session.updated = new Date().toISOString();
      completionError = null;
      dirty = true;
    }
    // 落盘结果：有回复文本或有工具调用时均保存（避免长工具轮被中断后刷新页面丢失全部工具记录）
    if (entry.fullText || (entry.toolCalls && entry.toolCalls.length > 0)) {
      const msg = {
        role: 'assistant',
        content: entry.fullText || '',
        toolCalls: entry.toolCalls || [],
        timestamp: new Date().toISOString(),
      };
      if (entry.fullTextTruncated) msg.truncated = true;
      if (entry.toolCallsTruncated) msg.toolCallsTruncated = true;
      session.messages.push(msg);
      session.updated = new Date().toISOString();
      if (getSessionViewers(sessionId).length === 0) session.hasUnread = true;
      dirty = true;
    }
    if (pendingSlash?.kind === 'compact') {
      if (entry.lastCost) {
        session.totalCost = Math.max(0, (session.totalCost || 0) - entry.lastCost);
      }
      session.updated = new Date().toISOString();
      dirty = true;
    }
    if (dirty) saveSession(session);
  }

  let shouldReturnForFollowup = false;
  let shouldAutoCompact = false;

  activeProcesses.delete(sessionId);
  cleanRunDir(sessionId);
  pendingSlashCommands.delete(sessionId);

  // Notify all viewing clients of this session
  const viewers = getSessionViewers(sessionId);
  const hasActiveWs = viewers.length > 0;
  const primaryViewer = viewers[0] || null;
  if (pendingSlash?.kind === 'compact') {
    const retry = pendingCompactRetries.get(sessionId);
    const autoRetryRequested = !!(retry?.text && retry?.reason === 'auto');
    if (autoRetryRequested) {
      if (contextLimitExceeded) {
        pendingCompactRetries.delete(sessionId);
        if (hasActiveWs) {
          broadcastToSession(sessionId, { type: 'system_message', sessionId, message: '已尝试执行 /compact，但仍未成功解除上下文超限。请手动缩小输入范围后重试。' });
        }
      } else {
        if (hasActiveWs) {
          broadcastToSession(sessionId, { type: 'system_message', sessionId, message: compactDoneMessage(entry.agent || 'claude') });
          broadcastToSession(sessionId, { type: 'system_message', sessionId, message: compactAutoResumeMessage(entry.agent || 'claude') });
        }
        shouldReturnForFollowup = true;
      }
    } else if (hasActiveWs) {
      broadcastToSession(sessionId, { type: 'system_message', sessionId, message: compactDoneMessage(entry.agent || 'claude') });
    }
  }

  // Claude / Codex / Antigravity 均支持原生 /compact：检测到上下文超限时自动压缩并重放原消息（含断线后台态）
  if (contextLimitExceeded && !pendingSlash && session && getRuntimeSessionId(session)) {
    pendingCompactRetries.set(sessionId, {
      text: pendingRetry?.text || entry.inputText || '',
      mode: pendingRetry?.mode || session.permissionMode || 'yolo',
      reason: 'auto',
      alreadyRecordedInHistory: pendingRetry?.alreadyRecordedInHistory !== false,
    });
    if (hasActiveWs) {
      broadcastToSession(sessionId, { type: 'system_message', sessionId, message: compactAutoStartMessage(entry.agent || 'claude') });
    }
    shouldAutoCompact = true;
  }

  if (hasActiveWs) {
    if (completionError && !entry.errorSent && !shouldAutoCompact) {
      entry.errorSent = true;
      broadcastToSession(sessionId, { type: 'error', message: completionError });
    }

    broadcastToSession(sessionId, { type: 'done', sessionId, costUsd: entry.lastCost || null });
    broadcastSessionList();
    // Push notification when trigger='always' (user online but still wants notification)
    (() => {
      const notifyCfg = loadNotifyConfig();
      if (!notifyCfg.provider || notifyCfg.provider === 'off') return;
      if ((notifyCfg.summary?.trigger || 'background') !== 'always') return;
      buildNotifyContent(entry, session, completionError, contextLimitExceeded).then(({ title: ntitle, content }) => {
        sendNotification(ntitle, content);
      });
    })();
  } else if (!shouldAutoCompact && !shouldReturnForFollowup && !retryCodexWithoutResume) {
    // Process completed while browser was disconnected — notify all authenticated clients
    const title = session?.title || 'Untitled';
    for (const client of wss.clients) {
      if (client._ccwebAuthed && client.readyState === 1) {
        wsSend(client, {
          type: 'background_done',
          sessionId,
          title,
          costUsd: entry.lastCost || null,
          responseLen: (entry.fullText || '').length,
        });
      }
    }
    // Push notification (background task)
    buildNotifyContent(entry, session, completionError, contextLimitExceeded).then(({ title: ntitle, content }) => {
      sendNotification(ntitle, content);
    });
  }

  if (retryCodexWithoutResume && session) {
    if (hasActiveWs) {
      broadcastToSession(sessionId, { type: 'system_message', sessionId, message: '当前 Codex 线程包含无法由 cc-web 回放的宿主工具调用，已自动新建上下文并重试本次请求。' });
    }
    handleMessage(primaryViewer, {
      text: entry.inputText,
      sessionId,
      mode: entry.mode || session.permissionMode || 'yolo',
      agent: 'codex',
    }, { hideInHistory: true, codexResumeFallbackAttempted: true });
    return;
  }

  // 正常完成（不进入 auto-compact 或 replay）：彻底清理本轮遗留的 normal retry 条目，防止长期泄漏与串台
  if (!shouldReturnForFollowup && !shouldAutoCompact && pendingRetry?.reason !== 'auto') {
    pendingCompactRetries.delete(sessionId);
  }

  if (shouldReturnForFollowup && session) {
    if (pendingSlash?.kind === 'compact') {
      const retry = pendingCompactRetries.get(sessionId);
      if (retry?.text) {
        pendingCompactRetries.delete(sessionId);
        // 事后超限自动压缩重放时，原用户消息已在首轮落盘（alreadyRecordedInHistory=true），
        // 重放须传 hideInHistory 避免历史中重复出现两条完全相同的用户消息；
        // 预防性压缩（preemptive）首轮尚未落盘，重放时按正常历史记录一次。
        handleMessage(
          primaryViewer,
          { text: retry.text, sessionId, mode: retry.mode || session.permissionMode || 'yolo' },
          { hideInHistory: !!retry.alreadyRecordedInHistory }
        );
      }
      return;
    }
  }

  if (shouldAutoCompact && session) {
    pendingSlashCommands.set(sessionId, { kind: 'compact' });
    handleMessage(primaryViewer, { text: '/compact', sessionId, mode: session.permissionMode || 'yolo' }, { hideInHistory: true });
    return;
  }
}

// Global PID monitor: detect process completion for detached processes recovered after server restart
// (processes spawned by this server instance are handled authoritatively by proc.on('exit'),
// avoiding the 300ms flush window race that previously produced exitCode=null false errors).
setInterval(() => {
  for (const [sessionId, entry] of activeProcesses) {
    if (entry.hasExitListener || entry.exitPending) continue;
    if (entry.pid && !isProcessRunning(entry.pid)) {
      plog('INFO', 'pid_monitor_detected_exit', {
        sessionId: sessionId.slice(0, 8),
        pid: entry.pid,
        wsConnected: getSessionViewers(sessionId).length > 0,
      });
      handleProcessComplete(sessionId, null, null);
    }
  }
}, 2000).unref();

cleanupExpiredAttachments();
cleanupOrphanCodexSessionHomes();
setInterval(cleanupExpiredAttachments, 6 * 60 * 60 * 1000).unref();

/**
 * 启动时扫描所有残留 sessions/*-run/ 目录，恢复 detached 子进程。
 *
 * - PID 仍存活 → 重新 attach（继续 tail output.jsonl），plog recovery_alive
 * - PID 已死 → finalize 输出到 session JSON，plog recovery_dead
 *
 * 关键含义：服务重启不会终止进行中的 Claude/Codex 工作。
 * 详见 docs/RUNTIME.md "recoverProcesses"。
 */
function recoverProcesses() {
  try {
    const entries = fs.readdirSync(SESSIONS_DIR).filter(f => f.endsWith('-run') && fs.statSync(path.join(SESSIONS_DIR, f)).isDirectory());
    if (entries.length === 0) return;
    plog('INFO', 'recovery_start', { runDirs: entries.length });
    for (const dirName of entries) {
      const sessionId = dirName.replace(/-run$/, '');
      const dir = path.join(SESSIONS_DIR, dirName);
      const pidPath = path.join(dir, 'pid');
      const outputPath = path.join(dir, 'output.jsonl');
      const session = loadSession(sessionId);
      const agent = getSessionAgent(session);

      if (!fs.existsSync(pidPath)) {
        try { fs.rmSync(dir, { recursive: true }); } catch {}
        continue;
      }

      const pid = parseInt(fs.readFileSync(pidPath, 'utf8'));

      if (isProcessRunning(pid)) {
        console.log(`[recovery] Re-attaching to session ${sessionId} (PID ${pid})`);
        plog('INFO', 'recovery_alive', { sessionId: sessionId.slice(0, 8), pid, agent });
        const entry = {
          pid,
          ws: null,
          agent,
          model: session?.model || null,
          initialWindowTokens: session?.contextUsage?.windowTokens || null,
          contextUsage: session?.contextUsage || null,
          contextUsageDirty: false,
          cwd: session?.cwd || null,
          codexHomeDir: session?.codexHomeDir || '',
          codexRuntimeKey: session?.codexRuntimeKey || '',
          fullText: '',
          toolCalls: [],
          lastCost: null,
          lastUsage: null,
          lastError: null,
          errorSent: false,
          tailer: null,
        };
        activeProcesses.set(sessionId, entry);

        if (fs.existsSync(outputPath)) {
          entry.tailer = new FileTailer(outputPath, (line) => {
            try {
              const event = JSON.parse(line);
              processRuntimeEvent(entry, event, sessionId);
            } catch {}
          });
          entry.tailer.start();
        }
      } else {
        // Process finished while server was down — read all output and save
        console.log(`[recovery] Processing completed output for session ${sessionId}`);
        plog('INFO', 'recovery_dead', { sessionId: sessionId.slice(0, 8), pid, agent });
        if (fs.existsSync(outputPath)) {
          const tempEntry = {
            pid: 0,
            ws: null,
            agent,
            model: session?.model || null,
            initialWindowTokens: session?.contextUsage?.windowTokens || null,
            contextUsage: session?.contextUsage || null,
            contextUsageDirty: false,
            codexHomeDir: session?.codexHomeDir || '',
            codexRuntimeKey: session?.codexRuntimeKey || '',
            fullText: '',
            toolCalls: [],
            lastCost: null,
            lastUsage: null,
            lastError: null,
            errorSent: false,
            tailer: null,
          };
          const content = fs.readFileSync(outputPath, 'utf8');
          for (const line of content.split('\n')) {
            if (!line.trim()) continue;
            try {
              const event = JSON.parse(line);
              processRuntimeEvent(tempEntry, event, sessionId);
            } catch {}
          }
          if (session && (tempEntry.fullText || (tempEntry.toolCalls && tempEntry.toolCalls.length > 0) || tempEntry.contextUsageDirty)) {
            if (tempEntry.contextUsageDirty) session.contextUsage = tempEntry.contextUsage;
            if (tempEntry.fullText || (tempEntry.toolCalls && tempEntry.toolCalls.length > 0)) {
              session.messages.push({
                role: 'assistant',
                content: tempEntry.fullText || '',
                toolCalls: tempEntry.toolCalls || [],
                timestamp: new Date().toISOString(),
              });
              session.hasUnread = true;
            }
            session.updated = new Date().toISOString();
            saveSession(session);
          }
        }
        try { fs.rmSync(dir, { recursive: true }); } catch {}
      }
    }
  } catch (err) {
    console.error('[recovery] Error:', err.message);
  }
}

// === HTTP Static File Server ===
// CSP 头作为 XSS 纵深防御：renderMarkdown 已用 DOMPurify sanitize 用户/LLM 内容，
// CSP 在 sanitize 失效或第三方库被污染时兜底拦截内联脚本执行。
// - script-src 限 'self' + cdnjs.cloudflare.com（marked/highlight.js/DOMPurify CDN）
// - style-src 加 'unsafe-inline'（marked/highlight.js 输出含 style 属性，应用自身也用内联 style）
// - frame-src 'self' 允许 sandbox srcdoc iframe 预览
const CSP_HEADER = "default-src 'self'; script-src 'self' https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'";

const server = http.createServer((req, res) => {
  res.setHeader('Content-Security-Policy', CSP_HEADER);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  let url;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Bad Request');
  }

  // 统一 /api/* 前置封禁检查：IP 被封后任何 API 调用都直接 403
  if (url.pathname.startsWith('/api/')) {
    const ip = resolveClientIP(req);
    if (ip && isBanned(ip)) {
      plog('WARN', 'banned_ip_rejected_http', { ip, path: url.pathname });
      return jsonResponse(res, 403, { ok: false, message: 'IP banned', banned: true });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/attachments') {
    const token = extractBearerToken(req);
    if (!isTokenValid(token)) {
      return jsonResponse(res, 401, { ok: false, message: 'Not authenticated' });
    }
    const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    let rawName = 'image';
    try {
      rawName = decodeURIComponent(String(req.headers['x-filename'] || 'image'));
    } catch {
      return jsonResponse(res, 400, { ok: false, message: '非法文件名编码' });
    }
    const filename = safeFilename(rawName);
    // 双路判定（v1.6.0）：Content-Type 命中图片 MIME 白名单 → image；
    // 否则 X-Filename 扩展名命中文件白名单 → file；两者皆非 → 415 拒绝
    const kind = IMAGE_MIME_TYPES.has(mime) ? 'image' : (isAllowedFileExtension(rawName) ? 'file' : '');
    if (!kind) {
      return jsonResponse(res, 415, { ok: false, message: '仅支持 PNG/JPG/WEBP/GIF 图片或白名单内的文档/代码/压缩包文件' });
    }

    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > MAX_ATTACHMENT_SIZE) {
        aborted = true;
        chunks.length = 0;
        if (!res.headersSent) jsonResponse(res, 413, { ok: false, message: '附件大小不能超过 10MB' });
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) {
        if (!res.headersSent) return jsonResponse(res, 413, { ok: false, message: '附件大小不能超过 10MB' });
        return;
      }
      const buffer = Buffer.concat(chunks);
      if (buffer.length === 0) {
        return jsonResponse(res, 400, { ok: false, message: '附件内容为空' });
      }
      const id = crypto.randomUUID();
      // 落盘扩展名：image 用 MIME 推断兜底原文件名；file 保留原文件名对应扩展（小写、限字母数字与点）
      const rawExt = kind === 'image'
        ? (extFromMime(mime) || path.extname(filename) || '')
        : path.extname(rawName).toLowerCase();
      const ext = /^\.?[a-z0-9]+(\.[a-z0-9]+)*$/.test(rawExt) ? rawExt : '';
      const dataPath = attachmentDataPath(id, ext);
      const now = new Date();
      const meta = {
        id,
        kind,
        filename,
        mime,
        size: buffer.length,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + ATTACHMENT_TTL_MS).toISOString(),
        path: dataPath,
      };
      try {
        fs.writeFileSync(dataPath, buffer);
        saveAttachmentMeta(meta);
        return jsonResponse(res, 200, {
          ok: true,
          attachment: {
            id,
            kind,
            filename,
            mime,
            size: buffer.length,
            createdAt: meta.createdAt,
            expiresAt: meta.expiresAt,
            storageState: 'available',
          },
        });
      } catch (err) {
        try { if (fs.existsSync(dataPath)) fs.unlinkSync(dataPath); } catch {}
        try { if (fs.existsSync(attachmentMetaPath(id))) fs.unlinkSync(attachmentMetaPath(id)); } catch {}
        return jsonResponse(res, 500, { ok: false, message: `保存附件失败: ${err.message}` });
      }
    });
    req.on('error', () => {
      if (!res.headersSent) jsonResponse(res, 500, { ok: false, message: '上传过程中断' });
    });
    return;
  }

  if (req.method === 'DELETE' && url.pathname.startsWith('/api/attachments/')) {
    const token = extractBearerToken(req);
    if (!isTokenValid(token)) {
      return jsonResponse(res, 401, { ok: false, message: 'Not authenticated' });
    }
    const id = sanitizeId(url.pathname.split('/').pop() || '');
    if (!id) {
      return jsonResponse(res, 400, { ok: false, message: '缺少附件 ID' });
    }
    removeAttachmentById(id);
    return jsonResponse(res, 200, { ok: true });
  }

  let decodedPathname;
  try {
    decodedPathname = decodeURIComponent(url.pathname === '/' ? 'index.html' : url.pathname);
  } catch {
    res.writeHead(400);
    return res.end('Bad Request');
  }
  const filePath = path.resolve(path.join(PUBLIC_DIR, decodedPathname));

  if (!isPathInsideDir(filePath, PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not Found');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

// === WebSocket Server ===
// 限制单帧最大 2MB（附件均走 HTTP /api/attachments，WS 仅传 JSON 文本/控制帧，防止未鉴权超大帧耗尽内存）
const WS_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const wss = new WebSocketServer({ server, maxPayload: WS_MAX_PAYLOAD_BYTES });

wss.on('connection', (ws, req) => {
  // WS 心跳状态初始化：pong 回应会刷新 isAlive；连续两轮无 pong 由启动区定时器 terminate
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  const clientIP = resolveClientIP(req);

  // Check if IP is banned
  if (clientIP && isBanned(clientIP)) {
    plog('WARN', 'banned_ip_rejected', { ip: clientIP });
    wsSend(ws, { type: 'auth_result', success: false, banned: true });
    ws.close();
    return;
  }

  let authenticated = false;
  let authToken = null;
  const wsId = crypto.randomBytes(4).toString('hex'); // short id for log correlation
  const wsConnectTime = new Date().toISOString();
  plog('INFO', 'ws_connect', { wsId });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return wsSend(ws, { type: 'error', message: 'Invalid JSON' });
    }

    if (msg.type === 'auth') {
      ensureAuthLoaded();
      // Check ban before processing auth
      if (clientIP && isBanned(clientIP)) {
        wsSend(ws, { type: 'auth_result', success: false, banned: true });
        ws.close();
        return;
      }
      const tokenValid = msg.token ? isTokenValid(msg.token) : false;
      const passwordProvided = typeof msg.password === 'string' && msg.password.length > 0;
      const passwordOk = passwordProvided && authStore.verifyPassword(msg.password, authConfig);
      if (passwordOk || tokenValid) {
        // 命中即签发/复用 token：token 命中则复用原值（保持持久），否则签发新 token
        let token;
        if (tokenValid) {
          token = msg.token;
        } else {
          const issued = authStore.issueToken();
          token = issued.token;
          tokenMemory.set(issued.digest, { record: issued, lastActive: Date.now() });
          persistTokens();
        }
        authToken = token;
        authenticated = true;
        ws._ccwebAuthed = true;
        wsSend(ws, { type: 'auth_result', success: true, token: authToken, mustChangePassword: !!authConfig.mustChange });
        sendGroupList(ws);
        sendSessionList(ws);
      } else {
        // 失败原因细分：token 提供但无效 → session_expired；密码错 → invalid_password；兜底 auth_failed
        let reason;
        if (msg.token && !tokenValid) {
          reason = 'session_expired';
        } else if (passwordProvided) {
          reason = 'invalid_password';
        } else {
          reason = 'auth_failed';
        }
        const justBanned = passwordProvided ? recordAuthFailure(clientIP) : false;
        wsSend(ws, { type: 'auth_result', success: false, banned: justBanned, reason });
        if (justBanned) ws.close();
      }
      return;
    }

    if (!authenticated || ws._ccwebAuthed === false) {
      // _ccwebAuthed=false 拦截 close race：handleChangePassword 已标记 client 失效，
      // 即使 close 前事件队列里还有业务消息，也拒绝处理
      return wsSend(ws, { type: 'error', message: 'Not authenticated' });
    }

    // WS 客户端→服务端消息分发（auth 单独分支 + switch 分发）。
    // 完整清单与契约见 docs/PROTOCOL.md "客户端 → 服务端"。
    // /goal 通过正则排除走 handleMessage 独立路径，详见 docs/RUNTIME.md "/goal 多轮自治"。
    switch (msg.type) {
      case 'message':
        if (msg.text && msg.text.trim().startsWith('/') && !/^\/goal(?:\s|$)/i.test(msg.text.trim())) {
          handleSlashCommand(ws, msg.text.trim(), msg.sessionId, msg.agent);
        } else {
          handleMessage(ws, msg);
        }
        break;
      case 'abort':
        handleAbort(ws);
        break;
      case 'new_session':
        handleNewSession(ws, msg);
        break;
      case 'load_session':
        handleLoadSession(ws, msg.sessionId);
        break;
      case 'delete_session':
        handleDeleteSession(ws, msg.sessionId);
        break;
      case 'rename_session':
        handleRenameSession(ws, msg.sessionId, msg.title);
        break;
      case 'set_mode':
        handleSetMode(ws, msg.sessionId, msg.mode);
        break;
      case 'list_sessions':
        sendSessionList(ws);
        break;
      case 'detach_view':
        handleDetachView(ws);
        break;
      case 'attach_view':
        handleAttachView(ws, msg.sessionId);
        break;
      case 'get_notify_config':
        wsSend(ws, { type: 'notify_config', config: getNotifyConfigMasked() });
        break;
      case 'save_notify_config':
        handleSaveNotifyConfig(ws, msg.config);
        break;
      case 'test_notify':
        handleTestNotify(ws);
        break;
      case 'change_password':
        handleChangePassword(ws, msg, authToken);
        break;
      case 'get_model_config':
        wsSend(ws, { type: 'model_config', config: getModelConfigMasked() });
        break;
      case 'save_model_config':
        handleSaveModelConfig(ws, msg.config);
        break;
      case 'get_codex_config':
        wsSend(ws, { type: 'codex_config', config: getCodexConfigMasked() });
        break;
      case 'save_codex_config':
        handleSaveCodexConfig(ws, msg.config);
        break;
      case 'get_agy_config':
        wsSend(ws, { type: 'agy_config', config: getAgyConfigMasked() });
        break;
      case 'save_agy_config':
        handleSaveAgyConfig(ws, msg.config);
        break;
      case 'fetch_models':
        handleFetchModels(ws, msg);
        break;
      case 'check_update':
        handleCheckUpdate(ws);
        break;
      case 'read_claude_local_config':
        handleReadClaudeLocalConfig(ws);
        break;
      case 'read_codex_local_config':
        handleReadCodexLocalConfig(ws);
        break;
      case 'save_local_snapshot':
        handleSaveLocalSnapshot(ws, msg);
        break;
      case 'restore_claude_local_snapshot':
        handleRestoreClaudeLocalSnapshot(ws);
        break;
      case 'get_dev_config':
        wsSend(ws, { type: 'dev_config', config: getDevConfigMasked() });
        break;
      case 'save_dev_config':
        handleSaveDevConfig(ws, msg);
        break;
      case 'list_native_sessions':
        handleListNativeSessions(ws);
        break;
      case 'import_native_session':
        handleImportNativeSession(ws, msg);
        break;
      case 'list_codex_sessions':
        handleListCodexSessions(ws);
        break;
      case 'import_codex_session':
        handleImportCodexSession(ws, msg);
        break;
      case 'list_cwd_suggestions':
        handleListCwdSuggestions(ws);
        break;
      case 'group_create':
        handleGroupCreate(ws, msg);
        break;
      case 'group_rename':
        handleGroupRename(ws, msg);
        break;
      case 'group_delete':
        handleGroupDelete(ws, msg);
        break;
      case 'session_move':
        handleSessionMove(ws, msg);
        break;
      default:
        wsSend(ws, { type: 'error', message: `Unknown type: ${msg.type}` });
    }
  });

  ws.on('close', () => handleDisconnect(ws, wsId));
  ws.on('error', (err) => {
    plog('WARN', 'ws_error', { wsId, error: err.message });
    handleDisconnect(ws, wsId);
  });
});

// === Notify Config Handlers ===
function handleSaveNotifyConfig(ws, newConfig) {
  if (!newConfig || !newConfig.provider) {
    return wsSend(ws, { type: 'error', message: '无效的通知配置' });
  }
  const current = loadNotifyConfig();
  // Merge: keep existing secrets if masked or empty
  const merged = { provider: newConfig.provider };
  merged.pushplus = { token: mergeMaskedSecret(newConfig.pushplus?.token, current.pushplus?.token || '', { keepOnEmpty: true }) };
  merged.telegram = {
    botToken: mergeMaskedSecret(newConfig.telegram?.botToken, current.telegram?.botToken || '', { keepOnEmpty: true }),
    chatId: newConfig.telegram?.chatId !== undefined ? newConfig.telegram.chatId : current.telegram?.chatId || '',
  };
  merged.serverchan = { sendKey: mergeMaskedSecret(newConfig.serverchan?.sendKey, current.serverchan?.sendKey || '', { keepOnEmpty: true }) };
  merged.feishu = { webhook: mergeMaskedSecret(newConfig.feishu?.webhook, current.feishu?.webhook || '', { keepOnEmpty: true }) };
  merged.qqbot = { qmsgKey: mergeMaskedSecret(newConfig.qqbot?.qmsgKey, current.qqbot?.qmsgKey || '', { keepOnEmpty: true }) };
  const ns = newConfig.summary || {};
  const cs = current.summary || {};
  merged.summary = {
    enabled: !!ns.enabled,
    trigger: ['background', 'always'].includes(ns.trigger) ? ns.trigger : (cs.trigger || 'background'),
    apiSource: ['claude', 'codex', 'agy', 'custom'].includes(ns.apiSource) ? ns.apiSource : (cs.apiSource || 'claude'),
    apiBase: ns.apiBase !== undefined ? ns.apiBase : (cs.apiBase || ''),
    apiKey: mergeMaskedSecret(ns.apiKey, cs.apiKey || '', { keepOnEmpty: true }),
    model: ns.model !== undefined ? ns.model : (cs.model || ''),
  };

  saveNotifyConfig(merged);
  plog('INFO', 'notify_config_saved', { provider: merged.provider });
  wsSend(ws, { type: 'notify_config', config: getNotifyConfigMasked() });
  wsSend(ws, { type: 'system_message', message: '通知配置已保存' });
}

function handleTestNotify(ws) {
  const config = loadNotifyConfig();
  if (!config.provider || config.provider === 'off') {
    return wsSend(ws, { type: 'notify_test_result', success: false, message: '通知已关闭，无法测试' });
  }
  sendNotification('CC-Web 测试通知', '这是一条测试消息，如果你收到了说明通知配置正确！').then((result) => {
    wsSend(ws, { type: 'notify_test_result', success: result.ok, message: result.ok ? '测试消息已发送，请检查是否收到' : `发送失败: ${result.error || result.body || '未知错误'}` });
  });
}

function handleChangePassword(ws, msg, currentToken) {
  const { currentPassword, newPassword } = msg;

  // Validate current password（用 verifyPassword 常量时间比较）
  if (!authStore.verifyPassword(currentPassword || '', authConfig)) {
    return wsSend(ws, { type: 'password_changed', success: false, message: '当前密码错误' });
  }

  // Validate new password strength
  const strength = validatePasswordStrength(newPassword);
  if (!strength.valid) {
    return wsSend(ws, { type: 'password_changed', success: false, message: strength.message });
  }

  // 原子封装（revokeAllTokens 内部顺序：先写空 tokens.json → 再写新 hash → 签新 token 落盘）
  // 任意点崩溃都不会出现"密码已改但旧 token 仍可用"
  const newHash = { ...authStore.hashPassword(newPassword), mustChange: false, version: 2 };
  const { tokenMap, newToken } = authStore.revokeAllTokens({
    newHashConfig: newHash,
    issueNewForConnection: true,
  });
  // revokeAllTokens 返回 Map<digest, tokenRecord>；tokenMemory 期望 Map<digest, { record, lastActive }>
  tokenMemory = new Map();
  for (const [digest, rec] of tokenMap) {
    tokenMemory.set(digest, { record: rec, lastActive: Date.now() });
  }
  tokenDirty = false;
  tokenDiskMtimeMs = getTokensFileMtimeMs();
  authConfig = newHash;
  // 踢掉所有其他已认证连接：已建立的 WS 即使 token 失效，认证位仍开着，必须主动 close
  // 客户端会自动重连，重连时旧 token 已失效 → session_expired → 跳登录页
  // 先置 _ccwebAuthed=false 拦截 close race：close 前已入队的事件不再处理
  for (const client of wss.clients) {
    if (client !== ws && client._ccwebAuthed && client.readyState === 1) {
      client._ccwebAuthed = false;
      try { client.close(); } catch {}
    }
  }
  plog('INFO', 'password_changed', {});

  wsSend(ws, { type: 'password_changed', success: true, token: newToken.token, message: '密码修改成功' });
}

// === Model Config Handler ===
function handleSaveModelConfig(ws, newConfig) {
  if (!newConfig || !['local', 'custom'].includes(newConfig.mode)) {
    return wsSend(ws, { type: 'error', message: '无效的模型配置' });
  }
  const current = loadModelConfig();
  const merged = {
    mode: newConfig.mode,
    activeTemplate: newConfig.activeTemplate || '',
    templates: [],
    localSnapshot: mergeLocalSnapshot(newConfig.localSnapshot, current.localSnapshot),
  };

  // Merge templates: keep existing secrets if masked (including across rename via originalName / mask lookup)
  const newTemplates = Array.isArray(newConfig.templates) ? newConfig.templates : [];
  const oldTemplates = Array.isArray(current.templates) ? current.templates : [];
  for (const nt of newTemplates) {
    if (!nt.name || !nt.name.trim()) continue;
    const old = findMatchingNamedEntry(oldTemplates, nt);
    merged.templates.push({
      name: nt.name.trim(),
      apiKey: mergeMaskedSecret(nt.apiKey, old?.apiKey || '', { keepOnEmpty: true }),
      apiBase: nt.apiBase || '',
      defaultModel: nt.defaultModel || '',
      opusModel: nt.opusModel || '',
      sonnetModel: nt.sonnetModel || '',
      haikuModel: nt.haikuModel || '',
    });
  }

  saveModelConfig(merged);

  // Re-apply at runtime (mutate in-place to preserve agent-runtime closure reference)
  MODEL_MAP.opus = 'claude-opus-4-6';
  MODEL_MAP.sonnet = 'claude-sonnet-4-6';
  MODEL_MAP.haiku = 'claude-haiku-4-5-20251001';
  applyModelConfig();
  // custom mode: 仅写入 cc-web 私有的 0600 isolated settings 文件，不再覆盖本机 ~/.claude/settings.json
  if (merged.mode === 'custom' && merged.activeTemplate) {
    const tpl = merged.templates.find(t => t.name === merged.activeTemplate);
    if (tpl) {
      try { prepareClaudeCustomSettingsFile(tpl); } catch {}
    }
  }

  // Remap ALL Claude sessions' model to current runtime MODEL_MAP values.
  // Build reverse map from BOTH pre-save and post-save template model names:
  // - current.templates: identifies sessions created under old model names (including edited/renamed)
  // - merged.templates: keeps post-save model names in the lookup as well
  // [1m]-suffixed keys are legacy-compat only: versions before v1.6.1 appended [1m] to
  // opus/sonnet when storing into session.model, so old sessions may still carry the
  // suffix. Matching them lets the remap migrate legacy names to the current suffix-free
  // MODEL_MAP value; no new [1m] names are ever produced here.
  const modelToTier = new Map();
  const lookupTemplates = [
    ...(Array.isArray(current.templates) ? current.templates : []),
    ...(Array.isArray(merged.templates) ? merged.templates : []),
  ];
  for (const tpl of lookupTemplates) {
    if (tpl.opusModel) {
      modelToTier.set(tpl.opusModel, 'opus');
      if (!tpl.opusModel.endsWith('[1m]')) modelToTier.set(tpl.opusModel + '[1m]', 'opus');
    }
    if (tpl.sonnetModel) {
      modelToTier.set(tpl.sonnetModel, 'sonnet');
      if (!tpl.sonnetModel.endsWith('[1m]')) modelToTier.set(tpl.sonnetModel + '[1m]', 'sonnet');
    }
    if (tpl.haikuModel) modelToTier.set(tpl.haikuModel, 'haiku');
  }
  try {
    for (const sessionId of sessionIndex.idsByAgent('claude')) {
      try {
        const session = loadSession(sessionId);
        if (!session?.model || !isClaudeSession(session)) continue;
        const tier = modelToTier.get(session.model);
        if (tier && MODEL_MAP[tier] !== session.model) {
          session.model = MODEL_MAP[tier];
          // 不刷新 updated：模型配置变更不应改变会话"最后活跃"时间（避免批量污染会话列表时间戳）
          saveSession(session);
        }
      } catch {}
    }
  } catch {}

  plog('INFO', 'model_config_saved', { mode: merged.mode, activeTemplate: merged.activeTemplate });
  wsSend(ws, { type: 'model_config', config: getModelConfigMasked() });
  wsSend(ws, { type: 'system_message', message: '模型配置已保存' });
}

function handleSaveCodexConfig(ws, newConfig) {
  if (!newConfig || typeof newConfig !== 'object') {
    return wsSend(ws, { type: 'error', message: '无效的 Codex 配置' });
  }
  const current = loadCodexConfig();
  const newProfiles = Array.isArray(newConfig.profiles) ? newConfig.profiles : [];
  const oldProfiles = Array.isArray(current.profiles) ? current.profiles : [];
  const mergedProfiles = [];
  for (const profile of newProfiles) {
    const name = String(profile?.name || '').trim();
    if (!name) continue;
    const old = findMatchingNamedEntry(oldProfiles, profile);
    const rawApiKey = String(profile?.apiKey || '');
    const rawModel = String(profile?.model || '').trim();
    const mergedModel = rawModel || String(old?.model || '').trim();
    const incomingModels = Array.isArray(profile?.models) ? profile.models : null;
    const mergedModelsSource = incomingModels && incomingModels.length > 0 ? incomingModels : old?.models;
    mergedProfiles.push({
      name,
      apiKey: mergeMaskedSecret(rawApiKey, old?.apiKey || '', { keepOnEmpty: true }),
      apiBase: String(profile?.apiBase || '').trim(),
      model: mergedModel,
      models: normalizeCodexModelList(
        mergedModelsSource,
        mergedModel,
      ),
    });
  }
  const requestedSearch = !!newConfig.enableSearch;
  const merged = {
    mode: newConfig.mode === 'custom' ? 'custom' : 'local',
    activeProfile: String(newConfig.activeProfile || '').trim(),
    profiles: mergedProfiles,
    enableSearch: false,
    supportsSearch: false,
    storedEnableSearch: requestedSearch,
    localSnapshot: mergeLocalSnapshot(newConfig.localSnapshot, current.localSnapshot),
  };
  if (merged.mode === 'custom' && merged.profiles.length > 0 && !merged.profiles.some((profile) => profile.name === merged.activeProfile)) {
    merged.activeProfile = merged.profiles[0].name;
  }
  saveCodexConfig(merged);
  const nextDefaultModel = resolveDefaultCodexModel();
  if (nextDefaultModel) {
    try {
      for (const sessionId of sessionIndex.idsByAgent('codex')) {
        try {
          const session = loadSession(sessionId);
          if (!session || getSessionAgent(session) !== 'codex') continue;
          if (session.model === nextDefaultModel) continue;
          session.model = nextDefaultModel;
          // 模型重映射不改 updated（保存配置不应刷新会话"最后活跃时间"，与 Claude 侧重映射一致）
          saveSession(session);
        } catch {}
      }
    } catch {}
  }
  plog('INFO', 'codex_config_saved', {
    mode: merged.mode,
    activeProfile: merged.activeProfile || null,
    profileCount: merged.profiles.length,
    defaultModel: nextDefaultModel || null,
    enableSearchRequested: requestedSearch,
    enableSearchEffective: false,
  });
  wsSend(ws, { type: 'codex_config', config: getCodexConfigMasked() });
  wsSend(ws, {
    type: 'system_message',
    message: requestedSearch
      ? 'Codex 配置已保存。当前 cc-web 的 Codex exec 路径暂未接入 Web Search，已自动忽略该开关。'
      : 'Codex 配置已保存',
  });
}

function handleSaveAgyConfig(ws, newConfig) {
  if (!newConfig || typeof newConfig !== 'object') {
    return wsSend(ws, { type: 'error', message: '无效的 Antigravity 配置' });
  }
  const current = loadAgyConfig();
  const newTemplates = Array.isArray(newConfig.templates) ? newConfig.templates : [];
  const oldTemplates = current.templates;
  const mergedTemplates = [];
  for (const tpl of newTemplates) {
    const name = String(tpl?.name || '').trim();
    if (!name) continue;
    const apiBase = String(tpl?.apiBase || '').trim();
    const rawApiKey = String(tpl?.apiKey || '');
    const old = findMatchingNamedEntry(oldTemplates, tpl);
    const defaultModel = String(tpl?.defaultModel || '').trim();
    if (defaultModel && !/^gemini/i.test(defaultModel)) {
      return wsSend(ws, { type: 'error', message: `模板「${name}」的默认模型 ${defaultModel} 不是 gemini 系列，agy 只支持 gemini 系列模型（如 gemini-2.5-pro）。` });
    }
    mergedTemplates.push({
      name,
      apiKey: mergeMaskedSecret(rawApiKey, old?.apiKey || '', { keepOnEmpty: true }),
      apiBase,
      defaultModel,
    });
  }
  const merged = {
    activeTemplate: String(newConfig.activeTemplate || '').trim(),
    templates: mergedTemplates,
  };
  // 激活模板必须真实存在；没给就自动取第一个（与 claude/codex 侧行为一致）
  if (merged.activeTemplate && !merged.templates.some((t) => t.name === merged.activeTemplate)) {
    merged.activeTemplate = '';
  }
  if (!merged.activeTemplate && merged.templates.length > 0) {
    merged.activeTemplate = merged.templates[0].name;
  }
  saveAgyConfig(merged);
  // 注意：不做会话模型重映射——agy 会话建时绑定模板（session.agyTemplate），
  // 改配置只影响之后新建的会话，旧会话沿用绑定模板
  plog('INFO', 'agy_config_saved', {
    activeTemplate: merged.activeTemplate || null,
    templateCount: merged.templates.length,
  });
  wsSend(ws, { type: 'agy_config', config: getAgyConfigMasked() });
  wsSend(ws, { type: 'system_message', message: 'Antigravity 配置已保存' });
}

// === Local Config Snapshot Handlers ===
function handleReadClaudeLocalConfig(ws) {
  const { config, sourceFound } = readClaudeLocalConfigSnapshot();
  wsSend(ws, {
    type: 'claude_local_config',
    config: maskSnapshotSecret(config),
    sourceFound,
  });
}

function handleReadCodexLocalConfig(ws) {
  const { config, sourceFound, hasApiKey } = readCodexLocalConfigSnapshot();
  const result = {
    type: 'codex_local_config',
    config: maskSnapshotSecret(config),
    sourceFound,
    hasApiKey,
  };
  if (!hasApiKey) result.warning = '本机使用登录态认证，未检测到 API Key';
  wsSend(ws, result);
}

function handleSaveLocalSnapshot(ws, msg) {
  const config = loadModelConfig();
  // 服务端直接从 ~/.claude/settings.json 抓取真实快照，绝不依赖前端回传明文或掩码密钥
  const { config: diskSnapshot, sourceFound } = readClaudeLocalConfigSnapshot();
  if (sourceFound && (diskSnapshot.apiKey || diskSnapshot.apiBase || diskSnapshot.defaultModel)) {
    config.localSnapshot = diskSnapshot;
  } else if (msg?.snapshot && typeof msg.snapshot === 'object') {
    config.localSnapshot = mergeLocalSnapshot(msg.snapshot, config.localSnapshot);
  } else {
    config.localSnapshot = {};
  }
  saveModelConfig(config);
  wsSend(ws, { type: 'model_config', config: getModelConfigMasked() });
  wsSend(ws, { type: 'system_message', message: '本地配置快照已保存' });
}

function handleRestoreClaudeLocalSnapshot(ws) {
  const config = loadModelConfig();
  const snapshot = config.localSnapshot;
  if (!snapshot || Object.keys(snapshot).length === 0) {
    return wsSend(ws, { type: 'error', message: '没有已保存的本地配置快照' });
  }
  applyCustomTemplateToSettings(snapshot);
  // Switch to local mode after restore
  config.mode = 'local';
  config.activeTemplate = '';
  saveModelConfig(config);
  // Reset MODEL_MAP to local defaults
  MODEL_MAP.opus = 'claude-opus-4-6';
  MODEL_MAP.sonnet = 'claude-sonnet-4-6';
  MODEL_MAP.haiku = 'claude-haiku-4-5-20251001';
  applyModelConfig();
  wsSend(ws, { type: 'model_config', config: getModelConfigMasked() });
  wsSend(ws, { type: 'system_message', message: '已恢复本地配置快照到 ~/.claude/settings.json' });
}

// === Fetch Upstream Models ===
function handleFetchModels(ws, msg) {
  const { apiBase, apiKey, modelsEndpoint } = msg;
  if (!apiBase || !apiKey) {
    return wsSend(ws, { type: 'fetch_models_result', success: false, message: '需要填写 API Base 和 API Key' });
  }
  // Build URL: apiBase + modelsEndpoint (default /v1/models)
  let base = apiBase.replace(/\/+$/, '');
  const endpoint = modelsEndpoint || '/v1/models';
  const fullUrl = base + endpoint;

  let parsed;
  try { parsed = new URL(fullUrl); } catch {
    return wsSend(ws, { type: 'fetch_models_result', success: false, message: '无效的 URL: ' + fullUrl });
  }

  // Resolve real apiKey (if masked, look up saved config by template name or apiBase)
  let realKey = apiKey;
  if (apiKey.includes('****')) {
    const modelConfig = loadModelConfig();
    const codexConfig = loadCodexConfig();
    const agyConfig = loadAgyConfig();
    const savedTemplates = modelConfig.templates || [];
    const savedProfiles = codexConfig.profiles || [];
    const savedAgyTemplates = agyConfig.templates || [];
    const tpl = (msg.templateName && savedTemplates.find((t) => t.name === msg.templateName))
      || savedTemplates.find((t) => t.apiBase && t.apiBase.replace(/\/+$/, '') === base)
      || null;
    const profile = (msg.profileName && savedProfiles.find((p) => p.name === msg.profileName))
      || savedProfiles.find((p) => p.apiBase && p.apiBase.replace(/\/+$/, '') === base)
      || null;
    const agyTpl = (msg.agyTemplateName && savedAgyTemplates.find((t) => t.name === msg.agyTemplateName))
      || (msg.templateName && savedAgyTemplates.find((t) => t.name === msg.templateName))
      || savedAgyTemplates.find((t) => t.apiBase && t.apiBase.replace(/\/+$/, '') === base)
      || null;
    if (tpl?.apiKey && !tpl.apiKey.includes('****')) realKey = tpl.apiKey;
    else if (profile?.apiKey && !profile.apiKey.includes('****')) realKey = profile.apiKey;
    else if (agyTpl?.apiKey && !agyTpl.apiKey.includes('****')) realKey = agyTpl.apiKey;
    else return wsSend(ws, { type: 'fetch_models_result', success: false, message: 'API Key 已脱敏，请重新输入完整 Key' });
  }

  const mod = parsed.protocol === 'https:' ? require('https') : require('http');
  const reqOptions = {
    method: 'GET',
    headers: { 'Authorization': `Bearer ${realKey}` },
    timeout: 15000,
  };

  const req = mod.request(parsed, reqOptions, (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      if (res.statusCode !== 200) {
        return wsSend(ws, { type: 'fetch_models_result', success: false, message: `HTTP ${res.statusCode}: ${body.slice(0, 200)}` });
      }
      try {
        const json = JSON.parse(body);
        const models = (json.data || json.models || []).map(m => typeof m === 'string' ? m : m.id || m.name || '').filter(Boolean).sort();
        wsSend(ws, { type: 'fetch_models_result', success: true, models });
      } catch (e) {
        wsSend(ws, { type: 'fetch_models_result', success: false, message: '解析响应失败: ' + e.message });
      }
    });
  });

  req.on('error', (e) => {
    wsSend(ws, { type: 'fetch_models_result', success: false, message: '请求失败: ' + e.message });
  });
  req.on('timeout', () => {
    req.destroy();
    wsSend(ws, { type: 'fetch_models_result', success: false, message: '请求超时 (15s)' });
  });
  req.end();
}

// === Slash Command Handler ===
/**
 * 斜杠命令分发器（/clear /mode /model /cost /compact /init /github /ssh /help）。
 *
 * 注意：/goal 不走此 switch，由 handleMessage 独立处理。
 * 各命令行号与行为见 docs/PROTOCOL.md "斜杠命令"。
 *
 * @param {object} ws
 * @param {string} text - 用户输入的完整命令字符串
 * @param {string} sessionId
 * @param {'claude'|'codex'} fallbackAgent - session 不存在时的回退 agent
 */
function handleSlashCommand(ws, text, sessionId, fallbackAgent) {
  const parts = text.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  let session = sessionId ? loadSession(sessionId) : null;
  const agent = session ? getSessionAgent(session) : normalizeAgent(fallbackAgent);

  // 带任务指令的命令（/github /cf /ssh /loop）在校验通过后再留痕到会话历史，
  // 避免参数无效或任务正忙被拒的废命令污染聊天记录。
  const recordSlashUserMessage = () => {
    if (!session) return;
    session.messages.push({ role: 'user', content: text, timestamp: new Date().toISOString() });
    session.updated = new Date().toISOString();
    saveSession(session);
  };

  switch (cmd) {
    case '/clear': {
      if (session) {
        stopSessionLoop(session.id);
        session.loop = null;
        pendingSlashCommands.delete(sessionId);
        pendingCompactRetries.delete(sessionId);
        preemptCompactGuard.delete(sessionId);
        if (activeProcesses.has(sessionId)) {
          const entry = activeProcesses.get(sessionId);
          killProcess(entry.pid);
          if (entry.tailer) entry.tailer.stop();
          activeProcesses.delete(sessionId);
          cleanRunDir(sessionId);
        }
        session.messages = [];
        session.contextUsage = null;
        session.totalCost = 0;
        clearRuntimeSessionId(session);
        session.updated = new Date().toISOString();
        saveSession(session);
        sendSessionInfo(ws, session, { isRunning: false });
      }
      wsSend(ws, { type: 'system_message', message: '会话已清除，上下文已重置。' });
      break;
    }

    case '/loop': {
      if (!sessionId || !session) {
        wsSend(ws, { type: 'system_message', message: '请先创建或进入一个会话，再设置 /loop。' });
        break;
      }
      const loopArgument = String(parts[1] || '').toLowerCase();
      if (loopArgument === 'off' || loopArgument === 'clear') {
        const wasActive = !!session.loop;
        stopSessionLoop(session.id);
        session.loop = null;
        recordSlashUserMessage();
        wsSend(ws, { type: 'system_message', message: wasActive ? '已停止当前会话的 /loop。' : '当前会话没有运行中的 /loop。' });
        break;
      }
      const intervalMs = parseLoopInterval(parts[1]);
      const prompt = text.replace(/^\/loop\s+\S+\s*/i, '').trim();
      if (!intervalMs || !prompt) {
        wsSend(ws, { type: 'system_message', message: '用法: /loop <间隔> <提示>，间隔支持 s、m、h（1s–24h）。例如: /loop 10m 检查测试状态并继续完成剩余工作。\n用 /loop off 停止。' });
        break;
      }
      session.loop = {
        intervalMs,
        prompt,
        nextRunAt: new Date(Date.now() + intervalMs).toISOString(),
      };
      recordSlashUserMessage();
      scheduleSessionLoop(session.id);
      wsSend(ws, { type: 'system_message', message: `已设置 /loop：每 ${formatLoopInterval(intervalMs)} 执行一次“${prompt}”。任务运行中时会跳过本轮；用 /loop off 停止。` });
      break;
    }

    case '/model': {
      const modelInput = parts[1];
      if (agent === 'codex') {
        if (!modelInput) {
          const current = session?.model || resolveDefaultCodexModel() || '配置默认模型';
          wsSend(ws, { type: 'system_message', message: `当前 Codex 模型: ${current}\n用法: /model <模型名>` });
        } else {
          if (session) {
            session.model = modelInput;
            session.updated = new Date().toISOString();
            saveSession(session);
          }
          wsSend(ws, { type: 'model_changed', model: modelInput });
          wsSend(ws, { type: 'system_message', message: `Codex 模型已切换为: ${modelInput}` });
        }
      } else if (agent === 'agy') {
        // agy 模型自由输入（须为 gemini 系列），默认跟随 agy 专属配置的激活模板
        if (!modelInput) {
          const current = session?.model || resolveDefaultAgyModel() || '未设置（跟随 Antigravity 配置）';
          wsSend(ws, { type: 'system_message', message: `当前 agy 模型: ${current}\n用法: /model <gemini 模型名>（如 gemini-2.5-pro）` });
        } else if (!/^gemini/i.test(modelInput)) {
          wsSend(ws, { type: 'system_message', message: `无效模型: ${modelInput}\nagy 只支持 gemini 系列模型（如 gemini-2.5-pro）` });
        } else {
          if (session) {
            session.model = modelInput;
            session.updated = new Date().toISOString();
            saveSession(session);
          }
          wsSend(ws, { type: 'model_changed', model: modelInput });
          wsSend(ws, { type: 'system_message', message: `agy 模型已切换为: ${modelInput}` });
        }
      } else if (!modelInput) {
        const current = session?.model ? modelShortName(session.model) || session.model : 'opus (默认)';
        wsSend(ws, { type: 'system_message', message: `当前模型: ${current}\n可选: opus, sonnet, haiku` });
      } else {
        const modelKey = modelInput.toLowerCase();
        if (!MODEL_MAP[modelKey]) {
          wsSend(ws, { type: 'system_message', message: `无效模型: ${modelInput}\n可选: opus, sonnet, haiku` });
        } else {
          const model = MODEL_MAP[modelKey];
          if (session) {
            session.model = model;
            session.updated = new Date().toISOString();
            saveSession(session);
          }
          wsSend(ws, { type: 'model_changed', model: modelKey });
          wsSend(ws, { type: 'system_message', message: `模型已切换为: ${modelKey}` });
        }
      }
      break;
    }

    case '/cost': {
      // v1.6.1 起显示上下文窗口水位（最近一次任务完成点的快照，不累计）
      const usage = session?.contextUsage;
      const contextTokens = Number(usage?.contextTokens);
      const windowTokens = Number(usage?.windowTokens);
      if (usage && Number.isFinite(contextTokens) && contextTokens > 0 && Number.isFinite(windowTokens) && windowTokens > 0) {
        const pct = Math.floor((contextTokens / windowTokens) * 100);
        const fmt = (n) => n.toLocaleString('en-US');
        wsSend(ws, {
          type: 'system_message',
          message: `当前上下文水位: ${fmt(contextTokens)} / ${fmt(windowTokens)}（${pct}%）`,
        });
      } else {
        wsSend(ws, { type: 'system_message', message: '暂无水位数据（任务完成后才有）' });
      }
      break;
    }

    case '/compact': {
      if (!sessionId || !session) {
        wsSend(ws, { type: 'system_message', message: '当前没有可压缩的会话。请先进入一个已进行过对话的会话后再执行 /compact。' });
        break;
      }
      if (activeProcesses.has(sessionId)) {
        wsSend(ws, { type: 'system_message', message: '当前会话正在处理中，请先等待完成或点击停止，再执行 /compact。' });
        break;
      }
      const runtimeId = getRuntimeSessionId(session);
      if (!runtimeId) {
        wsSend(ws, {
          type: 'system_message',
          message: getAgentDescriptor(agent).compactMissingContext,
        });
        break;
      }

      wsSend(ws, { type: 'system_message', message: compactStartMessage(agent) });
      preemptCompactGuard.delete(session.id); // 手动 /compact 会重置水位，解除预防压缩护栏
      pendingSlashCommands.set(session.id, { kind: 'compact' });
      // 支持透传可选附加说明（如 /compact focus on tests）；agy 原生支持 /compact [message]
      handleMessage(ws, { text: text.trim() || '/compact', sessionId: session.id, mode: session.permissionMode || 'yolo' }, { hideInHistory: true });
      break;
    }

    case '/init': {
      if (!sessionId || !session) {
        wsSend(ws, { type: 'system_message', message: '请先进入一个会话后再执行 /init。' });
        break;
      }
      if (activeProcesses.has(sessionId)) {
        wsSend(ws, { type: 'system_message', message: '当前会话正在处理中，请先等待完成或点击停止。' });
        break;
      }
      wsSend(ws, { type: 'system_message', message: initStartMessage(agent) });
      pendingSlashCommands.set(session.id, { kind: 'init' });
      handleMessage(ws, {
        // agy 与 codex 一样无内建 /init：喂通用英文任务书（生成 AGENTS.md）；
        // 只有 Claude CLI 认识字面 /init
        text: agent === 'claude' ? '/init' : buildAgentsInitPrompt(session.cwd, agent),
        sessionId: session.id,
        mode: session.permissionMode || 'yolo',
      }, { hideInHistory: true });
      break;
    }

    case '/github': {
      if (!sessionId || !session) {
        wsSend(ws, { type: 'system_message', message: '请先进入一个会话后再执行 /github。' });
        break;
      }
      if (activeProcesses.has(sessionId)) {
        wsSend(ws, { type: 'system_message', message: '当前会话正在处理中，请先等待完成或点击停止。' });
        break;
      }
      const ghArgs = parts.slice(1).join(' ').trim() || '列出所有可用仓库';
      recordSlashUserMessage();
      const ghPrompt = [
        '[系统指令]',
        '用户请求执行 GitHub 相关操作。请按以下步骤执行：',
        `1. 使用 Read 工具读取 ${DEV_CONFIG_PATH} 获取 GitHub token 和仓库信息`,
        '2. 根据用户的自然语言指令匹配对应的仓库（按 name 或 notes 字段）',
        '3. 使用读取到的 token 进行 git 认证（可设置环境变量 GIT_TOKEN 或直接在 URL 中使用）',
        '4. 严格禁止在回复中打印、回显或引用 token 的完整内容',
        '5. 操作完成后简要报告结果',
        '',
        `用户指令：${ghArgs}`,
      ].join('\n');
      pendingSlashCommands.set(session.id, { kind: 'github' });
      handleMessage(ws, {
        text: ghPrompt,
        sessionId: session.id,
        mode: session.permissionMode || 'yolo',
      }, { hideInHistory: true });
      break;
    }

    case '/ssh': {
      if (!sessionId || !session) {
        wsSend(ws, { type: 'system_message', message: '请先进入一个会话后再执行 /ssh。' });
        break;
      }
      if (activeProcesses.has(sessionId)) {
        wsSend(ws, { type: 'system_message', message: '当前会话正在处理中，请先等待完成或点击停止。' });
        break;
      }
      const sshArgs = parts.slice(1).join(' ').trim() || '列出所有可用主机';
      recordSlashUserMessage();
      const sshPrompt = [
        '[系统指令]',
        '用户请求执行 SSH 远程操作。请按以下步骤执行：',
        `1. 使用 Read 工具读取 ${DEV_CONFIG_PATH} 获取 SSH 主机信息`,
        '2. 根据用户的自然语言指令匹配对应的主机（按 name 或 description 字段）',
        '3. 根据主机的 authType 字段选择认证方式：',
        '   - authType 为 "key" 时：使用 ssh -i {identityFile} -p {port} {user}@{host} 连接',
        '   - authType 为 "password" 时：使用 sshpass -p {password} ssh -p {port} {user}@{host} 连接（如系统无 sshpass 可先安装）',
        '4. 严格禁止在回复中打印任何密钥或密码内容',
        '5. 操作完成后简要报告结果',
        '',
        `用户指令：${sshArgs}`,
      ].join('\n');
      pendingSlashCommands.set(session.id, { kind: 'ssh' });
      handleMessage(ws, {
        text: sshPrompt,
        sessionId: session.id,
        mode: session.permissionMode || 'yolo',
      }, { hideInHistory: true });
      break;
    }

    case '/cf': {
      if (!sessionId || !session) {
        wsSend(ws, { type: 'system_message', message: '请先进入一个会话后再执行 /cf。' });
        break;
      }
      if (activeProcesses.has(sessionId)) {
        wsSend(ws, { type: 'system_message', message: '当前会话正在处理中，请先等待完成或点击停止。' });
        break;
      }
      const cfArgs = parts.slice(1).join(' ').trim();
      if (!cfArgs) {
        wsSend(ws, {
          type: 'system_message',
          message: '用法: /cf [指令]\n例如: /cf 查看 example.com 的 DNS 记录\n不带指令时将列出所有已配置的 Cloudflare 域名。',
        });
        break;
      }
      const devConfig = loadDevConfig();
      const cfToken = devConfig.cloudflare?.apiToken || '';
      if (!cfToken) {
        wsSend(ws, { type: 'system_message', message: '尚未配置 Cloudflare API Token，请先在 设置 > 开发者设置 中填写。' });
        break;
      }
      const zoneList = (devConfig.cloudflare?.zones || []).map(z => `- ${z.name}${z.notes ? `（${z.notes}）` : ''}`).join('\n') || '（未配置域名）';
      recordSlashUserMessage();
      const cfPrompt = [
        '[系统指令]',
        '用户请求执行 Cloudflare 相关操作。请按以下配置与说明执行：',
        `1. 使用 Read 工具读取 ${DEV_CONFIG_PATH} 中的 cloudflare.apiToken（Bearer 认证）和 cloudflare.zones`,
        '2. API 端点: https://api.cloudflare.com/client/v4（HTTP Header "Authorization: Bearer <token>"，可用 curl 调用）',
        '3. 常用能力: zones 列表查询（GET /zones）、DNS 记录查询与增改（GET/POST/PUT /zones/{zone_id}/dns_records）、缓存清理、WAF/规则等',
        '4. 根据用户的自然语言指令匹配对应的域名（zones 配置见下方，可用 GET /zones 查询 zone_id）',
        '5. 严格禁止在回复中打印、回显或引用 API Token 的完整内容',
        '6. 操作完成后简要报告结果',
        '',
        '已配置域名:',
        zoneList,
        '',
        `用户指令：${cfArgs}`,
      ].join('\n');
      pendingSlashCommands.set(session.id, { kind: 'cf' });
      handleMessage(ws, {
        text: cfPrompt,
        sessionId: session.id,
        mode: session.permissionMode || 'yolo',
      }, { hideInHistory: true });
      break;
    }

		    case '/mode': {
		      const modeInput = parts[1];
		      const VALID_MODES = ['default', 'plan', 'yolo'];
		      const MODE_DESC = { default: '默认（需权限审批，受限操作）', plan: 'Plan（需确认计划后执行）', yolo: 'YOLO（跳过所有权限检查）' };
		      if (!modeInput) {
		        const cur = session?.permissionMode || 'yolo';
		        wsSend(ws, { type: 'system_message', message: `当前模式: ${MODE_DESC[cur] || cur}\n可选: default, plan, yolo` });
		      } else if (VALID_MODES.includes(modeInput.toLowerCase())) {
		        const mode = modeInput.toLowerCase();
		        if (session) {
		          session.permissionMode = mode;
		          // Mode switching should not reset runtime context (Claude/Codex both resume).
		          session.updated = new Date().toISOString();
		          saveSession(session);
		        }
		        wsSend(ws, { type: 'system_message', message: `权限模式已切换为: ${MODE_DESC[mode]}` });
		        wsSend(ws, { type: 'mode_changed', mode });
		      } else {
	        wsSend(ws, { type: 'system_message', message: `无效模式: ${modeInput}\n可选: default, plan, yolo` });
      }
      break;
    }

    case '/help': {
      const base = '可用指令:\n' +
        '/clear — 清除当前会话（含上下文）\n' +
        '/mode [模式] — 查看/切换权限模式（default, plan, yolo）\n' +
        '/cost — 查看当前上下文窗口水位\n' +
        '/goal <条件> — 建立并持续维护目标（Claude / Antigravity 原生；Codex 兼容提示）\n' +
        '/loop <间隔> <提示> — 定期执行提示（如 /loop 10m 检查测试）\n' +
        '/loop off — 停止当前会话的定期执行\n' +
        '/github [指令] — GitHub 操作（读取开发者配置后执行）\n' +
        '/ssh [指令] — SSH 远程操作（读取开发者配置后执行）\n' +
        '/cf [指令] — Cloudflare API 操作（如 /cf 查看 example.com 的 DNS 记录）\n' +
        '/help — 显示本帮助';
      wsSend(ws, {
        type: 'system_message',
        message: agent === 'codex'
          ? base + '\n/model [名称] — 查看/切换 Codex 模型（自由输入）\n/compact — 执行 Codex /compact 压缩上下文\n/init — 分析项目并生成/更新 AGENTS.md'
          : agent === 'agy'
            ? base + '\n/model [名称] — 查看/切换 agy 模型（gemini 系列，跟随设置的 Antigravity API 配置）\n/compact [说明] — 执行 Antigravity 原生 /compact 压缩上下文\n/init — 分析项目并生成/更新 AGENTS.md'
            : base + '\n/model [名称] — 查看/切换模型（opus, sonnet, haiku）\n/compact — 执行 Claude 原生上下文压缩（保留压缩计划并可自动续跑）\n/init — 分析项目并生成/更新 CLAUDE.md',
      });
      break;
    }

    default:
      wsSend(ws, { type: 'system_message', message: `未知指令: ${cmd}\n输入 /help 查看可用指令` });
  }
}

// === Session Handlers ===
function handleNewSession(ws, msg) {
  const cwd = (msg && msg.cwd) ? String(msg.cwd) : null;
  const agent = normalizeAgent(msg?.agent);
  const requestedMode = ['default', 'plan', 'yolo'].includes(msg?.mode) ? msg.mode : 'yolo';
  const taskMode = msg?.taskMode === 'remote' ? 'remote' : 'local';
  const sshHostId = String(msg?.sshHostId || '').trim();
  const remoteCwd = String(msg?.remoteCwd || '').trim();

  let resolvedCwd = cwd || (agent === 'claude' ? (process.env.HOME || process.env.USERPROFILE || process.cwd()) : null);
  let hostInfo = null;

  // Remote task: create host-specific directory and inject host info
  if (taskMode === 'remote' && sshHostId) {
    const devConfig = loadDevConfig();
    hostInfo = (devConfig.ssh.hosts || []).find(h => h.id === sshHostId) || null;
    if (hostInfo) {
      const hostDir = path.join(CONFIG_DIR, 'host', sshHostId);
      fs.mkdirSync(hostDir, { recursive: true });
      resolvedCwd = hostDir;
    }
  }

  // agy：从 agy 专属配置（config/agy.json）取激活模板，一个可用的都没有就拒绝创建，
  // 避免建出用不了的会话
  const agyTpl = agent === 'agy' ? resolveAgyTemplate(loadAgyConfig(), null) : null;
  if (agent === 'agy' && !agyTpl) {
    wsSend(ws, { type: 'error', message: 'agy 需要在设置 → Antigravity API 配置中激活一个模板（defaultModel 为 gemini 系列、且填了 API Key 和 API Base）。' });
    return;
  }

  const id = crypto.randomUUID();
  const session = {
    id,
    title: 'New Chat',
    created: new Date().toISOString(),
    updated: new Date().toISOString(),
    agent,
    claudeSessionId: null,
    codexThreadId: null,
    agyConversationId: null,
    // agy 建会话时绑定 agy.json 里解析出的模板（session.agyTemplate），
    // 后续 spawn 沿用同一模板，改激活模板不影响已建会话
    agyTemplate: agyTpl ? agyTpl.name : '',
    model: agent === 'codex' ? resolveDefaultCodexModel()
      : agent === 'agy' ? String(agyTpl.defaultModel || '').trim()
      : MODEL_MAP.opus,
    permissionMode: requestedMode,
    totalCost: 0,
    contextUsage: null,
    messages: [],
    cwd: resolvedCwd,
    taskMode,
    sshHostId: taskMode === 'remote' ? sshHostId : '',
    remoteCwd: taskMode === 'remote' ? remoteCwd : '',
  };
  saveSession(session);
  setWsViewingSession(ws, id);
  sendSessionInfo(ws, session, { isRunning: false });
  broadcastSessionList();

  // Inject initial prompt for remote sessions
  if (taskMode === 'remote' && hostInfo) {
    const authType = hostInfo.authType || 'key';
    const authInfo = authType === 'password'
      ? `密码认证（密码已配置，使用 sshpass 连接）`
      : `密钥认证：${hostInfo.identityFile || '(未配置)'}`;
    const sshCmd = authType === 'password'
      ? `sshpass -p <password> ssh -p ${hostInfo.port} ${hostInfo.user}@${hostInfo.host}`
      : `ssh -i ${hostInfo.identityFile} -p ${hostInfo.port} ${hostInfo.user}@${hostInfo.host}`;
    const initPrompt = [
      '[系统上下文]',
      '当前为远程任务会话。目标主机信息：',
      `- 主机名：${hostInfo.name}`,
      `- 地址：${hostInfo.user}@${hostInfo.host}:${hostInfo.port}`,
      `- 认证方式：${authInfo}`,
      `- 远端工作目录：${remoteCwd || 'SSH 默认目录'}`,
      `本地工作目录为 ${resolvedCwd}。`,
      `连接命令：${sshCmd}`,
      '严格禁止在回复中打印任何密钥或密码内容。',
    ].join('\n');
    handleMessage(ws, {
      text: initPrompt,
      sessionId: id,
      mode: requestedMode,
    }, { hideInHistory: true });
  }
}

function handleLoadSession(ws, sessionId) {
  const session = loadSession(sessionId);
  if (!session) {
    return wsSend(ws, { type: 'error', message: 'Session not found' });
  }
  let sessionMutated = false;
  if (getSessionAgent(session) === 'claude' && !session.cwd && session.claudeSessionId) {
    const localMeta = resolveClaudeSessionLocalMeta(session.claudeSessionId);
    if (localMeta?.cwd) {
      session.cwd = localMeta.cwd;
      if (!session.importedFrom && localMeta.projectDir) session.importedFrom = localMeta.projectDir;
      sessionMutated = true;
    }
  }
  // 静态会话加载时从原生 transcript / rollout 校准真实单次水位（修复历史累计脏数据）
  if (!activeProcesses.has(sessionId) && refreshSessionContextUsageFromDisk(session)) {
    sessionMutated = true;
  }
  const hadUnread = !!session.hasUnread;
  if (session.hasUnread) {
    session.hasUnread = false;
    sessionMutated = true;
  }
  if (sessionMutated) saveSession(session);
  const effectiveCwd = session.cwd || activeProcesses.get(sessionId)?.cwd || null;

  setWsViewingSession(ws, sessionId);

  const liveEntry = activeProcesses.get(sessionId);
  const effectiveContextUsage = liveEntry && liveEntry.contextUsageDirty
    ? liveEntry.contextUsage
    : (session.contextUsage || null);

  // 断线补齐数据源：运行中任务的实时全量输出（内存 fullText，尚未落盘）。
  // undefined 时 JSON.stringify 自动省略该键，无任务的 load_session 行为与旧版完全一致
  sendSessionInfo(ws, session, {
    chunkHistory: true,
    hasUnread: hadUnread,
    cwdOverride: effectiveCwd,
    contextUsageOverride: effectiveContextUsage,
    isRunning: activeProcesses.has(sessionId),
    activeOutput: liveEntry ? (liveEntry.fullText || '') : undefined,
  });

  // Resume streaming if process is still active (支持多客户端同时观看同一运行中会话)
  if (activeProcesses.has(sessionId)) {
    const entry = activeProcesses.get(sessionId);
    entry.wsDisconnectTime = null; // clear disconnect marker
    plog('INFO', 'ws_resume_attach', {
      sessionId: sessionId.slice(0, 8),
      pid: entry.pid,
      viewers: getSessionViewers(sessionId).length,
      responseLen: (entry.fullText || '').length,
    });
    wsSend(ws, {
      type: 'resume_generating',
      sessionId,
      text: entry.fullText || '',
      toolCalls: entry.toolCalls || [],
    });
  }
}

let sqlite3AvailableCache = null;
function isSqlite3Available() {
  if (sqlite3AvailableCache !== null) return sqlite3AvailableCache;
  try {
    sqlite3AvailableCache = spawnSync('sqlite3', ['-version'], { stdio: 'ignore' }).status === 0;
  } catch {
    sqlite3AvailableCache = false;
  }
  return sqlite3AvailableCache;
}

function sqlQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function deleteClaudeLocalSession(claudeSessionId) {
  if (!claudeSessionId) return;
  const projectsDir = path.join(process.env.HOME || process.env.USERPROFILE || '', '.claude', 'projects');
  try {
    for (const proj of fs.readdirSync(projectsDir)) {
      const target = path.join(projectsDir, proj, `${claudeSessionId}.jsonl`);
      if (fs.existsSync(target)) fs.unlinkSync(target);
    }
  } catch {}
}

function deleteCodexLocalSession(session) {
  const threadId = session?.codexThreadId;
  if (!threadId) return { removedFiles: 0, removedDbRows: false };

  const rolloutPaths = new Set();
  if (session.importedRolloutPath) rolloutPaths.add(path.resolve(session.importedRolloutPath));
  try {
    for (const filePath of getCodexRolloutFiles()) {
      if (filePath.includes(threadId)) rolloutPaths.add(path.resolve(filePath));
    }
  } catch {}
  if (session.codexHomeDir && isPathInsideDir(session.codexHomeDir, CODEX_PROFILE_HOME_ROOT)) {
    try {
      for (const filePath of walkJsonlFiles(path.join(session.codexHomeDir, 'sessions'))) {
        if (filePath.includes(threadId)) rolloutPaths.add(path.resolve(filePath));
      }
    } catch {}
  }

  let removedFiles = 0;
  for (const filePath of rolloutPaths) {
    try {
      const allowed = isPathInsideDir(filePath, CODEX_SESSIONS_DIR)
        || isPathInsideDir(filePath, CODEX_PROFILE_HOME_ROOT);
      if (allowed && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        removedFiles++;
      }
    } catch {}
  }

  let removedDbRows = false;
  try {
    if (isSqlite3Available()) {
      const quotedThreadId = sqlQuote(threadId);
      const stateSql = [
        'PRAGMA foreign_keys = ON;',
        `DELETE FROM thread_dynamic_tools WHERE thread_id = ${quotedThreadId};`,
        `DELETE FROM stage1_outputs WHERE thread_id = ${quotedThreadId};`,
        `DELETE FROM logs WHERE thread_id = ${quotedThreadId};`,
        `DELETE FROM threads WHERE id = ${quotedThreadId};`,
      ].join(' ');
      if (fs.existsSync(CODEX_STATE_DB_PATH)) {
        const stateResult = spawnSync('sqlite3', [CODEX_STATE_DB_PATH, stateSql], { stdio: 'ignore' });
        if (stateResult.status === 0) removedDbRows = true;
      }

      if (fs.existsSync(CODEX_LOG_DB_PATH)) {
        spawnSync('sqlite3', [CODEX_LOG_DB_PATH, `DELETE FROM logs WHERE thread_id = ${quotedThreadId};`], { stdio: 'ignore' });
      }
    }
  } catch {}

  return { removedFiles, removedDbRows };
}

// 单会话删除的完整清理逻辑（handleDeleteSession 与 group_delete 共用，语义必须保持一致）：
// 清 pending 状态 → 杀运行中进程并给查看端发 done → 清 run 目录 → 删 json/附件 → 删本地 CLI 历史
function deleteSessionCleanup(sessionId) {
  stopSessionLoop(sessionId);
  pendingSlashCommands.delete(sessionId);
  pendingCompactRetries.delete(sessionId);
  preemptCompactGuard.delete(sessionId);
  if (activeProcesses.has(sessionId)) {
    const entry = activeProcesses.get(sessionId);
    try { killProcess(entry.pid); } catch {}
    if (entry.tailer) entry.tailer.stop();
    activeProcesses.delete(sessionId);
    broadcastToSession(sessionId, { type: 'done', sessionId });
  }
  cleanRunDir(sessionId);
  const p = sessionPath(sessionId);
  const session = loadSession(sessionId);
  const sessionAgent = getSessionAgent(session);
  for (const attachmentId of collectSessionAttachmentIds(session)) {
    removeAttachmentById(attachmentId);
  }
  if (fs.existsSync(p)) fs.unlinkSync(p);
  sessionIndex.remove(sessionId);
  if (sessionAgent === 'codex') {
    const result = deleteCodexLocalSession(session);
    // 清理历史 per-session 隔离目录（不再创建新 per-session 目录；per-profile 目录由多会话共享不随单会话删除）
    try {
      const legacyDir = path.join(CODEX_SESSION_HOME_ROOT, sanitizeId(sessionId));
      if (isPathInsideDir(legacyDir, CODEX_SESSION_HOME_ROOT) && fs.existsSync(legacyDir)) {
        fs.rmSync(legacyDir, { recursive: true, force: true });
      }
      if (session?.codexHomeDir && isPathInsideDir(session.codexHomeDir, CODEX_SESSION_HOME_ROOT) && fs.existsSync(session.codexHomeDir)) {
        fs.rmSync(session.codexHomeDir, { recursive: true, force: true });
      }
    } catch {}
    plog('INFO', 'codex_local_session_deleted', {
      sessionId: sessionId.slice(0, 8),
      threadId: session?.codexThreadId || null,
      removedFiles: result.removedFiles,
      removedDbRows: result.removedDbRows,
    });
  } else if (sessionAgent === 'agy') {
    // agy 本地对话存储不做联动删除（cc-web 只清自己的记录）
  } else {
    deleteClaudeLocalSession(session?.claudeSessionId || null);
  }
}

function handleDeleteSession(ws, sessionId) {
  try {
    deleteSessionCleanup(sessionId);
    broadcastSessionList();
  } catch {
    wsSend(ws, { type: 'error', message: 'Failed to delete session' });
  }
}

function handleRenameSession(ws, sessionId, title) {
  if (!sessionId || !title) return;
  const session = loadSession(sessionId);
  if (session) {
    session.title = String(title).slice(0, 100);
    session.updated = new Date().toISOString();
    saveSession(session);
    broadcastSessionList();
    wsSend(ws, { type: 'session_renamed', sessionId, title: session.title });
  }
}

		function handleSetMode(ws, sessionId, mode) {
		  const VALID_MODES = ['default', 'plan', 'yolo'];
		  if (!mode || !VALID_MODES.includes(mode)) return;
		  if (sessionId) {
		    const session = loadSession(sessionId);
		    if (session) {
		      session.permissionMode = mode;
		      // Same rule as /mode: don't clear runtime context on mode changes.
		      session.updated = new Date().toISOString();
		      saveSession(session);
		    }
		  }
		  wsSend(ws, { type: 'mode_changed', mode });
		}

function handleDisconnect(ws, wsId) {
  const affectedSessions = [];
  const prevSid = wsSessionMap.get(ws) || null;
  wsSessionMap.delete(ws);
  if (prevSid) {
    const entry = activeProcesses.get(prevSid);
    if (entry && getSessionViewers(prevSid).length === 0) {
      entry.wsDisconnectTime = new Date().toISOString();
      affectedSessions.push({ sessionId: prevSid.slice(0, 8), pid: entry.pid });
    }
  }
  plog('INFO', 'ws_disconnect', { wsId, activeProcessesAffected: affectedSessions });
}

function handleDetachView(ws) {
  setWsViewingSession(ws, null);
}

// 轻量视图绑定：前端命中强缓存切换会话时无需重传完整历史，仅同步 wsSessionMap，
// 确保 abort / 实时广播 / 后台未读判定始终与用户当前查看的会话一致。
// 若该会话恰好已在后台启动运行，顺带补发 resume_generating。
function handleAttachView(ws, sessionId) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid || !sessionIndex.getMeta(sid)) return;
  setWsViewingSession(ws, sid);
  const entry = activeProcesses.get(sid);
  if (entry) {
    entry.wsDisconnectTime = null;
    wsSend(ws, {
      type: 'resume_generating',
      sessionId: sid,
      text: entry.fullText || '',
      toolCalls: entry.toolCalls || [],
    });
  }
}

function handleAbort(ws) {
  const sessionId = wsSessionMap.get(ws);
  if (!sessionId) return;
  const entry = activeProcesses.get(sessionId);
  if (!entry) return;

  plog('INFO', 'user_abort', { sessionId: sessionId.slice(0, 8), pid: entry.pid });
  killProcess(entry.pid);
  setTimeout(() => {
    killProcess(entry.pid, true);
  }, 3000);
  // proc.on('exit') 会触发 handleProcessComplete（重启恢复进程由 PID monitor 兜底）
}

// === Runtime Message Handler ===
/**
 * 处理用户消息（文本/附件）并 spawn Claude/Codex detached 子进程。
 *
 * 特殊路径：/goal 命令在此函数独立处理（绕过 handleSlashCommand），驱动
 * 多轮自治循环。详见 docs/RUNTIME.md "/goal 多轮自治"。
 *
 * 附件校验：解析 msg.attachments，过期则报错返回。
 *
 * @param {object} ws
 * @param {object} msg - { text, sessionId, mode, attachments, agent }
 * @param {object} [options={}] - { hideInHistory }
 */
function handleMessage(ws, msg, options = {}) {
  const { text, sessionId, mode } = msg;
  const { hideInHistory = false } = options;
  const textValue = typeof text === 'string' ? text : '';
  const attachments = Array.isArray(msg.attachments) ? msg.attachments.slice(0, MAX_MESSAGE_ATTACHMENTS) : [];
  const normalizedText = textValue.trim();
  const resolvedAttachments = resolveMessageAttachments(attachments);
  if (attachments.length > 0 && resolvedAttachments.length === 0) {
    return wsSend(ws, { type: 'error', message: '附件已过期或不可用，请重新上传后再发送。' });
  }
  if (!normalizedText && resolvedAttachments.length === 0) return;

  const savedAttachments = resolvedAttachments.map((attachment) => ({
    id: attachment.id,
    kind: attachment.kind,
    filename: attachment.filename,
    mime: attachment.mime,
    size: attachment.size,
    createdAt: attachment.createdAt,
    expiresAt: attachment.expiresAt,
    storageState: attachment.storageState,
  }));

  if (sessionId && activeProcesses.has(sessionId)) {
    return wsSend(ws, { type: 'error', message: '正在处理中，请先点击停止按钮。' });
  }

  const derivedTitle = normalizedText
    ? textValue.slice(0, 60).replace(/\n/g, ' ')
    : `${savedAttachments[0]?.kind === 'file' ? '文件' : '图片'}: ${savedAttachments[0]?.filename || (savedAttachments[0]?.kind === 'file' ? 'attachment' : 'image')}`;

  let session;
  if (sessionId) session = loadSession(sessionId);
  const isNewSession = !session;
  if (!session) {
    const id = crypto.randomUUID();
    const agent = normalizeAgent(msg.agent);
    const agyTpl = agent === 'agy' ? resolveAgyTemplate(loadAgyConfig(), null) : null;
    if (agent === 'agy' && !agyTpl) {
      return wsSend(ws, { type: 'error', message: 'agy 需要在设置 → Antigravity API 配置中激活一个模板（defaultModel 为 gemini 系列、且填了 API Key 和 API Base）。' });
    }
    const resolvedCwd = agent === 'claude' ? (process.env.HOME || process.env.USERPROFILE || process.cwd()) : null;
    session = {
      id,
      title: derivedTitle,
      created: new Date().toISOString(),
      updated: new Date().toISOString(),
      agent,
      claudeSessionId: null,
      codexThreadId: null,
      agyConversationId: null,
      agyTemplate: agyTpl ? agyTpl.name : '',
      model: agent === 'codex' ? resolveDefaultCodexModel()
        : agent === 'agy' ? String(agyTpl.defaultModel || '').trim()
        : null,
      permissionMode: mode || 'yolo',
      totalCost: 0,
      contextUsage: null,
      messages: [],
      cwd: resolvedCwd,
    };
  }
  normalizeSession(session);

  if (normalizedText.startsWith('/') && !/^\/goal(?:\s|$)/i.test(normalizedText) && resolvedAttachments.length > 0) {
    return wsSend(ws, { type: 'error', message: '命令消息暂不支持同时附带附件。请先发送附件说明，再单独使用 /model 或 /mode。' });
  }

  if (mode && ['default', 'plan', 'yolo'].includes(mode)) {
    session.permissionMode = mode;
  }

  // === P2 预防性水位压缩（仅 Claude resume 场景）===
  // 发送前读 transcript jsonl 水位，接近上限（默认 80%）则先 /compact 再重放原消息，
  // 复用 P0 自动 compact 注入链路（pendingCompactRetries + pendingSlashCommands + 重放）。
  // 约束：定位/估算/判定任何一步不确定（无 jsonl、无 usage、解析失败、带附件无法重放、
  // 处于自动压缩重试循环等）一律不触发，直接走原流程——正常路径零改变。
  if (
    isClaudeSession(session)
    && session.claudeSessionId
    && normalizedText
    && normalizedText !== '/compact'
    && !hideInHistory
    && resolvedAttachments.length === 0
    && !preemptCompactGuard.has(session.id)
    && pendingCompactRetries.get(session.id)?.reason !== 'auto'
  ) {
    try {
      const jsonlPath = locateClaudeSessionJsonl(session.claudeSessionId);
      const usageTokens = jsonlPath ? estimateClaudeContextUsage(jsonlPath) : null;
      // 窗口大小：优先沿用本会话上次 CLI modelUsage 上报的权威窗口（自动识别 [1m]），否则按配置文件/缺省 200K 解析
      const sessionWindow = Number(session.contextUsage?.windowTokens);
      const windowTokens = Number.isInteger(sessionWindow) && sessionWindow > 0
        ? sessionWindow
        : resolveClaudeContextWindow();
      if (usageTokens !== null && shouldPreemptiveCompact(usageTokens, windowTokens, AUTOCOMPACT_PCT)) {
        preemptCompactGuard.add(session.id);
        session.updated = new Date().toISOString();
        saveSession(session);
        plog('INFO', 'preemptive_compact', {
          sessionId: session.id.slice(0, 8),
          usageTokens,
          windowTokens,
          pct: AUTOCOMPACT_PCT,
          model: session.model || 'default',
        });
        wsSend(ws, { type: 'system_message', kind: 'compact', message: '◎ 检测到上下文接近上限，先执行压缩再发送您的消息' });
        // 与 handleProcessComplete 的 auto 分支完全一致的注入方式：
        // reason:'auto' 的重试条目 + kind:'compact' 的 slash 标记 + /compact 走 handleMessage spawn
        pendingCompactRetries.set(session.id, {
          text: normalizedText,
          mode: session.permissionMode || 'yolo',
          reason: 'auto',
          alreadyRecordedInHistory: false,
        });
        pendingSlashCommands.set(session.id, { kind: 'compact' });
        handleMessage(ws, { text: '/compact', sessionId: session.id, mode: session.permissionMode || 'yolo' }, { hideInHistory: true });
        return;
      }
    } catch {}
  }

  // 先构建 spawnSpec 完成前置校验：若模板/配置失效直接报错返回，不把被拒消息写进会话历史
  const spawnSpec = buildSpawnSpec(session, { attachments: resolvedAttachments });
  if (spawnSpec?.error) {
    return wsSend(ws, { type: 'error', message: spawnSpec.error });
  }

  if (!hideInHistory && !/^\/compact(?:\s|$)/i.test(normalizedText) && getRuntimeSessionId(session)) {
    pendingCompactRetries.set(session.id, {
      text: normalizedText,
      mode: session.permissionMode || 'yolo',
      reason: 'normal',
      alreadyRecordedInHistory: true,
    });
  }

  if (session.title === 'New Chat' || session.title === 'Untitled') {
    session.title = derivedTitle;
  }

  if (!hideInHistory) {
    session.messages.push({
      role: 'user',
      content: textValue,
      attachments: savedAttachments,
      timestamp: new Date().toISOString(),
    });
  }
  session.updated = new Date().toISOString();
  saveSession(session);

  const currentSessionId = session.id;

  if (ws) {
    setWsViewingSession(ws, currentSessionId);
  }

  if (isNewSession) {
    sendSessionInfo(ws, session, { isRunning: false });
  }

  const codexGoalMatch = getSessionAgent(session) === 'codex'
    ? normalizedText.match(/^\/goal(?:\s+(.+))?$/i)
    : null;
  let spawnText = codexGoalMatch
    ? (codexGoalMatch[1]
      ? `Create and persist a durable goal for this thread: ${codexGoalMatch[1].trim()}\n\nWork autonomously toward this goal now. Keep the goal updated with meaningful progress, and only mark it complete when the stated condition is satisfied.`
      : 'Clear the durable goal for this thread. Confirm that it has been removed.')
    : textValue;

  // === 通用文件附件落盘（v1.6.0）+ agy 图片附件读取引导 ===
  // kind='file' 附件在发送时复制到会话工作目录（spawn cwd；保留原始文件名、重名自动加序号），
  // 并把说明文字追加到喂给 CLI 的文本末尾——三 Agent 均靠该文字 + 工具自行读取；
  // agy 的 kind='image' 附件通过 --add-dir 授权附件目录，并引导 agy 用原生 read_file 直接视觉读取；
  // 会话历史 push 与消息广播（上方 textValue / savedAttachments）不混入说明文字。
  // 复制失败降级：说明文字改用附件库本地绝对路径（7 天 TTL 内可读），不阻断发送。
  const fileNotes = [];
  const remoteNotes = [];
  const isAgy = getSessionAgent(session) === 'agy';
  for (const attachment of resolvedAttachments) {
    if (attachment.kind !== 'file') {
      if (isAgy && attachment.path) {
        const imgName = sanitizeUploadTargetName(attachment.filename || 'image');
        fileNotes.push(`[用户上传了图片 ${imgName}，文件路径为 ${attachment.path}，请直接使用 read_file 工具查看该图片内容并结合图片回答]`);
      }
      continue;
    }
    const targetName = sanitizeUploadTargetName(attachment.filename);
    let savedPath = '';
    try {
      fs.mkdirSync(spawnSpec.cwd, { recursive: true });
      const targetPath = reserveUniqueTargetPath(spawnSpec.cwd, targetName);
      fs.copyFileSync(attachment.path, targetPath);
      savedPath = targetPath;
    } catch (err) {
      plog('WARN', 'file_attachment_copy_fail', {
        sessionId: currentSessionId.slice(0, 8),
        filename: targetName,
        error: err.message,
      });
    }
    const notePath = savedPath || attachment.path;
    const ttlSuffix = savedPath ? '' : '（临时副本，7 天内有效）';
    fileNotes.push(`[用户上传了文件 ${targetName}，已保存至 ${notePath}${ttlSuffix}，可自行读取]`);
    // SSH 远程会话：CLI 本地跑、文件落在本地 hostDir，提示模型可自行 scp 到 remoteCwd
    if (session.taskMode === 'remote') {
      remoteNotes.push(`[远程会话：文件在本地 ${notePath}，如需在远程 ${session.remoteCwd || 'SSH 默认目录'} 使用请自行传输]`);
    }
  }
  if (fileNotes.length > 0) {
    const noteBlock = remoteNotes.length > 0 ? fileNotes.concat(remoteNotes) : fileNotes;
    spawnText = spawnText ? `${spawnText}\n\n${noteBlock.join('\n')}` : noteBlock.join('\n');
  }

  // === Detached process with file-based I/O ===
  const dir = runDir(currentSessionId);
  fs.mkdirSync(dir, { recursive: true });

  const inputPath = path.join(dir, 'input.txt');
  const outputPath = path.join(dir, 'output.jsonl');
  const errorPath = path.join(dir, 'error.log');

  // stream-json 仅在存在图片附件时开启（Claude 图片走 stdin base64 block）；
  // file 类附件信息已在 spawnText 文字说明里，走普通 stdin 路径即可
  const imageAttachments = resolvedAttachments.filter((attachment) => attachment.kind !== 'file');
  const useStreamJson = isClaudeSession(session) && imageAttachments.length > 0;

  if (useStreamJson) {
    const content = [];
    if (spawnText) content.push({ type: 'text', text: spawnText });
    for (const attachment of imageAttachments) {
      const data = fs.readFileSync(attachment.path).toString('base64');
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: attachment.mime,
          data,
        },
      });
    }
    fs.writeFileSync(inputPath, `${JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content,
      },
    })}\n`);
  } else {
    fs.writeFileSync(inputPath, spawnText);
  }

  const outputFd = fs.openSync(outputPath, 'w');
  const errorFd = fs.openSync(errorPath, 'w');

  let proc;
  let stdinSource = null;
  try {
    if (useStreamJson) {
      // stream-json requires an open pipe (not a closed file) so Claude doesn't exit on EOF
      stdinSource = 'pipe';
    } else {
      stdinSource = fs.openSync(inputPath, 'r');
    }
    proc = spawn(spawnSpec.command, spawnSpec.args, {
      env: spawnSpec.env,
      cwd: spawnSpec.cwd,
      stdio: [stdinSource, outputFd, errorFd],
      detached: !IS_WIN,
      windowsHide: true,
    });
    if (useStreamJson) {
      if (proc.stdin) proc.stdin.on('error', () => {});
      // Write the stream-json message then close stdin so Claude knows input is done
      proc.stdin.write(fs.readFileSync(inputPath));
      proc.stdin.end();
    } else {
      fs.closeSync(stdinSource);
      stdinSource = null;
    }
  } catch (err) {
    if (typeof stdinSource === 'number') {
      try { fs.closeSync(stdinSource); } catch {}
    }
    fs.closeSync(outputFd);
    fs.closeSync(errorFd);
    cleanRunDir(currentSessionId);
    plog('ERROR', 'process_spawn_fail', { sessionId: currentSessionId.slice(0, 8), error: err.message });
    const agent = getSessionAgent(session);
    return wsSend(ws, { type: 'error', message: formatRuntimeError(agent, err.message, { exitCode: null, signal: null }) });
  }

  fs.closeSync(outputFd);
  fs.closeSync(errorFd);

  if (proc.pid) {
    fs.writeFileSync(path.join(dir, 'pid'), String(proc.pid));
  }
  proc.unref(); // Process survives Node.js exit

  plog('INFO', 'process_spawn', {
    sessionId: currentSessionId.slice(0, 8),
    pid: proc.pid || null,
    agent: getSessionAgent(session),
    mode: spawnSpec.mode,
    model: session.model || 'default',
    resume: spawnSpec.resume,
    codexHomeDir: spawnSpec.codexHomeDir || null,
    codexRuntimeKey: spawnSpec.codexRuntimeKey || null,
    args: spawnSpec.args.join(' '),
  });

  const entry = {
    pid: proc.pid || null,
    proc,
    hasExitListener: true,
    exitPending: false,
    agent: getSessionAgent(session),
    model: session.model || null,
    initialWindowTokens: session.contextUsage?.windowTokens || null,
    contextUsage: session.contextUsage || null,
    contextUsageDirty: false,
    cwd: spawnSpec.cwd,
    inputText: spawnText,
    mode: session.permissionMode || 'yolo',
    codexResumed: !!spawnSpec.resume,
    codexResumeFallbackAttempted: !!options.codexResumeFallbackAttempted,
    fullText: '',
    attachments: resolvedAttachments,
    toolCalls: [],
    lastCost: null,
    lastUsage: null,
    lastError: null,
    errorSent: false,
    codexHomeDir: spawnSpec.codexHomeDir || '',
    codexRuntimeKey: spawnSpec.codexRuntimeKey || '',
    tailer: null,
  };

  // 捕获异步 spawn 错误（如 ENOENT / EACCES）：Node.js 在二进制缺失时异步 emit 'error' 而非同步 throw，
  // 必须挂监听避免触发 uncaughtException 打挂整个网关进程。
  proc.on('error', (err) => {
    const errMsg = err?.message || String(err);
    plog('ERROR', 'process_spawn_error', {
      sessionId: currentSessionId.slice(0, 8),
      agent: entry.agent,
      command: spawnSpec.command,
      error: errMsg,
    });
    const current = activeProcesses.get(currentSessionId);
    if (current === entry) {
      if (entry.tailer) entry.tailer.stop();
      activeProcesses.delete(currentSessionId);
      cleanRunDir(currentSessionId);
      pendingSlashCommands.delete(currentSessionId);
      pendingCompactRetries.delete(currentSessionId);
    }
    const viewers = getSessionViewers(currentSessionId);
    const targets = viewers.length > 0 ? viewers : (ws && ws.readyState === 1 ? [ws] : []);
    if (!entry.errorSent) {
      entry.errorSent = true;
      const errPayload = {
        type: 'error',
        message: formatRuntimeError(entry.agent, errMsg, { exitCode: null, signal: null }),
      };
      for (const target of targets) wsSend(target, errPayload);
    }
    for (const target of targets) {
      wsSend(target, { type: 'done', sessionId: currentSessionId, costUsd: null });
    }
    broadcastSessionList();
  });

  // Fast exit detection (while Node.js is running)
  proc.on('exit', (code, signal) => {
    const active = activeProcesses.get(currentSessionId);
    if (active && active === entry) active.exitPending = true;
    plog('INFO', 'process_exit_event', {
      sessionId: currentSessionId.slice(0, 8),
      pid: proc.pid,
      exitCode: code,
      signal: signal,
    });
    // Small delay to ensure file is fully flushed
    setTimeout(() => {
      // entry 一致性守卫：300ms 窗口内若收尾已被其他通道执行（entry 已删），
      // 或该会话已 spawn 新进程，此处必须跳过——否则会错杀新进程的 entry
      // （吞掉其输出、提前推送 done，表现为任务"瞬间完成且无回复"）
      const current = activeProcesses.get(currentSessionId);
      if (current && current === entry) {
        handleProcessComplete(currentSessionId, code, signal);
      }
    }, 300);
  });

  activeProcesses.set(currentSessionId, entry);
  broadcastSessionList();

  // Tail the output file for real-time streaming
  entry.tailer = new FileTailer(outputPath, (line) => {
    try {
      const event = JSON.parse(line);
      processRuntimeEvent(entry, event, currentSessionId);
    } catch {}
  });
  entry.tailer.start();
}

function truncateObj(obj, maxLen) {
  const s = JSON.stringify(obj);
  if (s.length <= maxLen) return obj;
  return s.slice(0, maxLen) + '...';
}

function safeJsonParse(input) {
  if (input === null || input === undefined) return input;
  if (typeof input !== 'string') return input;
  const trimmed = input.trim();
  if (!trimmed) return input;
  if (!((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))) {
    return input;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return input;
  }
}

function sanitizeToolInput(toolName, input) {
  const parsed = safeJsonParse(input);
  if (toolName === 'AskUserQuestion') {
    return parsed;
  }
  return truncateObj(parsed, 500);
}

function locateCodexRollout(session, codexHomeDirOverride = null) {
  const threadId = session?.codexThreadId;
  if (!threadId) return null;
  const searchDirs = [];
  const addSessionsDir = (dir) => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    if (!searchDirs.includes(resolved)) searchDirs.push(resolved);
  };
  if (codexHomeDirOverride) addSessionsDir(path.join(codexHomeDirOverride, 'sessions'));
  if (session.codexHomeDir) addSessionsDir(path.join(session.codexHomeDir, 'sessions'));
  addSessionsDir(CODEX_SESSIONS_DIR);
  addSessionsDir(path.join(CODEX_RUNTIME_HOME, 'sessions'));

  let bestPath = null;
  let bestMtime = -1;
  const consider = (filePath) => {
    try {
      const st = fs.statSync(filePath);
      if (st.isFile() && st.mtimeMs >= bestMtime) {
        bestMtime = st.mtimeMs;
        bestPath = filePath;
      }
    } catch {}
  };
  if (session.importedRolloutPath && fs.existsSync(session.importedRolloutPath)) {
    consider(session.importedRolloutPath);
  }
  for (const dir of searchDirs) {
    for (const filePath of walkJsonlFiles(dir)) {
      if (filePath.includes(threadId)) consider(filePath);
    }
  }
  return bestPath;
}

/**
 * 打开/加载历史会话时，用原生 transcript / rollout 的真实单次请求水位校准 session.contextUsage。
 * 修复早期版本把整轮累计消费落盘导致 200%+ / 1366% 脏数据的问题。
 */
function refreshSessionContextUsageFromDisk(session) {
  if (!session || typeof session !== 'object') return false;
  const agent = getSessionAgent(session);
  if (agent === 'claude' && session.claudeSessionId) {
    const jsonlPath = locateClaudeSessionJsonl(session.claudeSessionId);
    if (!jsonlPath) return false;
    const realTokens = estimateClaudeContextUsage(jsonlPath);
    if (realTokens === null || realTokens <= 0) {
      if (session.contextUsage && Number(session.contextUsage.contextTokens) === 0) {
        session.contextUsage = null;
        return true;
      }
      return false;
    }
    const existingWindow = Number(session.contextUsage?.windowTokens);
    const configuredWindow = resolveClaudeContextWindow();
    // 若旧快照的 windowTokens 停留在默认 200000，但真实单次请求已超过 200000（如 1M 模型旧会话），
    // 允许按当前配置窗口或 1M 窗口自愈，避免永久显示 >100% 脏百分比。
    let windowTokens = Number.isInteger(existingWindow) && existingWindow > 0
      ? existingWindow
      : configuredWindow;
    if (realTokens > windowTokens && windowTokens === 200000) {
      windowTokens = configuredWindow > 200000 ? configuredWindow : 1000000;
    }
    if (
      !session.contextUsage
      || session.contextUsage.contextTokens !== realTokens
      || session.contextUsage.windowTokens !== windowTokens
    ) {
      session.contextUsage = { contextTokens: realTokens, windowTokens };
      return true;
    }
    return false;
  }
  if (agent === 'codex' && session.codexThreadId) {
    const rolloutPath = locateCodexRollout(session);
    if (!rolloutPath) return false;
    const snap = estimateCodexContextUsage(rolloutPath);
    if (!snap || !(snap.contextTokens > 0)) return false;
    const sessionCfgWin = session.codexHomeDir
      ? readCodexModelContextWindow(path.join(session.codexHomeDir, 'config.toml'))
      : null;
    const windowTokens = snap.windowTokens || sessionCfgWin || resolveCodexContextWindow();
    if (
      !session.contextUsage
      || session.contextUsage.contextTokens !== snap.contextTokens
      || session.contextUsage.windowTokens !== windowTokens
    ) {
      session.contextUsage = { contextTokens: snap.contextTokens, windowTokens };
      return true;
    }
    return false;
  }
  return false;
}

const {
  getAgentDescriptor,
  buildSpawnSpec,
  resolveAgyTemplate,
  processRuntimeEvent,
  formatRuntimeError,
  isContextLimitError,
} = createAgentRuntime({
  processEnv: process.env,
  CLAUDE_PATH,
  CODEX_PATH,
  AGY_PATH,
  loadModelConfig,
  prepareClaudeCustomSettingsFile,
  loadCodexConfig,
  prepareCodexCustomRuntime,
  loadAgyConfig,
  wsSend,
  sendToSession: broadcastToSession,
  truncateObj,
  sanitizeToolInput,
  loadSession,
  saveSession,
  setRuntimeSessionId,
  getRuntimeSessionId,
  locateClaudeSessionJsonl,
  locateCodexRollout,
});

// === Check Update ===
function handleCheckUpdate(ws) {
  const localVersion = (() => {
    try {
      const cl = fs.readFileSync(path.join(__dirname, 'CHANGELOG.md'), 'utf8');
      const m = cl.match(/##\s*v([\d.]+)/) || cl.match(/\*\*v([\d.]+)\*\*/);
      if (m) return m[1];
    } catch {}
    try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || 'unknown'; } catch {}
    return 'unknown';
  })();

  const https = require('https');
  const options = {
    hostname: 'raw.githubusercontent.com',
    path: '/ZgDaniel/cc-web/main/CHANGELOG.md',
    headers: { 'User-Agent': 'cc-web-update-check' },
    timeout: 10000,
  };

  const req = https.request(options, (res) => {
    let body = '';
    res.on('data', c => body += c);
    res.on('end', () => {
      if (res.statusCode !== 200) {
        return wsSend(ws, { type: 'update_info', localVersion, error: `HTTP ${res.statusCode}` });
      }
      const m = body.match(/##\s*v([\d.]+)/) || body.match(/\*\*v([\d.]+)\*\*/);
      const latest = m ? m[1] : null;
      if (!latest) {
        return wsSend(ws, { type: 'update_info', localVersion, error: '无法解析远端版本号' });
      }
      const hasUpdate = latest !== localVersion;
      wsSend(ws, {
        type: 'update_info',
        localVersion,
        latestVersion: latest,
        hasUpdate,
        releaseUrl: 'https://github.com/ZgDaniel/cc-web',
      });
    });
  });
  req.on('error', (e) => {
    wsSend(ws, { type: 'update_info', localVersion, error: '网络请求失败: ' + e.message });
  });
  req.on('timeout', () => {
    req.destroy();
    wsSend(ws, { type: 'update_info', localVersion, error: '请求超时' });
  });
  req.end();
}

// === Native Session Import ===

const CLAUDE_PROJECTS_DIR = path.join(process.env.HOME || process.env.USERPROFILE || '', '.claude', 'projects');
const CODEX_SESSIONS_DIR = path.join(process.env.HOME || process.env.USERPROFILE || '', '.codex', 'sessions');
const CODEX_STATE_DB_PATH = path.join(process.env.HOME || process.env.USERPROFILE || '', '.codex', 'state_5.sqlite');
const CODEX_LOG_DB_PATH = path.join(process.env.HOME || process.env.USERPROFILE || '', '.codex', 'logs_1.sqlite');

// 从 ~/.claude/projects/<dir>/<sanitized-id>.jsonl 定位 Claude 原生 transcript 文件。
// 找不到（含 HOME 缺失/目录不可读）返回 null；调用方必须容忍 null。
function locateClaudeSessionJsonl(claudeSessionId) {
  if (!claudeSessionId) return null;
  try {
    const dirs = fs.readdirSync(CLAUDE_PROJECTS_DIR).filter((dir) => {
      try { return fs.statSync(path.join(CLAUDE_PROJECTS_DIR, dir)).isDirectory(); } catch { return false; }
    });
    for (const dir of dirs) {
      const filePath = path.join(CLAUDE_PROJECTS_DIR, dir, `${sanitizeId(claudeSessionId)}.jsonl`);
      if (fs.existsSync(filePath)) return filePath;
    }
  } catch {}
  return null;
}

function resolveClaudeSessionLocalMeta(claudeSessionId) {
  if (!claudeSessionId) return null;
  const filePath = locateClaudeSessionJsonl(claudeSessionId);
  if (!filePath) return null;
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split('\n');
    let cwd = null;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed);
        if (entry.type === 'user' && entry.cwd) {
          cwd = entry.cwd;
          break;
        }
      } catch {}
    }
    return { cwd, projectDir: path.basename(path.dirname(filePath)), filePath };
  } catch {}
  return null;
}

function parseJsonlToMessages(lines) {
  const messages = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try { entry = JSON.parse(trimmed); } catch { continue; }
    if (entry.type === 'user') {
      const raw = entry.message?.content;
      let content = '';
      if (typeof raw === 'string') {
        content = raw;
      } else if (Array.isArray(raw)) {
        // skip tool_result blocks, only take text blocks
        content = raw
          .filter(b => b.type === 'text')
          .map(b => b.text || '')
          .join('');
      }
      if (content.trim()) {
        messages.push({ role: 'user', content, timestamp: entry.timestamp || null });
      }
    } else if (entry.type === 'assistant') {
      const blocks = entry.message?.content;
      if (!Array.isArray(blocks)) continue;
      let content = '';
      const toolCalls = [];
      for (const b of blocks) {
        if (b.type === 'text' && b.text) {
          content += b.text;
        } else if (b.type === 'tool_use') {
          toolCalls.push({ name: b.name, id: b.id, input: b.input, done: true });
        }
        // skip thinking blocks
      }
      if (content.trim() || toolCalls.length > 0) {
        messages.push({ role: 'assistant', content, toolCalls, timestamp: entry.timestamp || null });
      }
    }
    // skip other types
  }
  return messages;
}

const {
  getCodexRolloutFiles,
  readCodexRolloutMeta,
  parseCodexRolloutFile,
} = createCodexRolloutStore({
  codexSessionsDir: CODEX_SESSIONS_DIR,
  sessionsDir: SESSIONS_DIR,
  normalizeSession,
  sanitizeToolInput,
});

function getImportedSessionIds() {
  return sessionIndex.getImportedClaudeSessionIds();
}

// 快速读取 Claude transcript JSONL 列表元信息（只读文件头部 64KB + mtime，避免弹窗同步解析几十 MB 历史）
function readClaudeTranscriptMeta(filePath, sessionId) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    let title = sessionId.slice(0, 20);
    let cwd = null;
    const updatedAt = stat.mtime ? stat.mtime.toISOString() : null;
    const readLen = Math.min(stat.size, 64 * 1024);
    if (readLen > 0) {
      const buf = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
      const lines = buf.toString('utf8', 0, bytesRead).split('\n');
      if (stat.size > readLen) lines.pop();
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        try {
          const e = JSON.parse(t);
          if (e.type === 'user') {
            if (!cwd && e.cwd) cwd = e.cwd;
            const raw = e.message?.content;
            let text = '';
            if (typeof raw === 'string') text = raw;
            else if (Array.isArray(raw)) text = raw.filter((b) => b.type === 'text').map((b) => b.text || '').join('');
            if (text.trim()) {
              title = text.trim().slice(0, 80).replace(/\n/g, ' ');
              if (cwd) break;
            }
          }
        } catch {}
      }
    }
    return { title, cwd, updatedAt };
  } catch {
    return null;
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function handleListNativeSessions(ws) {
  const groups = [];
  try {
    const imported = getImportedSessionIds();
    const dirs = fs.readdirSync(CLAUDE_PROJECTS_DIR).filter(d => {
      try { return fs.statSync(path.join(CLAUDE_PROJECTS_DIR, d)).isDirectory(); } catch { return false; }
    });
    for (const dir of dirs) {
      const dirPath = path.join(CLAUDE_PROJECTS_DIR, dir);
      const sessionItems = [];
      try {
        const files = fs.readdirSync(dirPath).filter(f => f.endsWith('.jsonl'));
        for (const f of files) {
          const sessionId = f.replace('.jsonl', '');
          const filePath = path.join(dirPath, f);
          const meta = readClaudeTranscriptMeta(filePath, sessionId);
          if (meta) {
            sessionItems.push({
              sessionId,
              title: meta.title,
              cwd: meta.cwd,
              updatedAt: meta.updatedAt,
              alreadyImported: imported.has(sessionId),
            });
          }
        }
      } catch {}
      if (sessionItems.length > 0) {
        sessionItems.sort((a, b) => {
          if (!a.updatedAt) return 1;
          if (!b.updatedAt) return -1;
          return new Date(b.updatedAt) - new Date(a.updatedAt);
        });
        groups.push({ dir, sessions: sessionItems });
      }
    }
  } catch {}
  wsSend(ws, { type: 'native_sessions', groups });
}

function handleImportNativeSession(ws, msg) {
  const { sessionId, projectDir } = msg;
  if (!sessionId || !projectDir) {
    return wsSend(ws, { type: 'error', message: '缺少 sessionId 或 projectDir' });
  }
  const filePath = path.resolve(path.join(CLAUDE_PROJECTS_DIR, String(projectDir), `${sanitizeId(sessionId)}.jsonl`));
  if (!isPathInsideDir(filePath, CLAUDE_PROJECTS_DIR)) {
    return wsSend(ws, { type: 'error', message: '非法路径' });
  }
  let content;
  try { content = fs.readFileSync(filePath, 'utf8'); } catch {
    return wsSend(ws, { type: 'error', message: '无法读取会话文件' });
  }
  const lines = content.split('\n');
  const messages = parseJsonlToMessages(lines);

  // Find or create cc-web session with this claudeSessionId
  const existingId = sessionIndex.findByClaudeSessionId(sessionId);
  const existingSession = existingId ? loadSession(existingId) : null;

  // Determine title and cwd from messages/raw
  let title = sessionId.slice(0, 20);
  let cwd = null;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    try {
      const e = JSON.parse(t);
      if (e.type === 'user') {
        if (!cwd) cwd = e.cwd || null;
        const raw = e.message?.content;
        let text = '';
        if (typeof raw === 'string') text = raw;
        else if (Array.isArray(raw)) text = raw.filter(b => b.type === 'text').map(b => b.text || '').join('');
        if (text.trim()) { title = text.trim().slice(0, 60).replace(/\n/g, ' '); break; }
      }
    } catch {}
  }

  const id = existingSession ? existingSession.id : crypto.randomUUID();
  const session = {
    ...(existingSession || {}),
    id,
    title,
    created: existingSession?.created || new Date().toISOString(),
    updated: new Date().toISOString(),
    agent: 'claude',
    claudeSessionId: sessionId,
    codexThreadId: null,
    importedFrom: projectDir,
    model: existingSession?.model || null,
    permissionMode: existingSession?.permissionMode || 'yolo',
    totalCost: existingSession?.totalCost || 0,
    contextUsage: existingSession?.contextUsage || null,
    messages,
    cwd: cwd || existingSession?.cwd || null,
  };
  saveSession(session);
  setWsViewingSession(ws, id);
  sendSessionInfo(ws, session, { chunkHistory: true, isRunning: false });
  broadcastSessionList();
}

function handleListCodexSessions(ws) {
  const imported = sessionIndex.getImportedCodexThreadIds();
  const items = [];
  const seen = new Set();
  for (const filePath of getCodexRolloutFiles()) {
    const parsed = readCodexRolloutMeta(filePath);
    if (!parsed?.meta?.threadId) continue;
    if (seen.has(parsed.meta.threadId)) continue;
    seen.add(parsed.meta.threadId);
    const title = parsed.meta.title || parsed.meta.threadId.slice(0, 20);
    items.push({
      threadId: parsed.meta.threadId,
      title,
      cwd: parsed.meta.cwd || null,
      updatedAt: parsed.meta.updatedAt || null,
      cliVersion: parsed.meta.cliVersion || '',
      source: parsed.meta.source || '',
      rolloutPath: filePath,
      alreadyImported: imported.has(parsed.meta.threadId),
    });
  }
  wsSend(ws, { type: 'codex_sessions', sessions: items });
}

function handleImportCodexSession(ws, msg) {
  const threadId = String(msg?.threadId || '').trim();
  if (!threadId) {
    return wsSend(ws, { type: 'error', message: '缺少 threadId' });
  }

  let parsed = null;
  const requestedPath = msg?.rolloutPath ? path.resolve(String(msg.rolloutPath)) : '';
  if (requestedPath && isPathInsideDir(requestedPath, CODEX_SESSIONS_DIR) && fs.existsSync(requestedPath)) {
    parsed = parseCodexRolloutFile(requestedPath);
  }
  if (!parsed) {
    for (const filePath of getCodexRolloutFiles()) {
      const candidate = parseCodexRolloutFile(filePath);
      if (candidate?.meta?.threadId === threadId) {
        parsed = candidate;
        break;
      }
    }
  }

  if (!parsed || parsed.meta.threadId !== threadId) {
    return wsSend(ws, { type: 'error', message: '未找到对应的 Codex 会话文件' });
  }

  const existingId = sessionIndex.findByCodexThreadId(threadId);
  const existingSession = existingId ? loadSession(existingId) : null;

  const id = existingSession ? existingSession.id : crypto.randomUUID();
  const session = {
    ...(existingSession || {}),
    id,
    title: parsed.meta.title || existingSession?.title || threadId.slice(0, 20),
    created: existingSession?.created || new Date().toISOString(),
    updated: new Date().toISOString(),
    agent: 'codex',
    claudeSessionId: null,
    codexThreadId: threadId,
    importedFrom: 'codex',
    importedRolloutPath: parsed.filePath,
    model: existingSession?.model || null,
    permissionMode: existingSession?.permissionMode || 'yolo',
    totalCost: existingSession?.totalCost || 0,
    contextUsage: existingSession?.contextUsage || null,
    messages: parsed.messages,
    cwd: parsed.meta.cwd || existingSession?.cwd || null,
  };

  saveSession(session);
  setWsViewingSession(ws, id);
  sendSessionInfo(ws, session, { chunkHistory: true, isRunning: false });
  broadcastSessionList();
}

function handleListCwdSuggestions(ws) {
  const paths = new Set();
  // Always include HOME
  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (home) paths.add(home);
  wsSend(ws, { type: 'cwd_suggestions', paths: Array.from(paths).sort() });
}

// === Startup ===
recoverProcesses();
restoreSessionLoops();

// WS 心跳（ws 库官方 heartbeat 模式）：每轮先把客户端标记为待验证并发 ping；
// 下一轮仍见 isAlive===false（无 pong 回应）判定为死连接，terminate 释放。
// 网络闪断后无需等 TCP 超时即可发现死连接。定时器不 unref（服务常驻）
setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) { client.terminate(); continue; }
    client.isAlive = false;
    try { client.ping(); } catch {}
  }
}, WS_PING_INTERVAL_MS);

// Periodic heartbeat: log active processes status every 60s
setInterval(() => {
  if (activeProcesses.size === 0) return;
  const procs = [];
  for (const [sid, entry] of activeProcesses) {
    const alive = isProcessRunning(entry.pid);
    const viewerCount = getSessionViewers(sid).length;
    procs.push({
      sessionId: sid.slice(0, 8),
      pid: entry.pid,
      alive,
      wsConnected: viewerCount > 0,
      viewerCount,
      wsDisconnectTime: entry.wsDisconnectTime || null,
      responseLen: (entry.fullText || '').length,
    });
  }
  plog('INFO', 'heartbeat', { activeCount: procs.length, wsClients: wss.clients.size, processes: procs });
}, 60000);

plog('INFO', 'server_start', { port: PORT });

let shuttingDown = false;

function shutdown(reason, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  plog('INFO', 'server_shutdown_start', { reason, activeProcesses: activeProcesses.size });

  try {
    for (const client of wss.clients) {
      try { client.close(1001, 'server shutting down'); } catch {}
    }
  } catch {}

  try {
    for (const [, entry] of activeProcesses) {
      if (entry.tailer) entry.tailer.stop();
    }
  } catch {}

  const forceTimer = setTimeout(() => {
    plog('WARN', 'server_shutdown_forced', { reason });
    process.exit(exitCode);
  }, 5000);
  forceTimer.unref?.();

  try {
    server.close(() => {
      clearTimeout(forceTimer);
      plog('INFO', 'server_shutdown_complete', { reason });
      process.exit(exitCode);
    });
  } catch (err) {
    clearTimeout(forceTimer);
    plog('ERROR', 'server_shutdown_error', { reason, error: err.message });
    process.exit(exitCode);
  }
}

let listenRetryCount = 0;

function killPortOccupant(port) {
  if (IS_WIN) return false;
  try {
    const result = require('child_process').execSync(`lsof -ti :${port}`, { encoding: 'utf8' }).trim();
    if (!result) return false;
    for (const pid of result.split('\n').map(Number).filter(Boolean)) {
      if (pid === process.pid) continue;
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    // Wait for port to be released
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try {
        const check = require('child_process').execSync(`lsof -ti :${port}`, { encoding: 'utf8' }).trim();
        if (!check) return true;
      } catch { return true; }
      require('child_process').execSync('sleep 0.2', { stdio: 'ignore' });
    }
    return false;
  } catch { return false; }
}

function handleServerListenError(err) {
  if (err && err.code === 'EADDRINUSE') {
    plog('WARN', 'server_port_in_use_retry', { port: PORT, host: '127.0.0.1', attempt: listenRetryCount + 1 });
    if (listenRetryCount < 2 && killPortOccupant(PORT)) {
      listenRetryCount++;
      try { server.listen(PORT, '127.0.0.1'); } catch {}
      return;
    }
    plog('ERROR', 'server_port_in_use', { port: PORT, error: err.message });
    console.error(`CC-Web server failed: 127.0.0.1:${PORT} is already in use.`);
    process.exit(98);
    return;
  }
  plog('ERROR', 'server_error', { error: err?.message || String(err) });
  console.error(err);
  process.exit(1);
}

server.on('error', handleServerListenError);

process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('uncaughtException', (err) => {
  if (err && err.code === 'EADDRINUSE') return handleServerListenError(err);
  plog('ERROR', 'uncaught_exception', { error: err?.stack || err?.message || String(err) });
  console.error(err);
  shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (reason) => {
  plog('ERROR', 'unhandled_rejection', { error: reason?.stack || reason?.message || String(reason) });
});

server.listen(PORT, '127.0.0.1', () => {
  ensureAuthLoaded();
  console.log(`CC-Web server listening on 127.0.0.1:${PORT}`);
});
