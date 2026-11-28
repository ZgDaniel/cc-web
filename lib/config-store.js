/**
 * 统一 JSON 配置文件存储与密钥脱敏合并工具（供 notify / model / codex / agy / dev 复用）。
 *
 * 能力：
 *   - 内存缓存 + mtime 校验（避免热路径反复同步读盘，外部直接改磁盘文件自动失效）
 *   - 写穿更新 + 原子写（tmp + rename）+ 可选 0600 权限
 *   - 统一 maskSecret 与改名掩码往返合并（resolveMaskedSecret / matchExistingNamedItem）
 */
const fs = require('fs');

function maskSecret(str) {
  if (!str || str.length <= 8) return str ? '****' : '';
  return str.slice(0, 4) + '****' + str.slice(-4);
}

/**
 * 掩码往返合并：若新值非空且不含 `****`，采用新值；若含 `****`，保留旧值；空串则清空。
 */
function mergeMaskedSecret(incoming, existing = '', { keepOnEmpty = false } = {}) {
  const val = String(incoming ?? '');
  if (val.includes('****')) return String(existing || '');
  if (!val && keepOnEmpty) return String(existing || '');
  return val;
}

/**
 * 在旧模板/profile 列表中查找匹配项（支持前端改名后携带 originalName，或按掩码 API Key 唯一反查）。
 */
function findMatchingNamedEntry(oldList, incoming, { nameKey = 'name', secretKey = 'apiKey' } = {}) {
  const list = Array.isArray(oldList) ? oldList : [];
  const name = String(incoming?.[nameKey] || '').trim();
  const originalName = String(incoming?.originalName || '').trim();
  if (originalName) {
    const byOrig = list.find((item) => item?.[nameKey] === originalName);
    if (byOrig) return byOrig;
  }
  if (name) {
    const byName = list.find((item) => item?.[nameKey] === name);
    if (byName) return byName;
  }
  const rawSecret = String(incoming?.[secretKey] || '');
  if (rawSecret.includes('****')) {
    const byMask = list.filter((item) => item?.[secretKey] && maskSecret(item[secretKey]) === rawSecret);
    if (byMask.length === 1) return byMask[0];
  }
  return null;
}

function getMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * 创建带 mtime 缓存与写穿失效的配置读写器。
 * 每次 load 返回深拷贝，防止调用方原地修改污染缓存。
 */
function createJsonConfigStore(options) {
  const {
    filePath,
    defaultValue,
    normalize = (raw) => raw,
    serialize = (val) => val,
    onMissing = null,
    onLoadError = null,
    atomicWriteJson,
    mode = 0o600,
  } = options;

  let cachedValue = null;
  let cachedMtimeMs = undefined;

  function load() {
    const mtimeMs = getMtimeMs(filePath);
    if (cachedValue !== null && cachedMtimeMs === mtimeMs) {
      return cloneJson(cachedValue);
    }
    if (mtimeMs !== null) {
      try {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        const normalized = normalize(raw);
        cachedValue = cloneJson(normalized);
        cachedMtimeMs = mtimeMs;
        return cloneJson(normalized);
      } catch (err) {
        if (typeof onLoadError === 'function') onLoadError(err);
      }
    }
    if (typeof onMissing === 'function') {
      const initialized = onMissing();
      if (initialized) {
        const normalized = normalize(initialized);
        cachedValue = cloneJson(normalized);
        cachedMtimeMs = getMtimeMs(filePath);
        return cloneJson(normalized);
      }
      // onMissing 返回 null（例如 agy 依赖上游 model.json 尚未出现可用模板）：
      // 不把“缺失态”钉死在缓存中，下次仍允许重新探测。
      const fallback = typeof defaultValue === 'function' ? defaultValue() : cloneJson(defaultValue);
      return cloneJson(fallback);
    }
    const fallback = typeof defaultValue === 'function' ? defaultValue() : cloneJson(defaultValue);
    cachedValue = cloneJson(fallback);
    cachedMtimeMs = null;
    return cloneJson(fallback);
  }

  function save(config) {
    const payload = serialize(config);
    atomicWriteJson(filePath, JSON.stringify(payload, null, 2), mode);
    const normalized = normalize(payload);
    cachedValue = cloneJson(normalized);
    cachedMtimeMs = getMtimeMs(filePath);
    return cloneJson(normalized);
  }

  function invalidate() {
    cachedValue = null;
    cachedMtimeMs = undefined;
  }

  return { load, save, invalidate };
}

module.exports = {
  maskSecret,
  mergeMaskedSecret,
  findMatchingNamedEntry,
  createJsonConfigStore,
};
