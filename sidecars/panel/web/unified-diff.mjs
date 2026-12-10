// Git may C-quote UTF-8 pathnames even in an otherwise plain unified diff.
function diffPath(raw) {
  if (!raw) return '';
  let path = raw.replace(/\t.*$/, '');
  if (path.startsWith('"') && path.endsWith('"')) {
    path = path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\([abtnvfr"\\])/g, (match, escape) => {
      if (escape) return ({ a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' })[escape] ?? escape;
      const bytes = match.replace(/\\([0-7]{3})/g, (_, oct) => '%' + parseInt(oct, 8).toString(16).padStart(2, '0'));
      try { return decodeURIComponent(bytes); } catch { return match; }
    });
  }
  return path;
}

export function splitUnifiedDiff(diff) {
  if (!diff) return [];
  const lines = diff.replace(/\r\n?/g, '\n').split('\n');
  const files = [];
  let file;
  let oldLeft = 0, newLeft = 0;
  function begin(header, src = '', dst = '') {
    file = { name: dst || src || '变更详情', from: src, status: 'M', header, lines: [], firstHunk: -1, added: 0, removed: 0 };
    oldLeft = newLeft = 0;
    files.push(file);
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git ("(?:\\.|[^"\\])*"|a\/.+?) ("(?:\\.|[^"\\])*"|b\/.+)$/.exec(line);
      begin(line, diffPath(m?.[1]).replace(/^a\//, ''), diffPath(m?.[2]).replace(/^b\//, ''));
      continue;
    }
    const inHunk = oldLeft > 0 || newLeft > 0;
    const pair = !inHunk && line.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ');
    if (!file || (pair && file.firstHunk >= 0)) begin('');
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      if (file.firstHunk < 0) file.firstHunk = file.lines.length;
      oldLeft = Number(hunk[1] ?? 1);
      newLeft = Number(hunk[2] ?? 1);
    } else if (inHunk) {
      if (line.startsWith('+')) { file.added++; newLeft--; }
      else if (line.startsWith('-')) { file.removed++; oldLeft--; }
      else if (line.startsWith(' ')) { oldLeft--; newLeft--; }
    } else if (pair) {
      const from = diffPath(line.slice(4));
      const to = diffPath(lines[i + 1].slice(4));
      if (from === '/dev/null') file.status = 'A';
      if (to === '/dev/null') file.status = 'D';
      file.name = (to === '/dev/null' ? from.replace(/^a\//, '') : to.replace(/^b\//, ''));
    } else if (/^new file mode /.test(line)) file.status = 'A';
    else if (/^deleted file mode /.test(line)) file.status = 'D';
    else if (line.startsWith('rename from ')) { file.status = 'R'; file.from = diffPath(line.slice(12)); }
    else if (line.startsWith('rename to ')) { file.status = 'R'; file.name = diffPath(line.slice(10)); }
    file.lines.push(line);
  }
  // Repeated fileChange items can carry several hunks (or full patches) for a single file.
  const grouped = new Map();
  for (const part of files) {
    const previous = grouped.get(part.name);
    if (!previous) { grouped.set(part.name, part); continue; }
    if (part.header) previous.lines.push(part.header);
    if (previous.firstHunk < 0 && part.firstHunk >= 0) previous.firstHunk = previous.lines.length + part.firstHunk;
    for (const line of part.lines) previous.lines.push(line);
    previous.added += part.added;
    previous.removed += part.removed;
    if (part.status !== 'M') { previous.status = part.status; previous.from = part.from; }
  }
  return [...grouped.values()];
}
