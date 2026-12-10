import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { lstat, readlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const git = async (cwd, ...args) => (await exec('git', ['--no-optional-locks', ...args], {
  cwd, timeout: 5000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
})).stdout;

export function isInsideGitWorktree(cwd) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) return true;
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return true;
    if (dir === dirname(dir)) return false;
  }
}

async function fingerprint(path) {
  try {
    const st = await lstat(path);
    if (st.isSymbolicLink()) return 'link:' + await readlink(path);
    if (!st.isFile()) return String(st.mtimeMs);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex');
  } catch (err) {
    return err.code || 'unreadable';
  }
}

// Porcelain v2 includes the index object ID. Fingerprint dirty worktree contents too:
// size, timestamps and the XY status can all stay identical across an edit.
export async function captureGitSnapshot(cwd) {
  try {
    const root = (await git(cwd, 'rev-parse', '--show-toplevel')).trimEnd();
    const records = (await git(root, 'status', '--porcelain=v2', '--branch', '-z', '-uall')).split('\0');
    const files = new Map();
    let head;
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      if (record.startsWith('# branch.oid ')) head = record.slice(13);
      const type = record[0];
      const count = { '?': 1, '1': 8, '2': 9, u: 10 }[type];
      if (!count) continue;
      const fields = record.split(' ', count);
      const signature = fields.join(' ');
      const path = record.slice(signature.length + 1);
      const xy = type === '?' ? '??' : fields[1];
      const from = type === '2' ? records[++i] : null;
      const content = xy[1] === '.' ? '' : await fingerprint(join(root, path));
      files.set(path, { xy, signature, content, from });
    }
    return { root, files, head };
  } catch {
    return null;
  }
}

export async function workspaceChangesSince(before, cwd) {
  if (!before) return [];
  const after = await captureGitSnapshot(cwd);
  if (!after || after.root !== before.root) return [];
  const changes = new Map();
  // A commit during a job can return both snapshots to a clean status.
  if (before.head !== after.head && /^[a-f0-9]+$/.test(after.head)) {
    let diff = '';
    if (before.head === '(initial)') {
      const paths = await git(after.root, 'ls-tree', '-r', '--name-only', '-z', after.head).catch(() => '');
      for (const path of paths.split('\0').filter(Boolean)) changes.set(path, { path, status: 'A' });
    } else {
      diff = await git(after.root, 'diff', '--name-status', '-z', '-M', before.head, after.head, '--').catch(() => '');
    }
    const parts = diff.split('\0');
    for (let i = 0; parts[i];) {
      const status = parts[i++][0];
      const first = parts[i++];
      const from = status === 'R' || status === 'C' ? first : null;
      const path = from ? parts[i++] : first;
      changes.set(path, { path, status, ...(from && { from }) });
    }
  }
  for (const path of new Set([...before.files.keys(), ...after.files.keys()])) {
    const a = before.files.get(path);
    const b = after.files.get(path);
    if (a && b && a.signature === b.signature && a.content === b.content && a.from === b.from) continue;
    let status = 'M';
    if (b?.from) status = b.xy.includes('R') ? 'R' : 'C';
    else if (b?.xy.includes('D') || (!b && a?.xy === '??' && !changes.has(path))) status = 'D';
    else if (!a && (b?.xy === '??' || b?.xy.includes('A'))) status = 'A';
    // A later content edit does not undo a committed addition or rename.
    if (changes.has(path) && (!b || status === 'M')) continue;
    changes.set(path, { path, status, ...(b?.from && { from: b.from }) });
  }
  return [...changes.values()];
}
