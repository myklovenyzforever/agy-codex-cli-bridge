// Shared by the Hub and panel. Actions describe protocol events; targets are plain text.
const ACTION_LABELS = new Map(Object.entries({
  execute: '执行命令', read: '读取文件', search: '搜索代码', listFiles: '列出文件',
  edit: '修改文件', callTool: '调用工具', searchWeb: '搜索网页',
  connect: '连接本机 Codex 服务', createThread: '创建线程', resumeThread: '恢复线程', startTurn: '本轮已开始',
  updatePlan: '已更新执行计划', steer: '追加纠偏指令', cancel: '已请求中止任务',
  denyCommand: '已拒绝执行命令审批', denyFile: '已拒绝变更文件审批',
  message: 'Codex 说明', reason: '思考',
}));

export function formatStepLabel(step) {
  const verb = ACTION_LABELS.get(step?.action);
  if (!verb) return String(step?.label || '');
  return step.target ? `${verb} · ${step.target}` : verb;
}

export function commandStep(item) {
  const actions = Array.isArray(item.commandActions) ? item.commandActions : Array.isArray(item.parsedCmd) ? item.parsedCmd : [];
  const command = String(item.command || actions.map((a) => a.cmd || a.command).filter(Boolean).join(' && '));
  const parsed = actions.length === 1 && actions[0];
  const action = ['read', 'search', 'listFiles'].includes(parsed?.type) ? parsed.type : 'execute';
  const target = (action === 'read' || action === 'listFiles') ? parsed.path || parsed.name
    : action === 'search' ? parsed.query || parsed.path : command.split(/\r?\n/, 1)[0];
  return { kind: 'command', action, target: String(target || '').trim().slice(0, 180), command };
}

export function largeFileInstructions(platform) {
  const windows = platform === 'win32';
  return [
    `You are running inside AGY-Codex-Bridge on ${windows ? 'Windows' : platform === 'darwin' ? 'macOS' : 'Linux/Unix'}.`,
    'For files larger than 300 lines or 30 KB, locate the relevant symbols with `rg -n` and read 200–300 line slices.',
    windows
      ? 'Use PowerShell `Get-Content -Encoding UTF8 -LiteralPath "<file>" | Select-Object -Skip <startMinus1> -First <count>` or a short `node -e` slice.'
      : 'Use `sed -n \'100,299p\' "<file>"` or a short `node -e` slice. Adjust the line numbers to the section you need.',
    'Quote paths containing spaces or shell metacharacters.',
    'Unless the user requests another language, write concise Simplified Chinese progress updates and final summaries.',
  ].join('\n');
}

export function extractReasoningSummary(item, bufferedText) {
  const parts = [];
  if (Array.isArray(item?.summary)) {
    for (const entry of item.summary) {
      if (typeof entry === 'string' && entry.trim()) parts.push(entry.trim());
      else if (entry?.text && String(entry.text).trim()) parts.push(String(entry.text).trim());
    }
  } else if (typeof item?.summary === 'string' && item.summary.trim()) {
    parts.push(item.summary.trim());
  }
  if (Array.isArray(item?.content)) {
    for (const c of item.content) {
      if (typeof c === 'string' && c.trim()) parts.push(c.trim());
      else if (c?.text && String(c.text).trim()) parts.push(String(c.text).trim());
    }
  }
  const text = parts.join('\n').trim() || String(bufferedText || '').trim();
  return text;
}
