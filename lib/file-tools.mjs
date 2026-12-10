/**
 * @fileoverview Large-file safe inspection, line-range slicing, and outline helpers for Windows & cross-drive files.
 */

import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { extname, isAbsolute, resolve, win32 } from 'node:path';
import { normalizeWindowsPath } from './paths.mjs';

const DEFAULT_SLICE_LINES = 250;
const MAX_SLICE_LINES = 500;
const MAX_SLICE_BYTES = 48 * 1024;
const PREVIEW_MAX_BYTES = 3200;

const CHUNK_BYTES = 256 * 1024;
const MAX_LINE_CHARS = 2400;

function sampleEncodingBytes(fd, size) {
  // Equal, even-aligned samples preserve UTF-16 byte lanes. The first newline
  // or ASCII text in an unmarked file may appear far beyond its opening line.
  const width = 8192;
  const positions = size <= width * 3 ? [0] : [0, Math.floor(size / 4) * 2, Math.floor((size - width) / 2) * 2];
  const length = positions.length === 1 ? size : width;
  const sample = Buffer.allocUnsafe(length * positions.length);
  let used = 0;
  for (const position of positions) used += readSync(fd, sample, used, length, position);
  return sample.subarray(0, used);
}

function detectEncoding(head, size, hint) {
  if (head[0] === 0xff && head[1] === 0xfe) return 'utf-16le';
  if (head[0] === 0xfe && head[1] === 0xff) return 'utf-16be';
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return 'utf-8-bom';

  // Some byte streams are valid text in all three encodings. A BOM is authoritative;
  // a caller that knows the source encoding can disambiguate an unmarked file.
  if (hint != null) {
    if (!['utf-8', 'utf-16le', 'utf-16be'].includes(hint)) throw new Error('Unsupported text encoding');
    return hint;
  }

  // BOM-less UTF-16 commonly has ASCII (including CR/LF) in one byte lane.
  // Ignore pairs of NULs so zero-filled binary files are not mistaken for text.
  const ascii = [0, 0];
  const breaks = [0, 0];
  let nulCount = 0;
  let controls = 0;
  for (let i = 0; i < head.length; i++) {
    const byte = head[i];
    if (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13) controls++;
    if (byte === 0 && (i ^ 1) < head.length) {
      nulCount++;
      const other = head[i ^ 1];
      if (other === 10 || other === 13) breaks[i % 2]++;
      if ((other >= 32 && other <= 126) || other === 9 || other === 10 || other === 13) ascii[i % 2]++;
    }
  }
  const lane = ascii[1] > ascii[0] ? 1 : 0;
  if (size % 2 === 0 && ascii[lane] > ascii[1 - lane] * 2
      && (ascii[lane] >= controls * 0.7 || (breaks[lane] && !breaks[1 - lane] && ascii[lane] >= nulCount / 2))) {
    return lane === 1 ? 'utf-16le' : 'utf-16be';
  }
  return controls > 4 ? 'binary' : 'utf-8';
}

function* decodedChunks(path, encoding) {
  const decoder = new TextDecoder(encoding === 'utf-8-bom' ? 'utf-8' : encoding);
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  const fd = openSync(path, 'r');
  try {
    let n;
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) {
      yield decoder.decode(buf.subarray(0, n), { stream: true });
    }
    const tail = decoder.decode();
    if (tail) yield tail;
  } finally {
    closeSync(fd);
  }
}

export function inspectFileMeta(rawPath, { encoding: hint } = {}) {
  const path = normalizeWindowsPath(rawPath);
  if (!path || !existsSync(path)) throw new Error(`File not found: ${rawPath}`);
  const st = statSync(path);
  if (!st.isFile()) throw new Error(`Not a regular file: ${path}`);
  const fd = openSync(path, 'r');
  let encoding;
  try {
    encoding = detectEncoding(sampleEncodingBytes(fd, st.size), st.size, hint);
  } finally {
    closeSync(fd);
  }
  const isBinary = encoding === 'binary';
  let totalLines = 0;
  if (!isBinary && st.size) {
    totalLines = 1;
    for (const chunk of decodedChunks(path, encoding)) {
      for (let i = chunk.indexOf('\n'); i !== -1; i = chunk.indexOf('\n', i + 1)) totalLines++;
    }
  }
  return { path, sizeBytes: st.size, isBinary, totalLines, encoding, ext: extname(path).toLowerCase() };
}

function* lineRange(meta, start, end) {
  let line = 1;
  let prefix = '';
  let length = 0;
  const finish = (newline) => {
    if (newline && length === prefix.length && prefix.endsWith('\r')) prefix = prefix.slice(0, -1);
    if (prefix.length <= MAX_LINE_CHARS) return prefix;
    let cut = MAX_LINE_CHARS;
    if (/[\uD800-\uDBFF]/.test(prefix[cut - 1])) cut--;
    return prefix.slice(0, cut) + ' ...[line truncated]';
  };
  for (const chunk of decodedChunks(meta.path, meta.encoding)) {
    let pos = 0;
    while (pos < chunk.length) {
      const lf = chunk.indexOf('\n', pos);
      const stop = lf < 0 ? chunk.length : lf;
      if (line >= start) {
        // One extra code unit distinguishes a truncated line from a trailing CR.
        const take = Math.min(stop - pos, MAX_LINE_CHARS + 1 - prefix.length);
        if (take) prefix += chunk.slice(pos, pos + take);
        length += stop - pos;
        if (line === end && length > MAX_LINE_CHARS + 1) {
          yield finish(false);
          return;
        }
      }
      if (lf < 0) break;
      if (line >= start) yield finish(true);
      if (++line > end) return;
      prefix = '';
      length = 0;
      pos = lf + 1;
    }
  }
  if (line >= start && line <= meta.totalLines) yield finish(false);
}

export function readFileSlice(rawPath, options) {
  return sliceWithMeta(inspectFileMeta(rawPath, options), options);
}

function sliceWithMeta(meta, { startLine = 1, endLine = null, maxBytes = MAX_SLICE_BYTES } = {}) {
  if (meta.isBinary) throw new Error(`Binary file cannot be read as text slice: ${meta.path}`);
  const start = Math.max(1, Math.floor(Number(startLine) || 1));
  const requestedEnd = endLine != null && Number.isFinite(Number(endLine))
    ? Math.max(start, Math.floor(Number(endLine))) : start + DEFAULT_SLICE_LINES - 1;
  const end = Math.min(requestedEnd, start + MAX_SLICE_LINES - 1, meta.totalLines);
  const numbered = [];
  let outBytes = 0;
  let actualEndLine = start - 1;
  let truncatedByBytes = false;
  if (start <= end) {
    for (const line of lineRange(meta, start, end)) {
      const label = `${actualEndLine + 1}: `;
      const formatted = label + line;
      const bytes = Buffer.byteLength(formatted) + (numbered.length ? 1 : 0);
      if (outBytes + bytes > maxBytes) {
        truncatedByBytes = true;
        if (!numbered.length && maxBytes >= label.length) {
          const encoded = Buffer.from(formatted);
          let endByte = Math.floor(maxBytes);
          while ((encoded[endByte] & 0xc0) === 0x80) endByte--;
          numbered.push(encoded.toString('utf8', 0, endByte));
          actualEndLine++;
        }
        break;
      }
      numbered.push(formatted);
      outBytes += bytes;
      actualEndLine++;
    }
  }
  return { ...meta, startLine: start, endLine: actualEndLine, truncatedByBytes,
    hasMore: actualEndLine < meta.totalLines, content: numbered.join('\n') };
}

/**
 * Prepare concise structured context blocks for file references attached to codex_run.
 */
export function buildFileRefContext(fileRefs = [], baseDir = process.cwd()) {
  if (!Array.isArray(fileRefs) || fileRefs.length === 0) {
    return { contextBlock: '', inspectedFiles: [] };
  }

  const sections = [];
  const inspectedFiles = [];
  const metadata = new Map();

  for (const ref of fileRefs.slice(0, 12)) {
    const rawPath = typeof ref === 'string' ? ref : ref?.path;
    if (!rawPath) continue;
    try {
      const path = rawPath.trim();
      let filePath = resolve(baseDir, path);
      if (process.platform !== 'win32' && !isAbsolute(path) && !existsSync(filePath)) {
        if (win32.isAbsolute(path)) throw new Error('Windows absolute path is unavailable on this host');
        filePath = resolve(baseDir, path.replaceAll('\\', '/'));
      }
      const encoding = typeof ref === 'object' ? ref.encoding : undefined;
      const key = JSON.stringify([filePath, encoding]);
      if (!metadata.has(key)) metadata.set(key, inspectFileMeta(filePath, { encoding }));
      const meta = metadata.get(key);
      inspectedFiles.push(meta);
      if (meta.isBinary) {
        sections.push(`- File: \`${meta.path}\` (${meta.sizeBytes} bytes, binary — inspect via specialized tool if needed)`);
        continue;
      }

      const explicitStart = typeof ref === 'object' ? ref?.startLine : null;
      const explicitEnd = typeof ref === 'object' ? ref?.endLine : null;
      const focus = typeof ref === 'object' ? String(ref?.focus || '').trim() : '';

      if (explicitStart != null || explicitEnd != null) {
        const slice = sliceWithMeta(meta, {
          startLine: explicitStart || 1,
          endLine: explicitEnd || (explicitStart ? Number(explicitStart) + 249 : 250),
          maxBytes: 24 * 1024,
        });
        sections.push(
          `### Attached Slice: \`${meta.path}\` (total ${meta.totalLines} lines, ${meta.sizeBytes} bytes, showing L${slice.startLine}-L${slice.endLine})${focus ? `\nFocus: ${focus}` : ''}\n\`\`\`\n${slice.content}\n\`\`\``
        );
      } else if (meta.totalLines <= 120 && meta.sizeBytes <= 12 * 1024) {
        const slice = sliceWithMeta(meta, { startLine: 1, endLine: meta.totalLines, maxBytes: 14 * 1024 });
        sections.push(
          `### Attached File: \`${meta.path}\` (${meta.totalLines} lines, ${meta.sizeBytes} bytes)${focus ? `\nFocus: ${focus}` : ''}\n\`\`\`\n${slice.content}\n\`\`\``
        );
      } else {
        const head = sliceWithMeta(meta, { startLine: 1, endLine: 40, maxBytes: PREVIEW_MAX_BYTES });
        sections.push(
          `### Large File Reference: \`${meta.path}\` (${meta.totalLines} lines, ${meta.sizeBytes} bytes, encoding=${meta.encoding})${focus ? `\nFocus: ${focus}` : ''}\n` +
            `Do NOT dump the whole file at once. Read in 200-300 line slices or search with \`rg -n\` first. Preview L1-L${head.endLine}:\n\`\`\`\n${head.content}\n\`\`\``
        );
      }
    } catch (err) {
      sections.push(`- File reference \`${rawPath}\` (base directory: \`${baseDir}\`) error: ${err.message}`);
    }
  }

  return {
    contextBlock: sections.length > 0 ? `\n\n## Referenced Files\n${sections.join('\n\n')}` : '',
    inspectedFiles,
  };
}
