export function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function fmtDur(ms) {
  const s = Math.max(0, Number(ms || 0) / 1000);
  if (s < 60) return `${s.toFixed(1)}s`;
  const totalMin = Math.floor(s / 60);
  if (totalMin < 60) return `${totalMin}m ${Math.round(s % 60)}s`;
  const h = Math.floor(totalMin / 60);
  return `${h}h ${totalMin % 60}m`;
}

const PHASE_ZH = {
  running: '执行中',
  starting: '准备中',
  connecting: '连接服务中',
  starting_thread: '创建会话中',
  resuming_thread: '恢复会话中',
  running_turn: '启动任务中',
  thinking: '思考推理中',
  running_command: '运行命令中',
  running_tool: '调用工具中',
  editing_files: '修改文件中',
  responding: '生成回复中',
  completed: '已完成',
  cancelled: '已中止',
  failed: '已失败',
  interrupted: '已中断',
};

export function phaseZh(phase) {
  return PHASE_ZH[phase] || phase || '准备中';
}

export function formatClock(value, timeOnly = false) {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const now = new Date(Date.now());
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
  return timeOnly || sameDay ? time : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${time}`;
}

export function formatRelativeTime(value) {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const diff = Math.max(0, Date.now() - ms);
  const sec = Math.floor(diff / 1000);
  if (sec < 10) return '刚刚';
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  return `${Math.floor(hr / 24)} 天前`;
}

export function formatTps(tps) {
  return `${tps.toFixed(1)} tok/s`;
}

export function deriveJobSpeed(job) {
  const speed = job.speed;
  const valid = (n) => Number.isFinite(n) && n > 0;
  const avg = valid(speed?.avgTps) ? speed.avgTps : null;
  const peak = valid(speed?.peakTps) ? speed.peakTps : null;
  const turnTokens = job.tokenUsageScopes?.turnDelta?.outputTokens;
  const firstResponse = speed?.ttftMs != null ? `首响 ${fmtDur(speed.ttftMs)}` : '';
  const title = [
    turnTokens > speed?.outputTokens ? `测速覆盖 ${speed.outputTokens} / ${turnTokens} tok`
      : speed?.outputTokens > 0 ? `输出 ${speed.outputTokens} tok` : '',
    speed?.llmDurationMs > 0 ? `推理耗时 ${fmtDur(speed.llmDurationMs)}` : '',
    firstResponse,
  ].filter(Boolean).join(' · ');

  if (job.status === 'running') {
    // Match the capsule, including during a transition from a tool to streaming.
    const streaming = valid(speed?.streamTps);
    const current = valid(speed?.currentTps);
    const tps = streaming ? speed.streamTps : current ? speed.currentTps : avg;
    const label = streaming ? (speed.estimated ? '实时估算' : '实时') : current ? '上轮实测' : '均速';
    if (!streaming && ['running_command', 'running_tool', 'editing_files'].includes(job.phase)) {
      const waiting = job.phase === 'running_command' ? '命令执行中' : '工具执行中';
      return tps ? { tps, sub: `${label} · ${waiting}`, title } : { text: waiting, title };
    }
    if (!tps) return { text: '测速中…', sub: '等待首轮推理返回', title };
    const stats = speed.samples > 1 && avg && peak && (streaming || current)
      ? `均速 ${avg.toFixed(1)} · 峰值 ${peak.toFixed(1)}`
      : firstResponse;
    return { tps, sub: [label, stats].filter(Boolean).join(' · '), title, estimated: streaming && speed.estimated };
  }

  if (avg && speed.samples > 0) {
    return { tps: avg, sub: peak ? `均速 · 峰值 ${formatTps(peak)}` : '均速', title };
  }

  // Never turn a rejected timing sample back into a rate using the final tool's timestamp.
  if (speed?.samples === 0) return null;
  const scopes = job.tokenUsageScopes;
  const outputTokens = Number((scopes ? scopes.turnDelta : job.tokenUsage)?.outputTokens);
  if (!Number.isFinite(outputTokens) || outputTokens <= 0) return null;
  const finishedMs = Date.parse(job.finishedAt);
  let lastToolMs = -Infinity;
  if (!scopes && Number.isFinite(finishedMs) && Array.isArray(job.steps)) {
    const toolKinds = new Set(['command', 'file', 'tool', 'commandExecution', 'fileChange', 'mcpToolCall', 'webSearch']);
    for (const step of job.steps) {
      if (step?.status === 'running' || !toolKinds.has(step?.kind)) continue;
      const ms = Date.parse(step.ts);
      if (ms <= finishedMs && ms > lastToolMs) lastToolMs = ms;
    }
  }
  const tailMs = finishedMs - lastToolMs;
  if (Number.isFinite(tailMs) && tailMs >= 500) {
    return {
      tps: outputTokens * 1000 / tailMs, estimated: true,
      sub: `末段估算 · ${outputTokens} tok`,
      title: '按最后一个工具步骤至任务完成的耗时估算',
    };
  }
  if (Number.isFinite(job.durationMs) && job.durationMs >= 500) {
    return { tps: outputTokens * 1000 / job.durationMs, estimated: true, sub: `平均产出估算 · ${outputTokens} tok` };
  }
  return null;
}

function renderInlineMarkdown(text) {
  const codeSpans = [];
  let html = esc(text).replace(/`([^`\n]+)`/g, (_match, code) => {
    codeSpans.push(`<code>${code}</code>`);
    return `\u0000MDCODE${codeSpans.length - 1}\u0000`;
  });
  html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  return html.replace(/\u0000MDCODE(\d+)\u0000/g, (_match, index) => codeSpans[Number(index)] || '');
}

export function looksLikeMarkdown(text) {
  return /(^|\n)\s{0,3}(#{1,4}\s+|[-*+]\s+|\d+\.\s+|```)/
    .test(text) || /\*\*[^*\n]+\*\*/.test(text) || /`[^`\n]+`/.test(text);
}

export function renderMarkdown(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  const isBlockStart = (line) => /^\s{0,3}(#{1,4}\s+|[-*+]\s+|\d+\.\s+|```)/.test(line);
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = line.match(/^\s*```([\w+-]*)\s*$/);
    if (fence) {
      const language = fence[1] || 'code';
      const code = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i++]);
      if (i < lines.length) i++;
      const raw = code.join('\n');
      out.push(`
        <div class="md-code-block">
          <div class="md-code-head">
            <span>${esc(language)}</span>
            <button type="button" class="btn md-copy-code" data-copy-code="${esc(JSON.stringify(raw))}">复制代码</button>
          </div>
          <pre class="md-code"><code>${esc(raw)}</code></pre>
        </div>`);
      continue;
    }
    const heading = line.match(/^\s{0,3}(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${renderInlineMarkdown(heading[2])}</h${level}>`);
      i++;
      continue;
    }
    const listItem = line.match(/^\s*([-*+]|\d+\.)\s+(.+)$/);
    if (listItem) {
      const ordered = /^\d+\./.test(listItem[1]);
      const tag = ordered ? 'ol' : 'ul';
      const items = [];
      while (i < lines.length) {
        const match = lines[i].match(/^\s*([-*+]|\d+\.)\s+(.+)$/);
        if (!match || /^\d+\./.test(match[1]) !== ordered) break;
        items.push(`<li>${renderInlineMarkdown(match[2])}</li>`);
        i++;
      }
      out.push(`<${tag}>${items.join('')}</${tag}>`);
      continue;
    }
    const paragraph = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) paragraph.push(lines[i++]);
    out.push(`<p>${paragraph.map(renderInlineMarkdown).join('<br>')}</p>`);
  }
  return out.join('\n');
}

export function renderUsage(job) {
  const scopes = job.tokenUsageScopes;
  const entries = scopes ? [['本轮增量', scopes.turnDelta], ['当步', scopes.step], ['线程累计', scopes.threadTotal]]
    : [['旧记录 · 用量范围未知', job.tokenUsage]];
  return entries.filter(([, usage]) => usage).map(([label, usage]) => {
    const { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens } = usage;
    const percent = inputTokens > 0 && Number.isFinite(cachedInputTokens)
      ? Math.min(100, Math.max(0, cachedInputTokens * 100 / inputTokens)).toFixed(1).replace(/\.0$/, '') + '%' : '暂无';
    return `<div>${label} · Tokens: 输入 ${esc(inputTokens ?? '暂无')}
      <span title="缓存命中 ${esc(cachedInputTokens ?? '暂无')} / ${esc(inputTokens ?? '暂无')}">(缓存 ${percent})</span>
      / 输出 ${esc(outputTokens ?? '暂无')} (思考 ${esc(reasoningOutputTokens ?? '暂无')})</div>`;
  }).join('');
}

export function statusClass(status) {
  return ({ running: 'run', completed: 'ok', failed: 'fail' })[status] || 'neutral';
}

export function renderJobPlanHtml(job) {
  const raw = job?.plan;
  const steps = Array.isArray(raw) ? raw : Array.isArray(raw?.steps) ? raw.steps : Array.isArray(raw?.items) ? raw.items : [];
  if (!steps.length) return '';
  const items = steps.map((step, index) => {
    const text = typeof step === 'string' ? step : step?.text || step?.label || step?.title || step?.step || `步骤 ${index + 1}`;
    const status = String(typeof step === 'object' ? step?.status || step?.state || '' : '').toLowerCase();
    const done = ['done', 'completed', 'complete', 'finished', 'success'].includes(status);
    const current = ['in_progress', 'in-progress', 'running', 'active', 'current'].includes(status);
    return `<li class="plan-step ${done ? 'is-done' : current ? 'is-current' : ''}"><span class="plan-mark" role="img" aria-label="${done ? '已完成' : current ? '进行中' : '待执行'}">${done ? '✓' : current ? '●' : '○'}</span><span>${esc(text)}</span></li>`;
  }).join('');
  return `<div class="job-plan"><div class="job-plan-title">执行计划</div><ol class="plan-list">${items}</ol></div>`;
}
