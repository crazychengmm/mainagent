import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import type {
  VerificationRunResult,
  WorkspaceChangeFile,
  WorkspaceDiffReport,
} from '../../shared/types.js';

const IGNORED_DIRS = new Set([
  '.git',
  '.codeagent',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'target',
  '.gradle',
  '.idea',
  'out',
  '__pycache__',
  '.venv',
  'venv',
  '.data',
  'coverage',
  '.turbo',
]);

const MAX_SNAPSHOT_FILE_BYTES = 120_000;
const MAX_SNAPSHOT_FILES = 300;

function isInternalOrEphemeralDiffPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!norm) return true;
  const segments = norm.split('/');
  for (const seg of segments) {
    if (
      seg === '.codeagent' ||
      seg === '__pycache__' ||
      seg === '.pytest_cache' ||
      seg === '.mypy_cache' ||
      seg === '.ruff_cache' ||
      seg === 'node_modules' ||
      seg === '.DS_Store'
    ) {
      return true;
    }
  }
  if (norm.endsWith('.pyc') || norm.endsWith('.class')) {
    return true;
  }
  return false;
}

function parseGitNumstatMap(numstatStdout: string): Map<string, { additions: number; deletions: number }> {
  const map = new Map<string, { additions: number; deletions: number }>();
  for (const line of numstatStdout.split('\n')) {
    const parts = line.trim().split('\t');
    if (parts.length >= 3) {
      const add = Number(parts[0]);
      const del = Number(parts[1]);
      const filePath = parts.slice(2).join('\t').trim().replace(/^"(.*)"$/, '$1');
      if (!Number.isNaN(add) && !Number.isNaN(del) && filePath) {
        map.set(filePath, { additions: add, deletions: del });
      }
    }
  }
  return map;
}

export async function captureGitCommitDiff(
  workspacePath: string,
  commitSha: string
): Promise<WorkspaceDiffReport | undefined> {
  if (!commitSha.trim()) return undefined;
  const [branchRes, nameStatusRes, numstatRes, patchRes] = await Promise.all([
    execQuick('git', ['rev-parse', '--abbrev-ref', 'HEAD'], workspacePath),
    execQuick('git', ['show', '--pretty=format:', '--name-status', commitSha], workspacePath, 15_000),
    execQuick('git', ['show', '--pretty=format:', '--numstat', commitSha], workspacePath, 15_000),
    execQuick('git', ['show', '--pretty=format:', '--no-color', commitSha], workspacePath, 20_000),
  ]);
  if (nameStatusRes.exitCode !== 0) return undefined;

  const numstatMap = parseGitNumstatMap(numstatRes.stdout);
  const files: WorkspaceChangeFile[] = [];
  for (const rawLine of nameStatusRes.stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split('\t');
    if (cols.length < 2) continue;
    const code = cols[0];
    const filePath = cols[cols.length - 1].trim().replace(/^"(.*)"$/, '$1');
    if (isInternalOrEphemeralDiffPath(filePath)) continue;
    const stat = numstatMap.get(filePath);
    const status: WorkspaceChangeFile['status'] = code.startsWith('A')
      ? 'added'
      : code.startsWith('D')
        ? 'deleted'
        : code.startsWith('R')
          ? 'renamed'
          : 'modified';
    files.push({
      path: filePath,
      status,
      ...(stat ? { additions: stat.additions, deletions: stat.deletions } : {}),
    });
  }

  return {
    isGitRepo: true,
    branch: branchRes.exitCode === 0 ? branchRes.stdout.trim() : undefined,
    files,
    unifiedDiff: patchRes.stdout.trim().slice(0, 180_000),
    capturedAt: new Date().toISOString(),
  };
}

export interface WorkspaceBaseline {
  isGitRepo: boolean;
  headSha?: string;
  files: Map<string, string>;
}

export function resolveWorkspacePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('工作目录路径不能为空');
  }
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/')) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

export async function validateOrCreateWorkspace(
  rawPath: string,
  createIfMissing = false
): Promise<{
  resolvedPath: string;
  exists: boolean;
  isGitRepo: boolean;
  fileCountEstimate: number;
}> {
  const resolvedPath = resolveWorkspacePath(rawPath);
  let exists = false;
  try {
    const stat = await fs.stat(resolvedPath);
    if (!stat.isDirectory()) {
      throw new Error(`路径不是文件夹: ${resolvedPath}`);
    }
    exists = true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      if (createIfMissing) {
        await fs.mkdir(resolvedPath, { recursive: true });
        exists = true;
      } else {
        return { resolvedPath, exists: false, isGitRepo: false, fileCountEstimate: 0 };
      }
    } else {
      throw err;
    }
  }

  const isGitRepo = await checkIsGitRepo(resolvedPath);
  const tree = await listRelativeFiles(resolvedPath, 2, 120);
  return {
    resolvedPath,
    exists,
    isGitRepo,
    fileCountEstimate: tree.length,
  };
}

export async function searchWorkspaceFiles(
  workspacePath: string,
  query = '',
  limit = 30
): Promise<string[]> {
  const all = await listRelativeFiles(workspacePath, 10, 1200);
  const filesOnly = all.filter((f) => !f.endsWith('/'));
  const q = query.trim().toLowerCase();
  if (!q) return filesOnly.slice(0, limit);
  return filesOnly
    .filter((f) => f.toLowerCase().includes(q))
    .sort((a, b) => {
      const aBase = path.basename(a).toLowerCase().startsWith(q) ? 0 : 1;
      const bBase = path.basename(b).toLowerCase().startsWith(q) ? 0 : 1;
      return aBase - bBase || a.length - b.length;
    })
    .slice(0, limit);
}

export async function readReferencedWorkspaceFiles(
  workspacePath: string,
  explicitFiles: string[],
  userText: string
): Promise<Array<{ path: string; snippet: string }>> {
  const root = path.resolve(workspacePath);
  const candidates = new Set<string>(explicitFiles.map((f) => f.trim()).filter(Boolean));

  // Auto-detect @path or file-like tokens mentioned in the user's message
  const tokenMatches = userText.match(/(?:@|\b)([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})\b/g) ?? [];
  for (const rawTok of tokenMatches) {
    const cleaned = rawTok.replace(/^@/, '').trim();
    if (cleaned && !cleaned.startsWith('http')) {
      candidates.add(cleaned);
    }
  }

  let indexedFiles: string[] | null = null;
  const results: Array<{ path: string; snippet: string }> = [];
  const seenRelPaths = new Set<string>();

  for (const rel of Array.from(candidates).slice(0, 8)) {
    let resolved = path.resolve(root, rel);
    // Strict path-traversal guard: must remain inside workspace root
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      continue;
    }
    let existsAsFile = await fs
      .stat(resolved)
      .then((s) => s.isFile())
      .catch(() => false);

    // For deep package trees (e.g. Java src/main/java/com/.../Foo.java), resolve bare basename mentions like Foo.java
    if (!existsAsFile && !rel.includes('/')) {
      if (!indexedFiles) {
        const all = await listRelativeFiles(root, 10, 1200);
        indexedFiles = all.filter((f) => !f.endsWith('/'));
      }
      const lowerTarget = rel.toLowerCase();
      const matched = indexedFiles.find((f) => path.basename(f).toLowerCase() === lowerTarget);
      if (matched) {
        resolved = path.resolve(root, matched);
        existsAsFile = true;
      }
    }

    if (!existsAsFile) continue;
    const normRel = path.relative(root, resolved);
    if (seenRelPaths.has(normRel)) continue;

    try {
      const st = await fs.stat(resolved);
      if (!st.isFile() || st.size > 96_000) continue;
      const buf = await fs.readFile(resolved);
      if (buf.includes(0)) continue;
      seenRelPaths.add(normRel);
      results.push({
        path: normRel,
        snippet: buf.toString('utf8').slice(0, 6000),
      });
    } catch {
      // Ignore missing candidate token
    }
  }
  return results;
}

export async function buildWorkspaceContextSummary(workspacePath: string): Promise<string> {
  const files = await listRelativeFiles(workspacePath, 8, 220);
  const isGit = await checkIsGitRepo(workspacePath);

  const sections: string[] = [];
  sections.push(`Workspace root: ${workspacePath}`);
  sections.push(`Git repository: ${isGit ? 'yes' : 'no'}`);

  if (isGit) {
    const branchRes = await execQuick('git', ['rev-parse', '--abbrev-ref', 'HEAD'], workspacePath);
    const statusRes = await execQuick('git', ['status', '--short'], workspacePath);
    if (branchRes.exitCode === 0) {
      sections.push(`Git branch: ${branchRes.stdout.trim()}`);
    }
    sections.push(
      `Git working tree status:\n${statusRes.stdout.trim() ? statusRes.stdout.trim().slice(0, 1500) : '(clean)'}`
    );
  }

  sections.push(
    `File tree (${files.length === 0 ? 'empty directory' : `${files.length} entries shown`}):\n${
      files.length === 0 ? '(empty directory)' : files.map((f) => `- ${f}`).join('\n')
    }`
  );

  const manifestCandidates = [
    'package.json',
    'pyproject.toml',
    'go.mod',
    'Cargo.toml',
    'pom.xml',
    'Makefile',
    'README.md',
  ];

  for (const candidate of manifestCandidates) {
    const full = path.join(workspacePath, candidate);
    try {
      const stat = await fs.stat(full);
      if (stat.isFile() && stat.size <= 16_000) {
        const content = await fs.readFile(full, 'utf8');
        sections.push(`--- ${candidate} ---\n${content.slice(0, 2500)}`);
      }
    } catch {
      // File not present
    }
  }

  return sections.join('\n\n');
}

export async function captureWorkspaceBaseline(workspacePath: string): Promise<WorkspaceBaseline> {
  const isGitRepo = await checkIsGitRepo(workspacePath);
  let headSha: string | undefined;
  if (isGitRepo) {
    const headRes = await execQuick('git', ['rev-parse', '--verify', 'HEAD'], workspacePath);
    if (headRes.exitCode === 0 && headRes.stdout.trim()) {
      headSha = headRes.stdout.trim();
    }
  }
  const files = await readTextFileMap(workspacePath);
  return { isGitRepo, headSha, files };
}

export async function captureWorkspaceDiff(
  workspacePath: string,
  baseline?: WorkspaceBaseline
): Promise<WorkspaceDiffReport> {
  const isGitRepo = await checkIsGitRepo(workspacePath);
  const capturedAt = new Date().toISOString();

  if (isGitRepo) {
    const headVerify = await execQuick('git', ['rev-parse', '--verify', 'HEAD'], workspacePath);
    const hasHead = headVerify.exitCode === 0;
    const currentHeadSha = hasHead ? headVerify.stdout.trim() : undefined;
    const branchRes = await execQuick('git', ['rev-parse', '--abbrev-ref', 'HEAD'], workspacePath);
    const statusRes = await execQuick('git', ['status', '--porcelain'], workspacePath);

    // If a CLI worker executed `git commit` during the step/session, diff against baseline.headSha
    // rather than current HEAD so committed edits are never hidden from sensors or diff review!
    let diffBaseRef = 'HEAD';
    if (hasHead && baseline?.headSha && baseline.headSha !== currentHeadSha) {
      const baseExists = await execQuick(
        'git',
        ['cat-file', '-e', `${baseline.headSha}^{commit}`],
        workspacePath
      );
      if (baseExists.exitCode === 0) {
        diffBaseRef = baseline.headSha;
      }
    }

    const fileMap = new Map<string, WorkspaceChangeFile>();
    const untrackedPaths: string[] = [];

    if (hasHead && diffBaseRef !== 'HEAD') {
      const baseNameStatus = await execQuick(
        'git',
        ['diff', diffBaseRef, '--name-status', '--', '.', ':!.codeagent', ':!**/__pycache__'],
        workspacePath,
        15_000
      );
      for (const rawLine of baseNameStatus.stdout.split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        const cols = line.split('\t');
        if (cols.length < 2) continue;
        const code = cols[0];
        const filePath = cols[cols.length - 1].trim().replace(/^"(.*)"$/, '$1');
        if (isInternalOrEphemeralDiffPath(filePath)) continue;
        const status: WorkspaceChangeFile['status'] = code.startsWith('A')
          ? 'added'
          : code.startsWith('D')
            ? 'deleted'
            : code.startsWith('R')
              ? 'renamed'
              : 'modified';
        fileMap.set(filePath, { path: filePath, status });
      }
    }

    for (const line of statusRes.stdout.split('\n')) {
      if (!line || line.length < 4) continue;
      const xy = line.slice(0, 2);
      const rawFile = line.slice(3).trim().replace(/^"(.*)"$/, '$1').replace(/\/+$/, '');
      if (isInternalOrEphemeralDiffPath(rawFile)) continue;
      if (xy === '??') {
        fileMap.set(rawFile, { path: rawFile, status: 'added' });
        untrackedPaths.push(rawFile);
      } else if (xy.includes('D')) {
        fileMap.set(rawFile, { path: rawFile, status: 'deleted' });
      } else if (xy.includes('A')) {
        fileMap.set(rawFile, { path: rawFile, status: 'added' });
      } else if (xy.includes('R')) {
        fileMap.set(rawFile, { path: rawFile, status: 'renamed' });
      } else if (!fileMap.has(rawFile)) {
        fileMap.set(rawFile, { path: rawFile, status: 'modified' });
      }
    }

    const files = Array.from(fileMap.values());

    const diffArgs = hasHead
      ? ['diff', diffBaseRef, '--no-color', '--', '.', ':!.codeagent', ':!**/__pycache__']
      : ['diff', '--no-color', '--', '.', ':!.codeagent', ':!**/__pycache__'];
    const numstatArgs = hasHead
      ? ['diff', diffBaseRef, '--numstat', '--', '.', ':!.codeagent', ':!**/__pycache__']
      : ['diff', '--numstat', '--', '.', ':!.codeagent', ':!**/__pycache__'];
    const [diffRes, numstatRes] = await Promise.all([
      execQuick('git', diffArgs, workspacePath, 20_000),
      execQuick('git', numstatArgs, workspacePath, 10_000),
    ]);
    const numstatMap = parseGitNumstatMap(numstatRes.stdout);
    for (const f of files) {
      const st = numstatMap.get(f.path);
      if (st) {
        f.additions = st.additions;
        f.deletions = st.deletions;
      }
    }
    const chunks: string[] = [];
    if (diffRes.stdout.trim()) {
      chunks.push(diffRes.stdout.trimEnd());
    }

    // Include readable diff preview for untracked newly created files
    for (const rel of untrackedPaths.slice(0, 25)) {
      if (isInternalOrEphemeralDiffPath(rel)) continue;
      const full = path.join(workspacePath, rel);
      try {
        const stat = await fs.stat(full);
        if (stat.isFile() && stat.size <= MAX_SNAPSHOT_FILE_BYTES) {
          const text = await fs.readFile(full, 'utf8');
          if (!text.includes('\u0000')) {
            const lines = text.split('\n');
            const targetEntry = files.find((f) => f.path === rel);
            if (targetEntry && targetEntry.additions === undefined) {
              targetEntry.additions = lines.length;
              targetEntry.deletions = 0;
            }
            chunks.push(
              [
                `diff --git a/${rel} b/${rel}`,
                'new file mode 100644',
                '--- /dev/null',
                `+++ b/${rel}`,
                `@@ -0,0 +1,${lines.length} @@`,
                ...lines.map((l) => `+${l}`),
              ].join('\n')
            );
          }
        }
      } catch {
        // Ignore unreadable untracked entry
      }
    }

    return {
      isGitRepo: true,
      branch: branchRes.exitCode === 0 ? branchRes.stdout.trim() : undefined,
      files,
      unifiedDiff: chunks.join('\n\n').slice(0, 180_000),
      capturedAt,
    };
  }

  // Non-Git directory: compute diff against baseline snapshot
  const currentFiles = await readTextFileMap(workspacePath);
  const baseFiles = baseline?.files ?? new Map<string, string>();
  const allPaths = Array.from(new Set([...baseFiles.keys(), ...currentFiles.keys()])).sort();

  const changed: WorkspaceChangeFile[] = [];
  const diffChunks: string[] = [];

  for (const rel of allPaths) {
    const before = baseFiles.get(rel);
    const after = currentFiles.get(rel);
    if (before === undefined && after !== undefined) {
      changed.push({ path: rel, status: 'added' });
      const lines = after.split('\n');
      diffChunks.push(
        [
          `diff --git a/${rel} b/${rel}`,
          'new file mode 100644',
          '--- /dev/null',
          `+++ b/${rel}`,
          `@@ -0,0 +1,${lines.length} @@`,
          ...lines.map((l) => `+${l}`),
        ].join('\n')
      );
    } else if (before !== undefined && after === undefined) {
      changed.push({ path: rel, status: 'deleted' });
      const lines = before.split('\n');
      diffChunks.push(
        [
          `diff --git a/${rel} b/${rel}`,
          'deleted file mode 100644',
          `--- a/${rel}`,
          '+++ /dev/null',
          `@@ -1,${lines.length} +0,0 @@`,
          ...lines.map((l) => `-${l}`),
        ].join('\n')
      );
    } else if (before !== undefined && after !== undefined && before !== after) {
      changed.push({ path: rel, status: 'modified' });
      diffChunks.push(renderSimpleUnifiedDiff(rel, before, after));
    }
  }

  return {
    isGitRepo: false,
    files: changed,
    unifiedDiff: diffChunks.join('\n\n').slice(0, 180_000),
    capturedAt,
  };
}

export async function runVerificationCommand(
  command: string,
  workspacePath: string,
  signal?: AbortSignal,
  timeoutMs = 120_000
): Promise<VerificationRunResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn('/bin/zsh', ['-lc', command], {
      cwd: workspacePath,
      env: { ...process.env, CI: 'true', TERM: 'xterm-256color' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const killGroup = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          child.kill('SIGTERM');
        }
      }
    };

    const timer = setTimeout(() => {
      stderr += `\n[Verification timed out after ${Math.round(timeoutMs / 1000)}s]`;
      killGroup();
    }, timeoutMs);

    const onAbort = () => {
      stderr += '\n[Verification aborted by user]';
      killGroup();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < 40_000) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 40_000) stderr += chunk.toString('utf8');
    });

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({
        command,
        exitCode,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        durationMs: Date.now() - started,
      });
    };

    child.on('error', (err) => {
      stderr += `\n${err.message}`;
      finish(1);
    });
    child.on('close', (code) => {
      finish(code ?? 1);
    });
  });
}

async function checkIsGitRepo(dir: string): Promise<boolean> {
  const res = await execQuick('git', ['rev-parse', '--is-inside-work-tree'], dir);
  return res.exitCode === 0 && res.stdout.trim() === 'true';
}

async function listRelativeFiles(
  rootDir: string,
  maxDepth: number,
  maxEntries: number
): Promise<string[]> {
  const results: string[] = [];

  async function walk(currentDir: string, depth: number): Promise<void> {
    if (depth > maxDepth || results.length >= maxEntries) return;
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxEntries) break;
      if (entry.name === '.DS_Store') continue;
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(rootDir, fullPath);
      if (entry.isDirectory()) {
        results.push(`${relPath}/`);
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        results.push(relPath);
      }
    }
  }

  await walk(rootDir, 0);
  return results;
}

async function readTextFileMap(rootDir: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const files = await listRelativeFiles(rootDir, 5, MAX_SNAPSHOT_FILES);
  for (const rel of files) {
    if (rel.endsWith('/')) continue;
    const full = path.join(rootDir, rel);
    try {
      const stat = await fs.stat(full);
      if (!stat.isFile() || stat.size > MAX_SNAPSHOT_FILE_BYTES) continue;
      const buf = await fs.readFile(full);
      if (buf.includes(0)) continue; // skip binary files
      map.set(rel, buf.toString('utf8'));
    } catch {
      // Skip unreadable file
    }
  }
  return map;
}

function renderSimpleUnifiedDiff(relPath: string, before: string, after: string): string {
  const beforeLines = before.split('\n');
  const afterLines = after.split('\n');
  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ctxStart = Math.max(0, prefix - 3);
  const beforeEnd = beforeLines.length - suffix;
  const afterEnd = afterLines.length - suffix;
  const ctxAfter = Math.min(3, suffix);

  const lines: string[] = [
    `diff --git a/${relPath} b/${relPath}`,
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ -${ctxStart + 1},${beforeEnd - ctxStart + ctxAfter} +${ctxStart + 1},${afterEnd - ctxStart + ctxAfter} @@`,
  ];

  for (let i = ctxStart; i < prefix; i++) lines.push(` ${beforeLines[i]}`);
  for (let i = prefix; i < beforeEnd; i++) lines.push(`-${beforeLines[i]}`);
  for (let i = prefix; i < afterEnd; i++) lines.push(`+${afterLines[i]}`);
  for (let i = 0; i < ctxAfter; i++) lines.push(` ${afterLines[afterEnd + i]}`);

  return lines.join('\n');
}

async function execQuick(
  bin: string,
  args: string[],
  cwd: string,
  timeoutMs = 6_000
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd,
      env: { ...process.env, GIT_PAGER: 'cat', PAGER: 'cat' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < 180_000) stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 40_000) stderr += d.toString('utf8');
    });
    const finish = (code: number) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr });
    };
    child.on('error', () => finish(1));
    child.on('close', (c) => finish(c ?? 1));
  });
}
