/**
 * Claude / Codex / Antigravity(agy) 上下文水位估算、上下文窗口解析与预防性压缩判定。
 *
 * 设计约束（最高优先级）：
 *   - 判定类/读取类函数纯函数、零副作用：只读传入内容，不写任何状态，便于 regression 直接单测
 *   - 任何读取/解析失败一律返回 null / false / 缺省值（调用方静默走原流程，正常路径零改变）
 *
 * 真实水位口径（三端均禁止使用整轮/多步累计消费作为上下文窗口水位）：
 *   - Claude：优先读原生 transcript jsonl（~/.claude/projects/<dir>/<sessionId>.jsonl）
 *     末尾向前最后一条有效主线 assistant（跳过 sidechain / isApiErrorMessage / <synthetic> / 全 0），
 *     或主线 compact_boundary 的 postTokens，返回 input + cache_read + cache_creation；
 *     窗口大小优先用 CLI result.modelUsage[model].contextWindow（自动识别 [1m]），
 *     其次 ~/.claude/settings.json 的 .env.CLAUDE_CODE_MAX_CONTEXT_TOKENS，缺省 200000。
 *   - Codex：优先读会话 rollout jsonl 末尾向前最后一条 event_msg(type="token_count") 的
 *     info.last_token_usage.input_tokens（绝不使用 total_token_usage 或多步累计的 turn.completed.usage），
 *     同时读取 info.model_context_window 作为最权威窗口大小；
 *     回退读会话/全局 config.toml 顶层 model_context_window，缺省 272000。
 *   - Antigravity(agy)：每步 agent_response DONE 的 step.usage 为单次请求快照
 *     （input_tokens + cache_read_tokens），窗口按系列/配置默认 1,000,000。
 *
 * shouldPreemptiveCompact(usageTokens, windowTokens, pctThreshold)：
 *   窗口大小由调用方传入；返回 usageTokens >= windowTokens * pct / 100。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_CLAUDE_CONTEXT_WINDOW = 200000;
const DEFAULT_CODEX_CONTEXT_WINDOW = 272000;
// Antigravity(agy) 走 Gemini 原生协议，gemini-2.5 / gemini-3 / gemini-4 系列上下文窗口均为 1M。
// 预留 model 参数，后续若接入非 1M 窗口模型可直接在此细分映射。
const ANTIGRAVITY_CONTEXT_WINDOW = 1000000;

// 解析结果缓存：key 为 `${kind}:${路径}`，按文件 mtimeMs 校验新鲜度（修改配置后热生效）
const contextWindowCache = new Map();

/** 从 Claude usage 对象解析三项之和（input + cache_read + cache_creation）；非法返回 null */
function sumUsageTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = Number(usage.input_tokens);
  if (!Number.isFinite(input) || input < 0) return null;
  let total = input;
  for (const key of ['cache_read_input_tokens', 'cache_creation_input_tokens']) {
    const value = Number(usage[key]);
    if (Number.isFinite(value) && value > 0) total += value;
  }
  return total;
}

/**
 * 从 Claude stream-json `result.modelUsage` 提取最权威的上下文窗口大小。
 *
 * Claude CLI 实测形态：
 *   modelUsage: {
 *     "claude-opus-4-6[1m]": { inputTokens, ..., contextWindow: 1000000, ... },
 *     "claude-haiku-4-5-20251001": { ..., contextWindow: 200000, ... }
 *   }
 * 优先精确匹配 preferredModel（如 session.model），否则选输入规模最大的主模型条目。
 *
 * @param {object|null|undefined} modelUsage
 * @param {string|null|undefined} [preferredModel]
 * @returns {number|null}
 */
function extractClaudeModelContextWindow(modelUsage, preferredModel) {
  if (!modelUsage || typeof modelUsage !== 'object') return null;
  const preferred = String(preferredModel || '').trim();
  const validWindow = (entry) => {
    const w = Number(entry?.contextWindow ?? entry?.context_window);
    return Number.isInteger(w) && w > 0 ? w : null;
  };
  if (preferred && Object.prototype.hasOwnProperty.call(modelUsage, preferred)) {
    const exact = validWindow(modelUsage[preferred]);
    if (exact) return exact;
  }
  let bestWindow = null;
  let bestWeight = -1;
  for (const [modelName, entry] of Object.entries(modelUsage)) {
    const w = validWindow(entry);
    if (!w) continue;
    if (preferred && entry?.canonicalModel && String(entry.canonicalModel).trim() === preferred) {
      return w;
    }
    const weight = (Number(entry?.inputTokens) || 0)
      + (Number(entry?.cacheReadInputTokens) || 0)
      + (Number(entry?.cacheCreationInputTokens) || 0);
    if (weight > bestWeight || (weight === bestWeight && modelName === preferred)) {
      bestWeight = weight;
      bestWindow = w;
    }
  }
  return bestWindow;
}

/**
 * 估算某 Claude 会话下一次请求的上下文规模（tokens）。
 *
 * 倒序扫描 transcript jsonl：
 *   - 跳过子代理 sidechain（isSidechain === true 或带 parent_tool_use_id / parentToolUseId）
 *   - 跳过合成错误消息（isApiErrorMessage === true 或 message.model === '<synthetic>'）
 *   - 跳过总 input 为 0 的占位行
 *   - 若先遇到主线 compact_boundary 且带正整数 postTokens/post_tokens，直接返回压缩后水位
 *
 * @param {string} jsonlPath - Claude 原生 transcript jsonl 路径
 * @returns {number|null} - 无法确凿读到水位时返回 null（调用方跳过预防压缩/校准）
 */
function estimateClaudeContextUsage(jsonlPath) {
  if (!jsonlPath || typeof jsonlPath !== 'string') return null;
  let content;
  try {
    content = fs.readFileSync(jsonlPath, 'utf8');
  } catch {
    return null;
  }
  // jsonl 通常 <20MB，整体读入后按行倒序找最后一条有效主线记录即可
  const lines = content.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let entry;
    try { entry = JSON.parse(trimmed); } catch { continue; }
    if (!entry || typeof entry !== 'object') continue;
    if (entry.isSidechain === true || entry.parent_tool_use_id || entry.parentToolUseId) continue;

    if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
      const meta = entry.compact_metadata || entry.compactMetadata || null;
      const postTokens = Number(meta?.post_tokens ?? meta?.postTokens);
      if (Number.isFinite(postTokens) && postTokens > 0) return Math.round(postTokens);
      continue;
    }

    if (entry.type !== 'assistant') continue;
    if (entry.isApiErrorMessage === true) continue;
    if (entry.message?.model === '<synthetic>') continue;
    const total = sumUsageTokens(entry.message?.usage);
    if (total === null || total <= 0) continue;
    return total;
  }
  return null;
}

/**
 * 从 Codex rollout jsonl 末尾向前读取最近一次请求的真实上下文水位快照。
 *
 * Codex rollout 实测形态（codex-cli 0.159）：
 *   {"type":"event_msg","payload":{"type":"token_count","info":{
 *     "total_token_usage": { "input_tokens": 94745254, ... },   // 全会话累计，禁止做水位
 *     "last_token_usage":  { "input_tokens": 109125, ... },     // 最后一次 API 请求真实水位
 *     "model_context_window": 258400                            // Codex 实际使用的有效窗口
 *   }}}
 *
 * 注意：OpenAI Responses 口径下 cached_input_tokens 是 input_tokens 的子集，不再相加。
 *
 * @param {string} rolloutPath - Codex rollout jsonl 文件路径
 * @returns {{ contextTokens: number, windowTokens: number|null }|null}
 */
function estimateCodexContextUsage(rolloutPath) {
  if (!rolloutPath || typeof rolloutPath !== 'string') return null;
  let content;
  try {
    content = fs.readFileSync(rolloutPath, 'utf8');
  } catch {
    return null;
  }
  const lines = content.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (!trimmed.includes('"token_count"')) continue;
    let entry;
    try { entry = JSON.parse(trimmed); } catch { continue; }
    if (!entry || entry.type !== 'event_msg' || entry.payload?.type !== 'token_count') continue;
    const info = entry.payload?.info;
    if (!info || typeof info !== 'object') continue;
    const lastInput = Number(info.last_token_usage?.input_tokens);
    if (!Number.isFinite(lastInput) || lastInput <= 0) continue;
    const rawWindow = Number(info.model_context_window);
    const windowTokens = Number.isInteger(rawWindow) && rawWindow > 0 ? rawWindow : null;
    return { contextTokens: lastInput, windowTokens };
  }
  return null;
}

/**
 * 读 ~/.claude/settings.json 的 .env.CLAUDE_CODE_MAX_CONTEXT_TOKENS。
 *
 * @param {string} settingsPath - settings.json 路径（默认 ~/.claude/settings.json，测试可注入）
 * @returns {number|null} - 配置为正整数则返回该值，否则 null（调用方走缺省）
 */
function readClaudeMaxContextConfig(settingsPath) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  } catch {
    return null;
  }
  const value = Number(raw?.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS);
  return Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * 读 ~/.codex/config.toml 顶层键 model_context_window（行级解析，非完整 TOML 解析器）。
 *
 * 只认第一个 `[table]` 段头之前出现的键（TOML 语义：段头之后的键属于该 table），
 * 避免误匹配嵌套 table（如 [model_providers.xx]）内的同名键。
 *
 * @param {string} configPath - config.toml 路径（默认 ~/.codex/config.toml，测试可注入）
 * @returns {number|null} - 配置为正整数则返回该值，否则 null（调用方走缺省）
 */
function readCodexModelContextWindow(configPath) {
  let content;
  try {
    content = fs.readFileSync(configPath, 'utf8');
  } catch {
    return null;
  }
  let sawTableHeader = false;
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      sawTableHeader = true;
      continue;
    }
    if (sawTableHeader) continue;
    // TOML 整数允许下划线分隔（1_000_000），一并兼容
    const match = line.match(/^model_context_window\s*=\s*([0-9][0-9_]*)\s*(?:#.*)?$/);
    if (match) {
      const value = Number(match[1].replace(/_/g, ''));
      if (Number.isInteger(value) && value > 0) return value;
    }
  }
  return null;
}

function getFileMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Claude 会话上下文窗口大小（按文件 mtime 缓存；缺省 200000）。
 *
 * @param {string} [settingsPath] - 测试注入用；生产调用不传参
 * @returns {number} - 配置的正整数值，缺省 200000
 */
function resolveClaudeContextWindow(settingsPath) {
  const resolvedPath = settingsPath || path.join(os.homedir(), '.claude', 'settings.json');
  const cacheKey = `claude:${resolvedPath}`;
  const mtimeMs = getFileMtimeMs(resolvedPath);
  const cached = contextWindowCache.get(cacheKey);
  if (cached && cached.mtimeMs === mtimeMs) return cached.value;
  const value = readClaudeMaxContextConfig(resolvedPath) || DEFAULT_CLAUDE_CONTEXT_WINDOW;
  contextWindowCache.set(cacheKey, { mtimeMs, value });
  return value;
}

/**
 * Codex 会话上下文窗口大小（按文件 mtime 缓存；缺省 272000）。
 *
 * @param {string} [configPath] - 测试注入或传会话级 config.toml；不传则读 ~/.codex/config.toml
 * @returns {number} - 配置的正整数值，缺省 272000
 */
function resolveCodexContextWindow(configPath) {
  const resolvedPath = configPath || path.join(os.homedir(), '.codex', 'config.toml');
  const cacheKey = `codex:${resolvedPath}`;
  const mtimeMs = getFileMtimeMs(resolvedPath);
  const cached = contextWindowCache.get(cacheKey);
  if (cached && cached.mtimeMs === mtimeMs) return cached.value;
  const value = readCodexModelContextWindow(resolvedPath) || DEFAULT_CODEX_CONTEXT_WINDOW;
  contextWindowCache.set(cacheKey, { mtimeMs, value });
  return value;
}

/**
 * Antigravity(agy) 上下文窗口（当前 Gemini 2.5/3/4 系列均为 1M，预留 model 参数）。
 *
 * @param {string} [_model]
 * @returns {number}
 */
function resolveAntigravityContextWindow(_model) {
  return ANTIGRAVITY_CONTEXT_WINDOW;
}

/**
 * 判断当前水位是否达到预防性压缩阈值。
 *
 * @param {number} usageTokens - estimateClaudeContextUsage 的返回值
 * @param {number} windowTokens - 窗口大小
 * @param {number} pctThreshold - 阈值百分比（10-99，由调用方收敛）
 * @returns {boolean}
 */
function shouldPreemptiveCompact(usageTokens, windowTokens, pctThreshold) {
  const tokens = Number(usageTokens);
  const window = Number(windowTokens);
  if (!Number.isFinite(tokens) || tokens <= 0) return false;
  if (!Number.isFinite(window) || window <= 0) return false;
  const pct = Number(pctThreshold);
  const pctValue = Number.isFinite(pct) ? pct : 80;
  return tokens >= (window * pctValue) / 100;
}

module.exports = {
  sumUsageTokens,
  extractClaudeModelContextWindow,
  estimateClaudeContextUsage,
  estimateCodexContextUsage,
  shouldPreemptiveCompact,
  resolveClaudeContextWindow,
  resolveCodexContextWindow,
  readCodexModelContextWindow,
  resolveAntigravityContextWindow,
};
