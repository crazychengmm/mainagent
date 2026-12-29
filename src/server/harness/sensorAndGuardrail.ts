import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  HarnessConfig,
  SensorCheckItem,
  SensorReport,
  StepAttempt,
  VerificationRunResult,
  WorkspaceDiffReport,
} from '../../shared/types.js';
import {
  runVerificationCommand,
  type WorkspaceBaseline,
} from '../workspace/workspaceInspector.js';

export async function runBackpressureSensorPipeline(params: {
  executionPath: string;
  harness: HarnessConfig;
  stepBaseline: WorkspaceBaseline;
  stepDiff: WorkspaceDiffReport;
  signal?: AbortSignal;
}): Promise<SensorReport> {
  const checks: SensorCheckItem[] = [];
  const revertedProtectedFiles: string[] = [];

  if (!params.harness.enableBackpressureSensors) {
    return { passed: true, checks: [], revertedProtectedFiles: [] };
  }

  // 1. Protected / Forbidden Path Guardrail (auto-reverts forbidden mutations!)
  const protectedPatterns = params.harness.protectedPaths
    .map((p) => p.trim())
    .filter(Boolean);

  if (protectedPatterns.length > 0) {
    const violated = params.stepDiff.files.filter((f) =>
      matchesAnyProtectedPattern(f.path, protectedPatterns)
    );

    if (violated.length > 0) {
      for (const v of violated) {
        const full = path.join(params.executionPath, v.path);
        const originalContent = params.stepBaseline.files.get(v.path);
        if (originalContent !== undefined) {
          await fs.mkdir(path.dirname(full), { recursive: true });
          await fs.writeFile(full, originalContent, 'utf8').catch(() => undefined);
        } else {
          await fs.unlink(full).catch(() => undefined);
        }
        revertedProtectedFiles.push(v.path);
      }
      checks.push({
        name: '受保护路径越权写拦截 (Protected Path Guard)',
        passed: false,
        detail: `执行器触碰了禁止修改的受保护文件 [${revertedProtectedFiles.join(
          ', '
        )}]，Harness 已自动还原这些文件。`,
      });
    } else {
      checks.push({
        name: '受保护路径越权写拦截 (Protected Path Guard)',
        passed: true,
        detail: `未触碰受保护路径 (${protectedPatterns.join(', ')})`,
      });
    }
  }

  // 2. Diff Hygiene: Git Conflict Markers & Secret Leak Sensor
  const diffIssues = scanUnifiedDiffForHazards(params.stepDiff.unifiedDiff);
  checks.push({
    name: '代码差异安全与冲突标记传感器 (Diff Hygiene Sensor)',
    passed: diffIssues.length === 0,
    detail:
      diffIssues.length === 0
        ? '未检测到残留合并冲突标记或硬编码私钥/高危明文密钥'
        : diffIssues.join('；'),
  });

  // 3. Configured Backpressure Sensor Commands (e.g. typecheck / lint)
  for (const rawCmd of params.harness.customSensorCommands) {
    const cmd = rawCmd.trim();
    if (!cmd) continue;
    if (params.signal?.aborted) break;
    const res = await runVerificationCommand(cmd, params.executionPath, params.signal, 90_000);
    const outSnippet = [res.stdout, res.stderr].filter(Boolean).join('\n').slice(0, 1200);
    checks.push({
      name: `负反馈门禁命令: ${cmd}`,
      passed: res.exitCode === 0,
      durationMs: res.durationMs,
      detail:
        res.exitCode === 0
          ? `通过 (${res.durationMs}ms)`
          : `退出码 ${res.exitCode}:\n${outSnippet || '(无输出)'}`,
    });
  }

  return {
    passed: checks.every((c) => c.passed),
    checks,
    revertedProtectedFiles,
  };
}

export function computeErrorFingerprint(params: {
  verification?: VerificationRunResult;
  sensorReport?: SensorReport;
  errorMessage?: string;
}): string {
  const parts: string[] = [];

  if (params.sensorReport && !params.sensorReport.passed) {
    for (const c of params.sensorReport.checks) {
      if (!c.passed) parts.push(`sensor:${c.name}:${normalizeVolatileText(c.detail)}`);
    }
  }

  if (params.verification && params.verification.exitCode !== 0) {
    parts.push(
      `verify:${params.verification.exitCode}:${normalizeVolatileText(
        `${params.verification.stdout}\n${params.verification.stderr}`.slice(0, 1500)
      )}`
    );
  }

  if (parts.length === 0 && params.errorMessage) {
    parts.push(`err:${normalizeVolatileText(params.errorMessage.slice(0, 800))}`);
  }

  if (parts.length === 0) return '';
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
}

export function detectDoomLoopThrashing(attempts: StepAttempt[]): {
  tripped: boolean;
  reason?: string;
} {
  if (attempts.length < 2) return { tripped: false };
  const prev = attempts[attempts.length - 2];
  const curr = attempts[attempts.length - 1];

  if (
    curr.errorFingerprint &&
    prev.errorFingerprint &&
    curr.errorFingerprint === prev.errorFingerprint
  ) {
    return {
      tripped: true,
      reason: `连续两轮尝试 (#${prev.attemptNumber} 与 #${curr.attemptNumber}) 产生完全相同的失败特征指纹 (${curr.errorFingerprint})，已触发 Harness 死循环熔断以阻止无效 Token 消耗。`,
    };
  }

  if (
    prev.verdict?.passed === false &&
    curr.verdict?.passed === false &&
    prev.changedFiles.length === 0 &&
    curr.changedFiles.length === 0
  ) {
    return {
      tripped: true,
      reason: `连续两轮尝试 (#${prev.attemptNumber} 与 #${curr.attemptNumber}) 均未产生任何有效代码修改 (零 Diff 空转)，已触发 Harness 空转熔断。`,
    };
  }

  return { tripped: false };
}

function matchesAnyProtectedPattern(relPath: string, patterns: string[]): boolean {
  const norm = relPath.replace(/\\/g, '/');
  const base = path.posix.basename(norm);
  for (const raw of patterns) {
    const p = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!p) continue;
    if (norm === p || base === p) return true;
    if (p.endsWith('/**') && norm.startsWith(p.slice(0, -2))) return true;
    if (p.endsWith('/*') && norm.startsWith(p.slice(0, -1))) return true;
    if (p.endsWith('*') && (norm.startsWith(p.slice(0, -1)) || base.startsWith(p.slice(0, -1)))) {
      return true;
    }
  }
  return false;
}

function scanUnifiedDiffForHazards(unifiedDiff: string): string[] {
  if (!unifiedDiff) return [];
  const issues: string[] = [];
  let currentFile = '';

  for (const line of unifiedDiff.split('\n')) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;

    const added = line.slice(1);
    if (/^(<{7}\s|={7}$|>{7}\s)/.test(added)) {
      issues.push(`文件 ${currentFile || 'diff'} 存在未解决的 Git 冲突标记`);
    }
    if (/-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/.test(added)) {
      issues.push(`文件 ${currentFile || 'diff'} 疑似写入了硬编码私钥区块`);
    }
    const isTestFile = /test|spec|mock|fixture|\.example/i.test(currentFile);
    if (!isTestFile && /\bAKIA[0-9A-Z]{16}\b/.test(added)) {
      issues.push(`文件 ${currentFile || 'diff'} 疑似硬编码了云厂商 AccessKey`);
    }
  }

  return Array.from(new Set(issues));
}

function normalizeVolatileText(text: string): string {
  return text
    .replace(/\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, '<TS>')
    .replace(/\b\d+ms\b/g, '<MS>')
    .replace(/\s+/g, ' ')
    .trim();
}
