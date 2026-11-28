/**
 * 轻量内存会话元数据索引（避免高频列表/分组/导入操作同步全量解析 sessions/*.json）。
 *
 * 仍保持文件级持久化（sessions/<id>.json 为唯一落盘真相源，不引入 DB）：
 *   - 启动时扫描一次 SESSIONS_DIR 建立元数据索引（id / title / updated / hasUnread / agent / group / runtimeId / model）
 *   - 每次 saveSession / deleteSession 同步更新索引（写穿）
 *   - 仅当外部直接增删文件且单会话 loadSession 时按需回填
 */
const fs = require('fs');
const path = require('path');

function createSessionIndex(deps) {
  const { sessionsDir, getSessionAgent } = deps;
  const entries = new Map(); // id -> meta

  function extractMeta(raw, fallbackId) {
    if (!raw || typeof raw !== 'object') return null;
    const id = String(raw.id || fallbackId || '').trim();
    if (!id) return null;
    return {
      id,
      title: raw.title || 'Untitled',
      updated: raw.updated || raw.created || '',
      hasUnread: !!raw.hasUnread,
      agent: getSessionAgent(raw),
      group: typeof raw.group === 'string' ? raw.group : '',
      model: raw.model || null,
      claudeSessionId: raw.claudeSessionId || null,
      codexThreadId: raw.codexThreadId || null,
      agyConversationId: raw.agyConversationId || null,
      codexHomeDir: raw.codexHomeDir || '',
      hasLoop: !!raw.loop,
    };
  }

  function rebuild() {
    entries.clear();
    let files;
    try {
      files = fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json'));
    } catch {
      return;
    }
    for (const f of files) {
      const fallbackId = f.slice(0, -5);
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8'));
        const meta = extractMeta(raw, fallbackId);
        if (meta) entries.set(meta.id, meta);
      } catch {}
    }
  }

  function upsert(session) {
    const meta = extractMeta(session);
    if (meta) entries.set(meta.id, meta);
    return meta;
  }

  function remove(id) {
    if (id) entries.delete(id);
  }

  function listForClient(activeProcesses) {
    const list = [];
    for (const meta of entries.values()) {
      list.push({
        id: meta.id,
        title: meta.title || 'Untitled',
        updated: meta.updated,
        hasUnread: !!meta.hasUnread,
        agent: meta.agent,
        isRunning: activeProcesses.has(meta.id),
        group: meta.group || '',
      });
    }
    list.sort((a, b) => new Date(b.updated) - new Date(a.updated));
    return list;
  }

  function idsInGroup(groupId) {
    const ids = [];
    for (const meta of entries.values()) {
      if ((meta.group || '') === groupId) ids.push(meta.id);
    }
    return ids;
  }

  function syncWithDisk() {
    let files;
    try {
      files = fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json'));
    } catch {
      return;
    }
    const onDisk = new Set();
    for (const f of files) {
      const id = f.slice(0, -5);
      onDisk.add(id);
      if (!entries.has(id)) {
        try {
          const raw = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8'));
          const meta = extractMeta(raw, id);
          if (meta) entries.set(meta.id, meta);
        } catch {}
      }
    }
    for (const id of Array.from(entries.keys())) {
      if (!onDisk.has(id)) entries.delete(id);
    }
  }

  function idsByAgent(agent) {
    syncWithDisk();
    const ids = [];
    for (const meta of entries.values()) {
      if (meta.agent === agent) ids.push(meta.id);
    }
    return ids;
  }

  function findByClaudeSessionId(claudeSessionId) {
    if (!claudeSessionId) return null;
    for (const meta of entries.values()) {
      if (meta.claudeSessionId === claudeSessionId) return meta.id;
    }
    return null;
  }

  function findByCodexThreadId(codexThreadId) {
    if (!codexThreadId) return null;
    for (const meta of entries.values()) {
      if (meta.codexThreadId === codexThreadId) return meta.id;
    }
    return null;
  }

  function getImportedClaudeSessionIds() {
    const set = new Set();
    for (const meta of entries.values()) {
      if (meta.claudeSessionId) set.add(meta.claudeSessionId);
    }
    return set;
  }

  function getImportedCodexThreadIds() {
    const set = new Set();
    for (const meta of entries.values()) {
      if (meta.codexThreadId) set.add(meta.codexThreadId);
    }
    return set;
  }

  function getMeta(id) {
    return id ? (entries.get(id) || null) : null;
  }

  function getAll() {
    return Array.from(entries.values());
  }

  rebuild();

  return {
    rebuild,
    syncWithDisk,
    upsert,
    remove,
    getMeta,
    listForClient,
    idsInGroup,
    idsByAgent,
    findByClaudeSessionId,
    findByCodexThreadId,
    getImportedClaudeSessionIds,
    getImportedCodexThreadIds,
    getAll,
  };
}

module.exports = { createSessionIndex };
