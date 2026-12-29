import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { WorktreeRuntimeInfo } from '../../shared/types.js';

export class WorktreeManager {
  private readonly worktreesRoot: string;

  constructor(dataDir: string) {
    this.worktreesRoot = path.join(dataDir, 'worktrees');
  }

  async createIsolatedWorktree(
    baseWorkspacePath: string,
    missionId: string
  ): Promise<{ info?: WorktreeRuntimeInfo; fallbackReason?: string }> {
    const insideGit = await runGit(['rev-parse', '--is-inside-work-tree'], baseWorkspacePath);
    if (insideGit.exitCode !== 0 || insideGit.stdout.trim() !== 'true') {
      return {
        fallbackReason: '目标目录不是 Git 仓库，已自动回退为直接在原目录执行',
      };
    }

    const headCheck = await runGit(['rev-parse', '--verify', 'HEAD'], baseWorkspacePath);
    if (headCheck.exitCode !== 0) {
      return {
        fallbackReason: '当前 Git 仓库尚无初始提交 (HEAD)，已自动回退为直接在原目录执行',
      };
    }

    const branchRes = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], baseWorkspacePath);
    const baseBranch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : 'HEAD';

    const shortId = missionId.slice(0, 8);
    const branchName = `codeagent/task-${shortId}`;
    const worktreePath = path.join(this.worktreesRoot, shortId);

    await fs.mkdir(this.worktreesRoot, { recursive: true });
    if (fsSync.existsSync(worktreePath)) {
      await runGit(['worktree', 'remove', '--force', worktreePath], baseWorkspacePath);
      await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
    }
    await runGit(['branch', '-D', branchName], baseWorkspacePath);

    const addRes = await runGit(
      ['worktree', 'add', '-b', branchName, worktreePath, 'HEAD'],
      baseWorkspacePath
    );
    if (addRes.exitCode !== 0) {
      return {
        fallbackReason: `创建 Git Worktree 失败 (${addRes.stderr.trim() || '未知错误'})，已回退原目录执行`,
      };
    }

    // Fast dependency sharing: symlink base node_modules if present so tests/tsc work immediately
    const baseNodeModules = path.join(baseWorkspacePath, 'node_modules');
    const wtNodeModules = path.join(worktreePath, 'node_modules');
    if (fsSync.existsSync(baseNodeModules) && !fsSync.existsSync(wtNodeModules)) {
      await fs.symlink(baseNodeModules, wtNodeModules, 'dir').catch(() => undefined);
    }

    return {
      info: {
        enabled: true,
        baseWorkspacePath,
        worktreePath,
        branchName,
        baseBranch,
        status: 'active',
        createdAt: new Date().toISOString(),
      },
    };
  }

  async mergeWorktreeToBase(info: WorktreeRuntimeInfo, missionTitle: string): Promise<WorktreeRuntimeInfo> {
    if (info.status !== 'active') {
      throw new Error(`该隔离工作树当前状态为 ${info.status}，无法重复合并`);
    }

    // Remove temporary symlinked node_modules, .codeagent ledger, and ephemeral bytecode caches before committing
    const wtNodeModules = path.join(info.worktreePath, 'node_modules');
    const st = await fs.lstat(wtNodeModules).catch(() => null);
    if (st?.isSymbolicLink()) {
      await fs.unlink(wtNodeModules).catch(() => undefined);
    }
    await fs
      .rm(path.join(info.worktreePath, '.codeagent'), { recursive: true, force: true })
      .catch(() => undefined);
    await pruneEphemeralCacheDirs(info.worktreePath);

    await runGit(
      [
        'add',
        '-A',
        '--',
        '.',
        ':!**/__pycache__/**',
        ':!**/*.pyc',
        ':!**/*.class',
        ':!**/.pytest_cache/**',
        ':!**/.mypy_cache/**',
        ':!**/.ruff_cache/**',
        ':!**/.DS_Store',
        ':!.codeagent/**',
      ],
      info.worktreePath
    );
    // Also unstage/untrack any ephemeral cache files if an inner tool or prior merge attempt tracked them inside the worktree branch
    await runGit(
      [
        'rm',
        '-r',
        '--cached',
        '--ignore-unmatch',
        '--',
        ':(glob)**/__pycache__/**',
        ':(glob)**/*.pyc',
        ':(glob)**/*.class',
        '.codeagent',
      ],
      info.worktreePath
    );

    const statusRes = await runGit(['status', '--porcelain'], info.worktreePath);
    if (statusRes.stdout.trim()) {
      const commitRes = await runGit(
        ['commit', '-m', `feat(codeagent): ${missionTitle}`],
        info.worktreePath
      );
      if (commitRes.exitCode !== 0) {
        throw new Error(`在隔离分支提交变更失败: ${commitRes.stderr}`);
      }
    }

    const mergeRes = await runGit(
      ['merge', '--no-edit', info.branchName],
      info.baseWorkspacePath
    );
    if (mergeRes.exitCode !== 0) {
      await runGit(['merge', '--abort'], info.baseWorkspacePath);
      throw new Error(
        `合并分支 ${info.branchName} 到主目录时存在冲突，已自动中止合并并保留隔离分支供手工处理: ${mergeRes.stderr}`
      );
    }

    const mergedHeadRes = await runGit(['rev-parse', 'HEAD'], info.baseWorkspacePath);
    const mergedCommitSha =
      mergedHeadRes.exitCode === 0 ? mergedHeadRes.stdout.trim() : undefined;

    await runGit(['worktree', 'remove', '--force', info.worktreePath], info.baseWorkspacePath);
    await fs.rm(info.worktreePath, { recursive: true, force: true }).catch(() => undefined);

    return {
      ...info,
      status: 'merged',
      mergedAt: new Date().toISOString(),
      mergedCommitSha,
    };
  }

  async discardWorktree(info: WorktreeRuntimeInfo): Promise<WorktreeRuntimeInfo> {
    if (info.status !== 'active') {
      return info;
    }
    await runGit(['worktree', 'remove', '--force', info.worktreePath], info.baseWorkspacePath);
    await fs.rm(info.worktreePath, { recursive: true, force: true }).catch(() => undefined);
    await runGit(['branch', '-D', info.branchName], info.baseWorkspacePath);
    return {
      ...info,
      status: 'discarded',
    };
  }
}

const EPHEMERAL_DIR_NAMES = new Set([
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
]);

async function pruneEphemeralCacheDirs(rootDir: string): Promise<void> {
  const entries = await fs.readdir(rootDir, { withFileTypes: true }).catch(() => []);
  for (const ent of entries) {
    if (ent.name === '.git' || ent.name === 'node_modules') continue;
    const full = path.join(rootDir, ent.name);
    if (ent.isDirectory()) {
      if (EPHEMERAL_DIR_NAMES.has(ent.name)) {
        await fs.rm(full, { recursive: true, force: true }).catch(() => undefined);
      } else {
        await pruneEphemeralCacheDirs(full);
      }
    } else if (
      ent.isFile() &&
      (ent.name.endsWith('.pyc') || ent.name.endsWith('.class') || ent.name === '.DS_Store')
    ) {
      await fs.unlink(full).catch(() => undefined);
    }
  }
}

async function runGit(
  args: string[],
  cwd: string
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'CodeAgent Harness',
        GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'harness@codeagent.local',
        GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'CodeAgent Harness',
        GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'harness@codeagent.local',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });
    child.on('error', (err) => resolve({ exitCode: 1, stdout: '', stderr: err.message }));
    child.on('close', (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
  });
}
