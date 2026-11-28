/**
 * Claude / Codex / Antigravity(agy) 运行时适配器（工厂模式）。
 *
 * 工厂 createAgentRuntime(deps) 注入路径/模型配置/会话读写等依赖，
 * 返回 7 个函数：buildClaudeSpawnSpec / buildCodexSpawnSpec /
 * buildAntigravitySpawnSpec / processClaudeEvent / processCodexEvent /
 * processAntigravityEvent / processRuntimeEvent。
 *
 * 三 Agent 行为不对称，所有差异在此实现：
 *   - 权限模式映射：default/plan/yolo → 各自 CLI 参数（详见 docs/ARCHITECTURE.md）
 *   - resume 语义：claude --resume vs codex exec resume vs agy -r
 *   - 附件注入：Claude stream-json stdin vs Codex --image vs agy --add-dir + prompt 引导 read_file 查看图片
 *   - 模型 spec 拆分：Codex 支持 gpt-5.4(high) 形式，拆为 --model + -c model_reasoning_effort
 *   - ⚠ Codex plan + resume 顺序：-s read-only 必须 push 到 resume 前
 *   - agy API 模式：Gemini 原生协议，模板解析走 agy 专属配置 config/agy.json
 *     （与 claude/codex 配置独立；会话绑定 → 激活模板，见 resolveAgyTemplate），
 *     选中模板的 apiKey/apiBase
 *     注入 GEMINI_API_KEY / GOOGLE_GEMINI_BASE_URL，模型须为 gemini 系列；
 *     modelProvider 内联 --settings 声明，不落盘、不依赖全局配置
 *   - agy 事件：NDJSON init / step_update(agent_response|tool|checkpoint) / result 三类
 *
 * 事件归一化：原始 CLI 事件 → 统一 text_delta/tool_start/tool_end/usage/cost/system_message
 * （v1.6.1 起 usage 为上下文窗口水位快照 {contextTokens, windowTokens}，不累计）
 *
 * 详细差异表见 docs/ARCHITECTURE.md "Agent 适配层差异"。
 */
const path = require('path');
const {
  sumUsageTokens,
  extractClaudeModelContextWindow,
  estimateClaudeContextUsage,
  estimateCodexContextUsage,
  resolveClaudeContextWindow,
  resolveCodexContextWindow,
  resolveAntigravityContextWindow,
} = require('./context-usage');

function createAgentRuntime(deps) {
  const {
    processEnv,
    CLAUDE_PATH,
    CODEX_PATH,
    AGY_PATH,
    MODEL_MAP,
    loadModelConfig,
    applyCustomTemplateToSettings,
    loadCodexConfig,
    prepareCodexCustomRuntime,
    loadAgyConfig,
    wsSend,
    truncateObj,
    sanitizeToolInput,
    loadSession,
    saveSession,
    setRuntimeSessionId,
    getRuntimeSessionId,
    locateClaudeSessionJsonl,
    locateCodexRollout,
  } = deps;

  const MAX_FULL_TEXT_CHARS = 2 * 1024 * 1024; // 2M UTF-16 code units
  const MAX_TOOL_CALLS = 200;

  // 千分位格式化 token 数（93 158 → "93,158"）；非有限数返回 null
  function formatTokenCount(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  // Codex 窗口回退：优先读会话隔离目录 codexHomeDir/config.toml（仅当有显式配置），
  // 否则回退到全局 ~/.codex/config.toml / 缺省 272000。
  function readCodexSessionOrGlobalWindow(codexHomeDir) {
    if (codexHomeDir) {
      const { readCodexModelContextWindow } = require('./context-usage');
      const sessionWin = readCodexModelContextWindow(path.join(codexHomeDir, 'config.toml'));
      if (sessionWin) return sessionWin;
    }
    return resolveCodexContextWindow();
  }

  function appendFullText(entry, text) {
    if (!text) return;
    const remaining = MAX_FULL_TEXT_CHARS - entry.fullText.length;
    if (remaining <= 0) {
      entry.fullTextTruncated = true;
      return;
    }
    if (text.length <= remaining) {
      entry.fullText += text;
    } else {
      // Avoid splitting a surrogate pair at the boundary
      let end = remaining;
      if (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) {
        end -= 1;
      }
      entry.fullText += text.slice(0, end);
      entry.fullTextTruncated = true;
    }
  }

  /**
   * 构建 Claude CLI spawn 命令参数。
   *
   * 基础参数：-p --output-format stream-json --verbose
   * 权限模式：default/plan/yolo → --permission-mode / --dangerously-skip-permissions
   * Resume：--resume <claudeSessionId>
   * 附件：仅图片附件走 --input-format stream-json stdin（file 类附件信息已在 prompt
   * 文字里，普通 stdin 路径即可，与 server.js 的 useStreamJson 条件保持一致）
   * 环境清理：删除 ANTHROPIC_* / CLAUDECODE / CLAUDE_CODE
   *
   * @param {object} session
   * @param {object} options - 含 attachments / mode / cwd 等
   */
  function buildClaudeSpawnSpec(session, options = {}) {
    const hasImageAttachments = Array.isArray(options.attachments)
      && options.attachments.some((attachment) => attachment?.kind !== 'file');
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (hasImageAttachments) args.push('--input-format', 'stream-json');
    const permMode = session.permissionMode || 'yolo';
    switch (permMode) {
      case 'yolo':
        args.push('--dangerously-skip-permissions');
        break;
      case 'plan':
        args.push('--permission-mode', 'plan');
        break;
      case 'default':
        args.push('--permission-mode', 'default');
        break;
    }
    if (session.claudeSessionId) {
      args.push('--resume', session.claudeSessionId);
    }
    if (session.model) {
      args.push('--model', session.model);
    }

    const env = { ...processEnv };
    delete env.CLAUDECODE;
    delete env.CLAUDE_CODE;
    delete env.CC_WEB_PASSWORD;
    for (const k of Object.keys(env)) {
      if (k.startsWith('ANTHROPIC_')) delete env[k];
    }

    const modelCfg = loadModelConfig();
    if (modelCfg.mode === 'custom' && modelCfg.activeTemplate) {
      const tpl = (modelCfg.templates || []).find((t) => t.name === modelCfg.activeTemplate);
      if (tpl) applyCustomTemplateToSettings(tpl);
    }

    return {
      command: CLAUDE_PATH,
      args,
      env,
      cwd: session.cwd || processEnv.HOME || processEnv.USERPROFILE || process.cwd(),
      parser: 'claude',
      mode: permMode,
      resume: !!session.claudeSessionId,
    };
  }

  /**
   * 构建 Codex CLI spawn 命令参数。
   *
   * 基础参数：exec --json --skip-git-repo-check
   * 权限模式：default=--full-auto / plan=-s read-only / yolo=--dangerously-bypass-approvals-and-sandbox
   * Resume：exec resume <runtimeId> -
   * ⚠ plan + resume 顺序：-s read-only 必须在 resume 子命令前（CLI 限制）
   * 模型 spec 拆分：gpt-5.4(high) → --model gpt-5.4 -c model_reasoning_effort="high"
   *   支持等级：medium / high / xhigh
   * 附件：仅图片附件逐个追加 --image <path>（file 类附件信息已在 prompt 文字里，跳过）
   * 环境清理：按 runtimeConfig 设 CODEX_HOME / OPENAI_API_KEY
   *
   * @param {object} session
   * @param {object} options
   */
  function buildCodexSpawnSpec(session, options = {}) {
    const codexConfig = loadCodexConfig();
    const runtimeConfig = prepareCodexCustomRuntime(codexConfig, session);
    if (runtimeConfig?.error) {
      return { error: runtimeConfig.error };
	    }
	    const runtimeId = getRuntimeSessionId(session);
	    const args = ['exec'];
	    args.push('--json', '--skip-git-repo-check');

	    const permMode = session.permissionMode || 'yolo';
	    // `-s/--sandbox` is an option for `codex exec`, but not for `codex exec resume`.
	    // When resuming, it must appear before the `resume` subcommand, otherwise Codex CLI errors
	    // with: "unexpected argument '-s' found".
	    if (runtimeId && permMode === 'plan') {
	      args.push('-s', 'read-only');
	    }
	    if (runtimeId) args.push('resume');
	    switch (permMode) {
	      case 'yolo':
	        args.push('--dangerously-bypass-approvals-and-sandbox');
	        break;
	      case 'plan':
	        if (!runtimeId) args.push('-s', 'read-only');
	        break;
	      case 'default':
	      default:
	        args.push('--full-auto');
        break;
    }

    const effectiveModel = session.model;
    if (effectiveModel) {
      const raw = String(effectiveModel).trim();
      // cc-web UI supports "gpt-5.4(high)" style selection, but Codex CLI expects:
      // - model: "gpt-5.4"
      // - reasoning effort: config key `model_reasoning_effort = "high"`
      const m = raw.match(/^(.*)\((medium|high|xhigh)\)\s*$/i);
      if (m) {
        const base = String(m[1] || '').trim();
        const lvl = String(m[2] || '').trim().toLowerCase();
        if (base) args.push('--model', base);
        // Use TOML string literal to avoid parsing ambiguity.
        args.push('-c', `model_reasoning_effort="${lvl}"`);
      } else {
        args.push('--model', raw);
      }
    }
    if (Array.isArray(options.attachments)) {
      for (const attachment of options.attachments) {
        if (attachment?.path && attachment.kind !== 'file') args.push('--image', attachment.path);
      }
    }
    if (runtimeId) {
      args.push(runtimeId, '-');
    } else {
      if (session.cwd) args.push('-C', session.cwd);
      args.push('-');
    }

    const env = { ...processEnv };
    delete env.CC_WEB_PASSWORD;
    delete env.CLAUDECODE;
    delete env.CLAUDE_CODE;
    if (runtimeConfig?.homeDir) {
      env.CODEX_HOME = runtimeConfig.homeDir;
    }
    if (runtimeConfig?.mode === 'custom') {
      env.OPENAI_API_KEY = runtimeConfig.apiKey;
      delete env.OPENAI_BASE_URL;
    }

    return {
      command: CODEX_PATH,
      args,
      env,
      cwd: session.cwd || processEnv.HOME || processEnv.USERPROFILE || process.cwd(),
      parser: 'codex',
      mode: permMode,
      resume: !!runtimeId,
      codexRuntimeKey: runtimeConfig?.runtimeKey || '',
      codexHomeDir: runtimeConfig?.homeDir || '',
    };
  }

  /**
   * 构建 Antigravity(agy) CLI spawn 命令参数。
   *
   * API 模式 = Gemini 原生协议：激活模板的 apiKey/apiBase 注入
   * GEMINI_API_KEY / GOOGLE_GEMINI_BASE_URL，模型须为 gemini 系列
   * （非 gemini 系模板直接返回 {error}，避免 spawn 后挂等 OAuth）。
   * modelProvider 用 --settings 内联声明，不落盘、不依赖全局
   * ~/.gemini/antigravity-cli/settings.json。
   *
   * 参数：--output-format stream-json（无 -p，prompt 走 stdin 管道，
   * 实测 agy 从 stdin 读取 prompt；-p 必须带值，不适合 cc-web 场景）
   * 权限模式：yolo→--dangerously-skip-permissions / plan→--mode plan /
   *   default→--mode accept-edits（agy 的 --mode 只有这三档语义）
   * Resume：-r <agyConversationId>
   * 不设 --print-timeout（默认 0 无限等待，与 claude/codex 一致由用户中断）
   *
   * ⚠ agy 出错也可能 exit 0（如 print-timeout 超时实测），错误判定以
   * result.status + AGY_ERROR stderr 文本为准，见 server.js handleProcessComplete。
   *
   * @param {object} session
   * @param {object} options - 含 attachments（图片附件目录通过 --add-dir 授权读取）
   */
  // agy 模板解析：agy 专属配置 config/agy.json（与 claude/codex 的 model.json 完全独立），
  // 优先级：
  //   1) 会话记录的模板名 agyTemplate（建会话时绑定的模板，改配置后旧会话行为不变；
  //      模板被删或字段不齐则失效，继续往下找）
  //   2) agy 配置的激活模板
  // 都没有 → null（new_session 拒绝创建 / spawn 报可操作错误）
  function resolveAgyTemplate(agyCfg, preferredName) {
    const templates = (agyCfg?.templates || []).filter(Boolean);
    const isUsable = (t) => /^gemini/i.test(String(t?.defaultModel || '').trim()) && t.apiKey && t.apiBase;
    if (preferredName) {
      const preferred = templates.find((t) => t.name === preferredName);
      if (preferred && isUsable(preferred)) return preferred;
    }
    if (agyCfg?.activeTemplate) {
      const active = templates.find((t) => t.name === agyCfg.activeTemplate);
      if (active && isUsable(active)) return active;
    }
    return null;
  }

  function buildAntigravitySpawnSpec(session, options = {}) {
    const agyCfg = loadAgyConfig();
    const tpl = resolveAgyTemplate(agyCfg, session.agyTemplate);
    const apiKey = (tpl && tpl.apiKey) || '';
    const apiBase = String((tpl && tpl.apiBase) || '').replace(/\/+$/, '');
    const model = String(session.model || (tpl && tpl.defaultModel) || '').trim();
    if (!tpl || !apiKey || !apiBase) {
      return { error: 'agy 需要在设置 → Antigravity API 配置中激活一个模板（defaultModel 为 gemini 系列、且填了 API Key 和 API Base）。' };
    }
    if (!/^gemini/i.test(model)) {
      return { error: `模板「${tpl.name}」的模型 ${model || '(空)'} 不是 gemini 系列，agy 无法使用。请用 /model 指定 gemini 系列模型（如 gemini-2.5-pro）。` };
    }

    const args = ['--output-format', 'stream-json'];
    const permMode = session.permissionMode || 'yolo';
    switch (permMode) {
      case 'yolo':
        args.push('--dangerously-skip-permissions');
        break;
      case 'plan':
        args.push('--mode', 'plan');
        break;
      case 'default':
      default:
        args.push('--mode', 'accept-edits');
        break;
    }
    // 图片附件位于 attachments 目录（通常在会话 cwd 外），用 --add-dir 授权 agy
    // 在 plan/accept-edits 模式下也能用原生 read_file 直接查看图片内容
    if (Array.isArray(options.attachments)) {
      const addDirs = new Set();
      for (const attachment of options.attachments) {
        if (attachment?.path && attachment.kind !== 'file') {
          addDirs.add(path.dirname(attachment.path));
        }
      }
      for (const dir of addDirs) {
        args.push('--add-dir', dir);
      }
    }
    args.push('--settings', '{"modelProvider":"gemini"}');
    const runtimeId = getRuntimeSessionId(session);
    if (runtimeId) args.push('-r', runtimeId);
    args.push('--model', model);

    const env = { ...processEnv };
    delete env.CC_WEB_PASSWORD;
    delete env.CLAUDECODE;
    delete env.CLAUDE_CODE;
    env.GEMINI_API_KEY = apiKey;
    env.GOOGLE_GEMINI_BASE_URL = apiBase;

    return {
      command: AGY_PATH,
      args,
      env,
      cwd: session.cwd || processEnv.HOME || processEnv.USERPROFILE || process.cwd(),
      parser: 'antigravity',
      mode: permMode,
      resume: !!runtimeId,
    };
  }

  function codexToolName(item) {
    switch (item?.type) {
      case 'command_execution':
        return 'CommandExecution';
      case 'mcp_tool_call':
        return 'McpToolCall';
      case 'file_change':
        return 'FileChange';
      case 'reasoning':
        return 'Reasoning';
      default:
        return item?.type || 'CodexItem';
    }
  }

  function codexToolInput(item) {
    if (!item) return null;
    if (item.type === 'command_execution') return { command: item.command || '' };
    return truncateObj(item, 500);
  }

  function codexToolMeta(item) {
    if (!item) return null;
    switch (item.type) {
      case 'command_execution':
        return {
          kind: 'command_execution',
          title: 'Shell Command',
          subtitle: item.command || '',
          exitCode: typeof item.exit_code === 'number' ? item.exit_code : null,
          status: item.status || null,
        };
      case 'mcp_tool_call':
        return {
          kind: 'mcp_tool_call',
          title: 'MCP Tool',
          subtitle: item.tool_name || item.name || item.server_name || '',
          status: item.status || null,
        };
      case 'file_change':
        return {
          kind: 'file_change',
          title: 'File Change',
          subtitle: item.path || item.file_path || '',
          status: item.status || null,
        };
      case 'reasoning':
        return {
          kind: 'reasoning',
          title: 'Reasoning',
          subtitle: typeof item.text === 'string' ? item.text.slice(0, 120) : '',
          status: item.status || null,
        };
      default:
        return {
          kind: item.type || 'codex_item',
          title: codexToolName(item),
          subtitle: '',
          status: item.status || null,
        };
    }
  }

  function codexToolResult(item) {
    if (!item) return '';
    if (typeof item.aggregated_output === 'string' && item.aggregated_output) return item.aggregated_output;
    if (typeof item.text === 'string' && item.text) return item.text;
    return JSON.stringify(truncateObj(item, 1200));
  }

  function ensureCodexToolCall(entry, item) {
    let tc = entry.toolCalls.find((t) => t.id === item.id);
    if (tc) {
      tc.name = codexToolName(item);
      tc.kind = item.type || tc.kind || null;
      tc.meta = codexToolMeta(item) || tc.meta || null;
      if (tc.input == null) tc.input = codexToolInput(item);
      return tc;
    }
    tc = {
      name: codexToolName(item),
      id: item.id,
      kind: item.type || null,
      meta: codexToolMeta(item),
      input: codexToolInput(item),
      done: false,
    };
    if (entry.toolCalls.length < MAX_TOOL_CALLS) entry.toolCalls.push(tc);
    else entry.toolCallsTruncated = true;
    wsSend(entry.ws, {
      type: 'tool_start',
      name: tc.name,
      toolUseId: item.id,
      input: tc.input,
      kind: tc.kind,
      meta: tc.meta,
    });
    return tc;
  }

  /**
   * 归一化 Claude stream-json 事件为 cc-web 统一事件。
   *
   * 映射：
   *   assistant.text → text_delta + appendFullText
   *   assistant.tool_use → tool_start
   *   assistant.tool_result → tool_end
   *   result → 累加 cost
   *   user 且 isSynthetic → system_message
   *
   * 工具调用上限 MAX_TOOL_CALLS = 200。
   * appendFullText 做 2M UTF-16 code units 截断并避免切代理对。
   *
   * @param {object} entry - activeProcesses Map 中的运行时条目
   * @param {object} event - 原始 Claude 事件
   * @param {string} sessionId
   */
  function processClaudeEvent(entry, event, sessionId) {
    if (!event || !event.type) return;

    switch (event.type) {
      case 'system': {
        if (event.session_id) {
          const session = loadSession(sessionId);
          if (session) {
            session.claudeSessionId = event.session_id;
            saveSession(session);
          }
        }
        // compact 事件透传（P1）。Claude CLI stream-json stdout 实测形态（cli 2.1.145）：
        //   { type:'system', subtype:'compact_boundary',
        //     compact_metadata:{ trigger:'manual'|'auto', pre_tokens:N, post_tokens:M, duration_ms:D },
        //     uuid, session_id }
        // 落盘 transcript jsonl 则是 camelCase compactMetadata.{preTokens,postTokens}——两种都防御式兼容。
        if (event.subtype === 'compact_boundary') {
          const meta = event.compact_metadata || event.compactMetadata || null;
          const postTokens = Number(meta?.post_tokens ?? meta?.postTokens);
          const preStr = formatTokenCount(meta?.pre_tokens ?? meta?.preTokens);
          const postStr = formatTokenCount(postTokens);
          const message = preStr && postStr
            ? `◎ 上下文已压缩（前 ${preStr} → 后 ${postStr} tokens）`
            : '◎ 上下文已压缩';
          wsSend(entry.ws, { type: 'system_message', kind: 'compact', message });
          // 压缩边界带明确的压缩后 token 数时，立即更新上下文水位并记住供 result 兜底
          if (Number.isFinite(postTokens) && postTokens > 0) {
            const roundedPost = Math.round(postTokens);
            entry.lastCompactPostTokens = roundedPost;
            const session = loadSession(sessionId);
            if (session) {
              const windowTokens = session.contextUsage?.windowTokens || resolveClaudeContextWindow();
              session.contextUsage = { contextTokens: roundedPost, windowTokens };
              saveSession(session);
              wsSend(entry.ws, {
                type: 'usage',
                sessionId,
                contextTokens: roundedPost,
                windowTokens,
              }, true);
            }
          }
        }
        break;
      }

      case 'assistant': {
        const content = event.message?.content;
        const isMainAssistant = !event.isSidechain && !event.parent_tool_use_id && !event.parentToolUseId;
        const isSyntheticOrError = event.isApiErrorMessage === true || event.message?.model === '<synthetic>';
        if (isMainAssistant && !isSyntheticOrError) {
          const assistantTokens = sumUsageTokens(event.message?.usage);
          if (assistantTokens !== null && assistantTokens > 0) {
            entry.lastClaudeContextTokens = assistantTokens;
            // 流式过程中实时推进水位（单次 API 请求快照，非累计）；若代理延迟到 message_delta 才给 usage，
            // stdout assistant 此处为 0，留待 result 时从落盘 jsonl 精确校准。
            const session = loadSession(sessionId);
            if (session) {
              const windowTokens = session.contextUsage?.windowTokens || resolveClaudeContextWindow();
              session.contextUsage = { contextTokens: assistantTokens, windowTokens };
              saveSession(session);
              wsSend(entry.ws, {
                type: 'usage',
                sessionId,
                contextTokens: assistantTokens,
                windowTokens,
              }, true);
            }
          }
        }
        if (!Array.isArray(content)) break;

        for (const block of content) {
          if (block.type === 'text' && block.text) {
            appendFullText(entry, block.text);
            wsSend(entry.ws, { type: 'text_delta', text: block.text }, true);
          } else if (block.type === 'tool_use') {
            const toolInput = sanitizeToolInput(block.name, block.input);
            const tc = { name: block.name, id: block.id, input: toolInput, done: false };
            if (entry.toolCalls.length < MAX_TOOL_CALLS) entry.toolCalls.push(tc);
            else entry.toolCallsTruncated = true;
            wsSend(entry.ws, { type: 'tool_start', name: block.name, toolUseId: block.id, input: tc.input });
          } else if (block.type === 'tool_result') {
            const resultText = typeof block.content === 'string'
              ? block.content
              : Array.isArray(block.content)
                ? block.content.map((c) => c.text || '').join('\n')
                : JSON.stringify(block.content);
            const tc = entry.toolCalls.find((t) => t.id === block.tool_use_id);
            if (tc) {
              tc.done = true;
              tc.result = resultText.slice(0, 2000);
            }
            wsSend(entry.ws, { type: 'tool_end', toolUseId: block.tool_use_id, result: resultText.slice(0, 2000) });
          }
        }

        if (event.session_id) {
          const session = loadSession(sessionId);
          if (session && !session.claudeSessionId) {
            session.claudeSessionId = event.session_id;
            saveSession(session);
          }
        }
        break;
      }

      case 'result': {
        const session = loadSession(sessionId);
        // 真实水位口径（禁止直接把多步累计的 result.usage 当上下文水位）：
        //   Claude CLI 的 result.usage 是整轮所有 API 调用之和（多轮工具调用时可达数百万，
        //   远超上下文窗口造成 >100% 虚高）。
        //   正确优先级：
        //     1) 刚发生 /compact（lastCompactPostTokens）且之后无新主线 assistant → 取 postTokens
        //     2) 原生 transcript jsonl 最后一条有效主线 assistant/compact_boundary（含代理延迟补全的 usage）
        //     3) 本轮 stdout 最后一条有效主线 assistant.message.usage
        //     4) 仅当单轮单步（num_turns <= 1 且无工具调用）时，result.usage 才等价单次请求，允许兜底
        //   windowTokens 优先级：result.modelUsage[model].contextWindow（CLI 最权威，自动识别 [1m]）
        //     → ~/.claude/settings.json → 缺省 200000。
        const usage = event.usage || null;
        if (session) {
          if (event.session_id) session.claudeSessionId = event.session_id;
          if (event.total_cost_usd) session.totalCost = (session.totalCost || 0) + event.total_cost_usd;

          const modelWindow = extractClaudeModelContextWindow(event.modelUsage, session.model);
          const windowTokens = modelWindow || resolveClaudeContextWindow();

          let contextTokens = null;
          if (typeof locateClaudeSessionJsonl === 'function' && session.claudeSessionId) {
            const jsonlPath = locateClaudeSessionJsonl(session.claudeSessionId);
            if (jsonlPath) {
              const fromJsonl = estimateClaudeContextUsage(jsonlPath);
              if (fromJsonl !== null && fromJsonl > 0) contextTokens = fromJsonl;
            }
          }
          if (contextTokens === null && Number.isFinite(entry.lastCompactPostTokens) && entry.lastCompactPostTokens > 0) {
            contextTokens = entry.lastCompactPostTokens;
          }
          if (contextTokens === null && Number.isFinite(entry.lastClaudeContextTokens) && entry.lastClaudeContextTokens > 0) {
            contextTokens = entry.lastClaudeContextTokens;
          }
          const numTurns = Number(event.num_turns);
          const isSingleRequestTurn = (!Number.isFinite(numTurns) || numTurns <= 1)
            && (!Array.isArray(entry.toolCalls) || entry.toolCalls.length === 0);
          if (contextTokens === null && usage && isSingleRequestTurn) {
            const singleSum = sumUsageTokens(usage);
            if (singleSum !== null && singleSum > 0) contextTokens = singleSum;
          }

          let updatedUsage = false;
          if (contextTokens !== null && contextTokens > 0) {
            session.contextUsage = { contextTokens, windowTokens };
            updatedUsage = true;
          } else if (modelWindow && session.contextUsage?.contextTokens > 0 && session.contextUsage.windowTokens !== modelWindow) {
            // 本轮未拿到新的正水位（例如失败或无 usage），但窗口有更新时仍同步窗口大小，绝不用 0 覆写旧水位
            session.contextUsage = { contextTokens: session.contextUsage.contextTokens, windowTokens: modelWindow };
            updatedUsage = true;
          }
          saveSession(session);
          if (updatedUsage && session.contextUsage) {
            wsSend(entry.ws, {
              type: 'usage',
              sessionId,
              contextTokens: session.contextUsage.contextTokens,
              windowTokens: session.contextUsage.windowTokens,
            }, true);
          }
        }
        entry.lastCost = event.total_cost_usd || null;
        if (entry.ws && event.total_cost_usd !== undefined) {
          wsSend(entry.ws, { type: 'cost', costUsd: session?.totalCost || 0 }, true);
        }
        break;
      }

      case 'user': {
        // CLI-injected synthetic messages (e.g. /goal evaluator's Stop hook feedback).
        // Real user messages enter via stdin and are not echoed back as stream-json user events.
        if (!event.isSynthetic) break;
        const content = event.message?.content;
        if (!Array.isArray(content)) break;
        for (const block of content) {
          if (block.type !== 'text' || !block.text) continue;
          const isGoalFeedback = /^Stop hook feedback:/.test(block.text);
          wsSend(entry.ws, {
            type: 'system_message',
            kind: isGoalFeedback ? 'goal_feedback' : 'hook_feedback',
            message: block.text,
          });
        }
        break;
      }
    }
  }

  /**
   * 归一化 Codex JSON 事件为 cc-web 统一事件。
   *
   * 映射：
   *   item.started（非 agent_message）→ ensureCodexToolCall → tool_start
   *   item.completed agent_message → text_delta
   *   item.completed 其他 → tool_end
   *   item.* compaction / context_compaction → system_message（压缩提示，不当工具调用渲染）
   *   turn.completed → usage
   *   turn.failed / error → entry.lastError
   *   "Reconnecting..." → system_message
   *
   * Codex item 类型 → 工具名映射在 codexToolName：
   *   command_execution / mcp_tool_call / file_change / reasoning
   *
   * @param {object} entry
   * @param {object} event
   * @param {string} sessionId
   */
  function processCodexEvent(entry, event, sessionId) {
    if (!event || !event.type) return;

    switch (event.type) {
      case 'thread.started': {
        if (!event.thread_id) break;
        const session = loadSession(sessionId);
        if (session) {
          setRuntimeSessionId(session, event.thread_id);
          if (entry.codexHomeDir) session.codexHomeDir = entry.codexHomeDir;
          if (entry.codexRuntimeKey) session.codexRuntimeKey = entry.codexRuntimeKey;
          saveSession(session);
        }
        break;
      }

      case 'item.started': {
        const item = event.item;
        if (!item || !item.id || item.type === 'agent_message') break;
        // Codex 压缩产物（codex cli 0.146 为 compaction / context_compaction 类型 item，
        // 不带 pre/post token 数）：不当工具调用渲染，item.completed 时统一提示（P1）
        if (item.type === 'compaction' || item.type === 'context_compaction') break;
        ensureCodexToolCall(entry, item);
        break;
      }

      case 'item.completed': {
        const item = event.item;
        if (!item || !item.id) break;
        if (item.type === 'compaction' || item.type === 'context_compaction') {
          const session = loadSession(sessionId);
          if (session && session.contextUsage) {
            session.contextUsage = null;
            saveSession(session);
          }
          wsSend(entry.ws, { type: 'usage', sessionId, contextUsage: null }, true);
          wsSend(entry.ws, { type: 'system_message', kind: 'compact', message: '◎ 上下文已压缩' });
          break;
        }
        if (item.type === 'agent_message') {
          if (item.text) {
            appendFullText(entry, item.text);
            wsSend(entry.ws, { type: 'text_delta', text: item.text }, true);
          }
          break;
        }
        const tc = ensureCodexToolCall(entry, item);
        const resultText = codexToolResult(item).slice(0, 2000);
        tc.done = true;
        tc.result = resultText;
        wsSend(entry.ws, {
          type: 'tool_end',
          toolUseId: item.id,
          result: resultText,
          kind: tc.kind,
          meta: tc.meta,
        });
        break;
      }

      case 'turn.completed': {
        // 真实水位口径（Codex 0.159 实测）：
        //   codex exec --json 的 turn.completed.usage 是本 turn 多次 API 调用的累计值
        //   （与 rollout 里的 total_token_usage 增量等价，多步工具调用时会成倍虚高）。
        //   真实水位应优先读 rollout jsonl 末尾最后一条 token_count 事件的
        //   info.last_token_usage.input_tokens 与 info.model_context_window；
        //   仅当无法定位 rollout 且本 turn 未发生工具调用（单次请求）时，才回退
        //   turn.completed.usage.input_tokens（OpenAI 口径 cached 是子集不相加）。
        //   防归零：禁止用 <= 0 覆写已有有效水位。
        const usage = event.usage || null;
        entry.lastUsage = usage;
        const session = loadSession(sessionId);
        if (session) {
          let rolloutSnapshot = null;
          if (typeof locateCodexRollout === 'function') {
            const rolloutPath = locateCodexRollout(session, entry.codexHomeDir);
            if (rolloutPath) rolloutSnapshot = estimateCodexContextUsage(rolloutPath);
          }

          let contextTokens = rolloutSnapshot?.contextTokens || null;
          const hadToolCalls = Array.isArray(entry.toolCalls)
            && entry.toolCalls.some((tc) => tc && tc.kind !== 'reasoning');
          if (contextTokens === null && usage && !hadToolCalls) {
            const rawInput = Number(usage.input_tokens);
            if (Number.isFinite(rawInput) && rawInput > 0) contextTokens = rawInput;
          }

          if (contextTokens !== null && contextTokens > 0) {
            const windowTokens = rolloutSnapshot?.windowTokens
              || (session.codexHomeDir ? readCodexSessionOrGlobalWindow(session.codexHomeDir) : resolveCodexContextWindow());
            session.contextUsage = { contextTokens, windowTokens };
            saveSession(session);
            wsSend(entry.ws, { type: 'usage', sessionId, contextTokens, windowTokens }, true);
          }
        }
        break;
      }

      case 'turn.failed': {
        const message = event.error?.message || 'Codex 任务失败';
        entry.lastError = message;
        break;
      }

      case 'error':
        if (event.message) {
          if (/^Reconnecting\.\.\./.test(event.message)) {
            wsSend(entry.ws, { type: 'system_message', message: event.message });
          } else {
            entry.lastError = event.message;
          }
        }
        break;
    }
  }

  /**
   * 归一化 Antigravity(agy) stream-json NDJSON 事件为 cc-web 统一事件。
   *
   * 实测事件形态（agy 1.5.18+）：
   *   {"event":"init","conversation_id":...,"init":{model,cwd,tools[],permission_mode}}
   *   {"event":"step_update","step_update":{conversation_id,step_index,state,step_type,...}}
   *     - step_type:"agent_response" state:ACTIVE 带 text_delta（流式增量）
   *       state:DONE 可能再带最后一个 text_delta（如 "\n"）+ usage{...}
   *     - step_type:"tool" state:ACTIVE 带 tool_info{name,parameters}
   *       state:DONE 带 tool_info{...,output}
   *     - step_type:"user_input" 忽略（cc-web 自己记录用户消息）
   *   {"event":"result","result":{conversation_id,status:"SUCCESS",response,
   *     duration_seconds,num_turns,usage(全程累计，非水位)}}
   *
   * usage 水位口径：用最后一个 agent_response DONE 的 usage（该轮
   * input_tokens 已含历史对话 ≈ 下一次请求的上下文规模）；result.usage
   * 是全程累计（实测 19272 = 9494 + 9778），只记 entry.lastUsage 不做水位。
   * windowTokens = resolveAntigravityContextWindow()（v1 常量 1M）。
   *
   * toolUseId 稳定性：同一 step_index 的 ACTIVE/DONE 用相同 id
   * `<conversation_id 前 8 位>-<step_index>`，与前端 tool_start/tool_end 配对。
   *
   * @param {object} entry
   * @param {object} event
   * @param {string} sessionId
   */
  function agyToolResult(info) {
    if (!info || typeof info !== 'object') return '';
    if (typeof info.output === 'string' && info.output.length > 0) return info.output;
    if (info.error) {
      if (typeof info.error === 'string') return `Error: ${info.error}`;
      const errType = info.error.type ? `[${info.error.type}] ` : '';
      const errMsg = info.error.message || JSON.stringify(truncateObj(info.error, 800));
      return `Error: ${errType}${errMsg}`;
    }
    return '';
  }

  function ensureAgyToolCall(entry, toolUseId, step, info) {
    let tc = entry.toolCalls.find((t) => t.id === toolUseId);
    if (tc) return tc;
    const name = step.tool_name || info.name || 'agy_tool';
    tc = {
      name,
      id: toolUseId,
      input: sanitizeToolInput(name, info.parameters || null),
      done: false,
    };
    if (entry.toolCalls.length < MAX_TOOL_CALLS) entry.toolCalls.push(tc);
    else entry.toolCallsTruncated = true;
    wsSend(entry.ws, { type: 'tool_start', name, toolUseId, input: tc.input });
    return tc;
  }

  function processAntigravityEvent(entry, event, sessionId) {
    if (!event || !event.event) return;

    switch (event.event) {
      case 'init': {
        if (event.conversation_id) {
          const session = loadSession(sessionId);
          if (session) {
            setRuntimeSessionId(session, event.conversation_id);
            saveSession(session);
          }
        }
        break;
      }

      case 'step_update': {
        const step = event.step_update || {};
        if (step.step_type === 'agent_response') {
          if (step.state === 'ACTIVE' && step.text_delta) {
            appendFullText(entry, step.text_delta);
            wsSend(entry.ws, { type: 'text_delta', text: step.text_delta }, true);
          } else if (step.state === 'DONE') {
            if (step.text_delta) {
              appendFullText(entry, step.text_delta);
              wsSend(entry.ws, { type: 'text_delta', text: step.text_delta }, true);
            }
            // v1.6.1 水位快照口径（同 processClaudeEvent 的 result 分支）：
            // input + cache_read（Gemini 并列口径），output 不计入。
            // 防归零：异常/中断时 agy 可能上报全 0 usage，禁止用 0 覆写已有有效水位。
            if (step.usage) {
              const contextTokens = (step.usage.input_tokens || 0)
                + (step.usage.cache_read_tokens || 0);
              if (contextTokens > 0) {
                const session = loadSession(sessionId);
                if (session) {
                  const windowTokens = resolveAntigravityContextWindow(session.model);
                  session.contextUsage = { contextTokens, windowTokens };
                  saveSession(session);
                  wsSend(entry.ws, { type: 'usage', sessionId, contextTokens, windowTokens }, true);
                }
              }
              entry.lastUsage = step.usage;
            }
          }
        } else if (step.step_type === 'checkpoint') {
          // agy 原生 /compact（或自动上下文压缩）产生 checkpoint step，透传为 compact 系统提示；
          // checkpoint 不携带压缩后 token 数，清除旧高水位快照避免右上角继续停留压缩前的红色数值。
          if (step.state === 'DONE') {
            const session = loadSession(sessionId);
            if (session && session.contextUsage) {
              session.contextUsage = null;
              saveSession(session);
            }
            wsSend(entry.ws, { type: 'usage', sessionId, contextUsage: null }, true);
            wsSend(entry.ws, { type: 'system_message', kind: 'compact', message: '◎ 上下文已压缩' });
          }
        } else if (step.step_type === 'tool') {
          const info = step.tool_info || {};
          const toolUseId = `${String(step.conversation_id || 'agy').slice(0, 8)}-${step.step_index}`;
          if (step.state === 'ACTIVE') {
            ensureAgyToolCall(entry, toolUseId, step, info);
          } else if (step.state === 'DONE') {
            // 兼容无前置 ACTIVE 直接发 DONE 的短工具调用：先补建并推 tool_start 再收尾
            const tc = ensureAgyToolCall(entry, toolUseId, step, info);
            const rawResult = agyToolResult(info);
            const resultText = rawResult.slice(0, 2000);
            tc.done = true;
            if (resultText) tc.result = resultText;
            wsSend(entry.ws, { type: 'tool_end', toolUseId, result: resultText });
          }
        }
        break;
      }

      case 'result': {
        const res = event.result || {};
        const session = loadSession(sessionId);
        if (session) {
          if (res.conversation_id) setRuntimeSessionId(session, res.conversation_id);
          // result.usage 是全程累计，不更新 contextUsage 水位（见函数头注释）
          saveSession(session);
        }
        if (res.usage) entry.lastUsage = res.usage;
        if (res.status === 'SUCCESS') {
          // 显式标记正常完成，避免 /compact 等无回复文本但 stderr 带 warning 的场景被兜底误判为报错
          entry.agyResultSuccess = true;
          // 若全程未收到流式 text_delta（如短响应或命令直接出结果），用 result.response 兜底补推
          if (!entry.fullText && typeof res.response === 'string' && res.response.trim()) {
            appendFullText(entry, res.response);
            wsSend(entry.ws, { type: 'text_delta', text: res.response }, true);
          }
        } else if (res.status) {
          entry.lastError = (typeof res.error === 'string' && res.error)
            || (typeof res.response === 'string' && res.response)
            || `agy 任务状态 ${res.status}`;
        }
        break;
      }
    }
  }

  /**
   * 按 entry.agent 分派到 processClaudeEvent / processCodexEvent / processAntigravityEvent。
   *
   * @param {object} entry
   * @param {object} event
   * @param {string} sessionId
   */
  function processRuntimeEvent(entry, event, sessionId) {
    if (entry.agent === 'codex') processCodexEvent(entry, event, sessionId);
    else if (entry.agent === 'agy') processAntigravityEvent(entry, event, sessionId);
    else processClaudeEvent(entry, event, sessionId);
  }

  return {
    buildClaudeSpawnSpec,
    buildCodexSpawnSpec,
    buildAntigravitySpawnSpec,
    resolveAgyTemplate,
    processClaudeEvent,
    processCodexEvent,
    processAntigravityEvent,
    processRuntimeEvent,
  };
}

module.exports = { createAgentRuntime };
