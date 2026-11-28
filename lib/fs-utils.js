/**
 * 共享文件系统安全工具（零外部依赖）。
 *
 * 统一全仓原子写（tmp + 可选 fsync + rename + mode）、目录逃逸校验与 JSONL 递归扫描，
 * 避免 server.js 与 lib/auth.js 各自维护多套原子写实现。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/**
 * 原子写入文件：同目录唯一临时文件 →（可选 fsync）→ chmod → rename。
 *
 * @param {string} filePath
 * @param {string|Buffer} data
 * @param {{ mode?: number, fsync?: boolean, randomBytes?: (n: number) => Buffer } | number} [options]
 */
function atomicWriteFile(filePath, data, options) {
  const opts = typeof options === 'number'
    ? { mode: options }
    : (options && typeof options === 'object' ? options : {});
  const mode = opts.mode != null ? opts.mode : null;
  const doFsync = opts.fsync === true;
  const randomBytes = typeof opts.randomBytes === 'function' ? opts.randomBytes : crypto.randomBytes;

  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmp = path.join(dir, `.${base}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  const writeOpts = mode != null ? { mode } : {};
  try {
    fs.writeFileSync(tmp, data, writeOpts);
    if (doFsync) {
      try {
        const fd = fs.openSync(tmp, 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      } catch {
        // 罕见文件系统不支持目录/只读 fd fsync 时容忍，rename 仍是原子的
      }
    }
    if (mode != null) {
      try { fs.chmodSync(tmp, mode); } catch {}
    }
    fs.renameSync(tmp, filePath);
    if (mode != null) {
      try { fs.chmodSync(filePath, mode); } catch {}
    }
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

/**
 * 校验目标路径是否严格位于 baseDir 内（防止前缀碰撞如 /tmp/foo2 绕过 /tmp/foo）。
 */
function isPathInsideDir(targetPath, baseDir) {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedBase = path.resolve(baseDir);
  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(resolvedBase + path.sep);
}

/**
 * 递归收集目录下所有 .jsonl 文件路径。
 */
function walkJsonlFiles(dir, files = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsonlFiles(fullPath, files);
    else if (entry.isFile() && fullPath.endsWith('.jsonl')) files.push(fullPath);
  }
  return files;
}

module.exports = {
  atomicWriteFile,
  isPathInsideDir,
  walkJsonlFiles,
};
