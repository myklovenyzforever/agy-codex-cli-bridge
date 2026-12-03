/**
 * @fileoverview Large-file safe inspection, line-range slicing, and outline helpers for Windows & cross-drive files.
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { normalizeWindowsPath } from './paths.mjs';

const DEFAULT_SLICE_LINES = 250;
const MAX_SLICE_LINES = 500;
const MAX_SLICE_BYTES = 48 * 1024;
const PREVIEW_MAX_CHARS = 3200;

function decodeBuffer(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: buf.subarray(2).toString('utf16le'), encoding: 'utf-16le' };
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString('utf8'), encoding: 'utf-8-bom' };
  }
  return { text: buf.toString('utf8'), encoding: 'utf-8' };
}

function isLikelyBinary(buf) {
  const sampleLen = Math.min(buf.length, 4096);
  if (sampleLen === 0) return false;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return false;
  let nulCount = 0;
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) nulCount++;
  }
  return nulCount > 4;
}

/**
 * Count lines and detect basic metadata without loading massive files entirely into V8 strings if huge.
 */
export function inspectFileMeta(rawPath) {
  const filePath = normalizeWindowsPath(rawPath);
  if (!filePath || !existsSync(filePath)) {
    throw new Error(`File not found: ${rawPath}`);
  }
  const st = statSync(filePath);
  if (!st.isFile()) {
    throw new Error(`Not a regular file: ${filePath}`);
  }

  const headFd = openSync(filePath, 'r');
  let headBuf;
  try {
    const sampleSize = Math.min(st.size, 8192);
    headBuf = Buffer.alloc(sampleSize);
    if (sampleSize > 0) readSync(headFd, headBuf, 0, sampleSize, 0);
  } finally {
    closeSync(headFd);
  }

  if (isLikelyBinary(headBuf)) {
    return {
      path: filePath,
      sizeBytes: st.size,
      isBinary: true,
      totalLines: 0,
      encoding: 'binary',
      ext: extname(filePath).toLowerCase(),
    };
  }

  let totalLines = st.size === 0 ? 0 : 1;
  const chunkBuf = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(filePath, 'r');
  try {
    let pos = 0;
    while (pos < st.size) {
      const n = readSync(fd, chunkBuf, 0, chunkBuf.length, pos);
      if (n <= 0) break;
      for (let i = 0; i < n; i++) {
        if (chunkBuf[i] === 0x0a) totalLines++;
      }
      pos += n;
    }
  } finally {
    closeSync(fd);
  }

  const { encoding } = decodeBuffer(headBuf);
  return {
    path: filePath,
    sizeBytes: st.size,
    isBinary: false,
    totalLines,
    encoding,
    ext: extname(filePath).toLowerCase(),
  };
}

/**
 * Read a safe, numbered line slice from any size text file without overflowing tool/MCP buffers.
 */
export function readFileSlice(rawPath, { startLine = 1, endLine = null, maxBytes = MAX_SLICE_BYTES } = {}) {
  const meta = inspectFileMeta(rawPath);
  if (meta.isBinary) {
    throw new Error(`Binary file cannot be read as text slice: ${meta.path}`);
  }
  const start = Math.max(1, Math.floor(Number(startLine) || 1));
  const requestedEnd =
    endLine != null && Number.isFinite(Number(endLine))
      ? Math.max(start, Math.floor(Number(endLine)))
      : start + DEFAULT_SLICE_LINES - 1;
  const clampedEnd = Math.min(requestedEnd, start + MAX_SLICE_LINES - 1, Math.max(start, meta.totalLines || start));

  // For files <= 16 MiB we can split decoded lines directly; for >16 MiB we stream newline offsets.
  let selectedLines = [];
  if (meta.sizeBytes <= 16 * 1024 * 1024) {
    const raw = readFileSync(meta.path);
    const { text } = decodeBuffer(raw);
    const lines = text.split(/\r?\n/);
    const actualEnd = Math.min(clampedEnd, lines.length);
    selectedLines = lines.slice(start - 1, actualEnd);
  } else {
    selectedLines = readLargeUtf8LineRange(meta.path, start, clampedEnd);
  }

  const numbered = [];
  let outBytes = 0;
  let actualEndLine = start - 1;
  let truncatedByBytes = false;

  for (let i = 0; i < selectedLines.length; i++) {
    const lineNo = start + i;
    const rawLine = selectedLines[i] ?? '';
    const lineStr = rawLine.length > 2400 ? rawLine.slice(0, 2400) + ' ...[line truncated]' : rawLine;
    const formatted = `${lineNo}: ${lineStr}`;
    const lineBytes = Buffer.byteLength(formatted, 'utf8') + 1;
    if (outBytes + lineBytes > maxBytes && numbered.length > 0) {
      truncatedByBytes = true;
      break;
    }
    numbered.push(formatted);
    outBytes += lineBytes;
    actualEndLine = lineNo;
  }

  return {
    ...meta,
    startLine: start,
    endLine: actualEndLine,
    truncatedByBytes,
    hasMore: actualEndLine < meta.totalLines,
    content: numbered.join('\n'),
  };
}

function readLargeUtf8LineRange(filePath, startLine, endLine) {
  const fd = openSync(filePath, 'r');
  const bufSize = 256 * 1024;
  const buf = Buffer.allocUnsafe(bufSize);
  const collected = [];
  let currentLine = 1;
  let leftover = Buffer.alloc(0);

  try {
    let offset = 0;
    while (currentLine <= endLine) {
      const n = readSync(fd, buf, 0, bufSize, offset);
      if (n <= 0) break;
      offset += n;
      const combined = leftover.length > 0 ? Buffer.concat([leftover, buf.subarray(0, n)]) : buf.subarray(0, n);
      let lineStart = 0;
      for (let i = 0; i < combined.length; i++) {
        if (combined[i] === 0x0a) {
          let lineEnd = i;
          if (lineEnd > lineStart && combined[lineEnd - 1] === 0x0d) lineEnd--;
          if (currentLine >= startLine && currentLine <= endLine) {
            collected.push(combined.subarray(lineStart, lineEnd).toString('utf8'));
          }
          currentLine++;
          lineStart = i + 1;
          if (currentLine > endLine) break;
        }
      }
      leftover = Buffer.from(combined.subarray(lineStart));
    }
    if (currentLine >= startLine && currentLine <= endLine && leftover.length > 0) {
      collected.push(leftover.toString('utf8').replace(/\r$/, ''));
    }
  } finally {
    closeSync(fd);
  }
  return collected;
}

/**
 * Prepare concise structured context blocks for file references attached to codex_run.
 */
export function buildFileRefContext(fileRefs = []) {
  if (!Array.isArray(fileRefs) || fileRefs.length === 0) {
    return { contextBlock: '', inspectedFiles: [] };
  }

  const sections = [];
  const inspectedFiles = [];

  for (const ref of fileRefs.slice(0, 12)) {
    const rawPath = typeof ref === 'string' ? ref : ref?.path;
    if (!rawPath) continue;
    try {
      const meta = inspectFileMeta(rawPath);
      inspectedFiles.push(meta);
      if (meta.isBinary) {
        sections.push(`- File: \`${meta.path}\` (${meta.sizeBytes} bytes, binary — inspect via specialized tool if needed)`);
        continue;
      }

      const explicitStart = typeof ref === 'object' ? ref?.startLine : null;
      const explicitEnd = typeof ref === 'object' ? ref?.endLine : null;
      const focus = typeof ref === 'object' ? String(ref?.focus || '').trim() : '';

      if (explicitStart != null || explicitEnd != null) {
        const slice = readFileSlice(meta.path, {
          startLine: explicitStart || 1,
          endLine: explicitEnd || (explicitStart ? Number(explicitStart) + 249 : 250),
          maxBytes: 24 * 1024,
        });
        sections.push(
          `### Attached Slice: \`${meta.path}\` (total ${meta.totalLines} lines, ${meta.sizeBytes} bytes, showing L${slice.startLine}-L${slice.endLine})${focus ? `\nFocus: ${focus}` : ''}\n\`\`\`\n${slice.content}\n\`\`\``
        );
      } else if (meta.totalLines <= 120 && meta.sizeBytes <= 12 * 1024) {
        const slice = readFileSlice(meta.path, { startLine: 1, endLine: meta.totalLines, maxBytes: 14 * 1024 });
        sections.push(
          `### Attached File: \`${meta.path}\` (${meta.totalLines} lines, ${meta.sizeBytes} bytes)${focus ? `\nFocus: ${focus}` : ''}\n\`\`\`\n${slice.content}\n\`\`\``
        );
      } else {
        const head = readFileSlice(meta.path, { startLine: 1, endLine: 40, maxBytes: PREVIEW_MAX_CHARS });
        sections.push(
          `### Large File Reference: \`${meta.path}\` (${meta.totalLines} lines, ${meta.sizeBytes} bytes, encoding=${meta.encoding})${focus ? `\nFocus: ${focus}` : ''}\n` +
            `Do NOT dump the whole file at once. Read in 200-300 line slices or search with \`rg -n\` first. Preview L1-L${head.endLine}:\n\`\`\`\n${head.content}\n\`\`\``
        );
      }
    } catch (err) {
      sections.push(`- File reference \`${rawPath}\` error: ${err.message}`);
    }
  }

  return {
    contextBlock: sections.length > 0 ? `\n\n## Referenced Files\n${sections.join('\n\n')}` : '',
    inspectedFiles,
  };
}
