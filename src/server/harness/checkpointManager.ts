import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { MissionCheckpoint } from '../../shared/types.js';

const IGNORED_SNAPSHOT_ENTRIES = new Set([
  '.git',
  '.codeagent',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.data',
  'coverage',
  '.DS_Store',
]);

const MAX_CHECKPOINT_FILE_BYTES = 2 * 1024 * 1024; // 2MB per file
const MAX_CHECKPOINT_FILES = 5000;

interface CheckpointManifest {
  id: string;
  createdAt: string;
  files: string[];
  truncated?: boolean;
}

export class CheckpointManager {
  private readonly checkpointsRoot: string;

  constructor(dataDir: string) {
    this.checkpointsRoot = path.join(dataDir, 'checkpoints');
  }

  async createCheckpoint(params: {
    missionId: string;
    executionPath: string;
    label: string;
    stepIndex: number;
    stepId?: string;
    changedFilesCount: number;
  }): Promise<MissionCheckpoint> {
    const cpId = `cp-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
    const snapshotDir = path.join(this.checkpointsRoot, params.missionId, cpId);
    const filesStorageDir = path.join(snapshotDir, 'files');
    await fs.mkdir(filesStorageDir, { recursive: true });

    const { files: relFiles, truncated } = await collectWorkspaceFiles(params.executionPath);

    for (const rel of relFiles) {
      const src = path.join(params.executionPath, rel);
      const dest = path.join(filesStorageDir, rel);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.copyFile(src, dest).catch(() => undefined);
    }

    const createdAt = new Date().toISOString();
    const manifest: CheckpointManifest = {
      id: cpId,
      createdAt,
      files: relFiles,
      ...(truncated ? { truncated: true } : {}),
    };
    await fs.writeFile(
      path.join(snapshotDir, 'manifest.json'),
      JSON.stringify(manifest, null, 2),
      'utf8'
    );

    return {
      id: cpId,
      label: params.label,
      createdAt,
      stepIndex: params.stepIndex,
      stepId: params.stepId,
      kind: 'file-snapshot',
      snapshotDir,
      changedFilesCount: params.changedFilesCount,
    };
  }

  async rollbackToCheckpoint(
    executionPath: string,
    checkpoint: MissionCheckpoint
  ): Promise<{ restoredCount: number; deletedCount: number }> {
    if (!checkpoint.snapshotDir) {
      throw new Error('该检查点缺少快照目录信息，无法执行回滚');
    }

    const manifestRaw = await fs
      .readFile(path.join(checkpoint.snapshotDir, 'manifest.json'), 'utf8')
      .catch(() => '');
    if (!manifestRaw) {
      throw new Error('检查点快照文件已被清理或损坏');
    }

    const manifest = JSON.parse(manifestRaw) as CheckpointManifest;
    const expectedSet = new Set(manifest.files);
    const filesStorageDir = path.join(checkpoint.snapshotDir, 'files');

    // 1. Delete files created after the checkpoint (skip blind deletion if manifest was truncated at cap)
    let deletedCount = 0;
    const candidateDirsToPrune = new Set<string>();
    if (!manifest.truncated) {
      const { files: currentFiles } = await collectWorkspaceFiles(executionPath);
      for (const rel of currentFiles) {
        if (!expectedSet.has(rel)) {
          const fullTarget = path.join(executionPath, rel);
          await fs.unlink(fullTarget).catch(() => undefined);
          deletedCount += 1;
          let parentDir = path.dirname(fullTarget);
          const rootNorm = path.resolve(executionPath);
          while (parentDir.startsWith(rootNorm) && parentDir !== rootNorm) {
            candidateDirsToPrune.add(parentDir);
            parentDir = path.dirname(parentDir);
          }
        }
      }
      // Prune newly created empty directories deepest-first
      const sortedDirs = Array.from(candidateDirsToPrune).sort((a, b) => b.length - a.length);
      for (const dir of sortedDirs) {
        const remaining = await fs.readdir(dir).catch(() => ['keep']);
        if (remaining.length === 0) {
          await fs.rmdir(dir).catch(() => undefined);
        }
      }
    }

    // 2. Restore all snapshot files byte-for-byte
    let restoredCount = 0;
    for (const rel of manifest.files) {
      const src = path.join(filesStorageDir, rel);
      const dest = path.join(executionPath, rel);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.copyFile(src, dest);
      restoredCount += 1;
    }

    return { restoredCount, deletedCount };
  }

  async deleteMissionCheckpoints(missionId: string): Promise<void> {
    const dir = path.join(this.checkpointsRoot, missionId);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function collectWorkspaceFiles(
  rootDir: string
): Promise<{ files: string[]; truncated: boolean }> {
  const results: string[] = [];
  let truncated = false;

  async function walk(dir: string): Promise<void> {
    if (results.length >= MAX_CHECKPOINT_FILES) {
      truncated = true;
      return;
    }
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= MAX_CHECKPOINT_FILES) {
        truncated = true;
        break;
      }
      if (IGNORED_SNAPSHOT_ENTRIES.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;

      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const st = await fs.stat(full).catch(() => null);
        if (st && st.size <= MAX_CHECKPOINT_FILE_BYTES) {
          results.push(path.relative(rootDir, full));
        }
      }
    }
  }

  await walk(rootDir);
  return { files: results.sort(), truncated };
}
