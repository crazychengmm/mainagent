import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Mission } from '../../shared/types.js';

export interface FeatureLedgerEntry {
  stepIndex: number;
  id: string;
  title: string;
  verificationCommand: string;
  acceptanceCriteria: string[];
  passes: boolean;
  status: string;
  attempts: number;
  changedFiles: string[];
  lastSummary: string;
}

export async function syncExternalizedProgressLedger(mission: Mission): Promise<string> {
  if (!mission.plan) return '';

  const features: FeatureLedgerEntry[] = mission.plan.steps.map((s, idx) => {
    const lastAttempt = s.attempts[s.attempts.length - 1];
    return {
      stepIndex: idx + 1,
      id: s.id,
      title: s.title,
      verificationCommand: s.verificationCommand,
      acceptanceCriteria: s.acceptanceCriteria,
      passes: s.status === 'completed',
      status: s.status,
      attempts: s.attempts.length,
      changedFiles: lastAttempt?.changedFiles ?? [],
      lastSummary: lastAttempt?.verdict?.summary || lastAttempt?.workerSummary?.slice(0, 180) || '',
    };
  });

  const passedCount = features.filter((f) => f.passes).length;
  const mdLines: string[] = [
    `# PROGRESS.md · ${mission.title}`,
    '',
    `- Mission ID: \`${mission.id}\``,
    `- Updated: ${new Date().toISOString()}`,
    `- Progress: **${passedCount}/${features.length}** features verified (\`passes: true\`)`,
    '',
    '## Overall Goal',
    mission.goal.slice(0, 600),
    '',
    '## Feature Verification Matrix',
  ];

  for (const f of features) {
    const box = f.passes ? '[x]' : '[ ]';
    mdLines.push(
      `- ${box} **Step ${f.stepIndex}: ${f.title}** (\`status=${f.status}\`, attempts=${f.attempts})`
    );
    if (f.changedFiles.length > 0) {
      mdLines.push(`  - Touched files: \`${f.changedFiles.slice(0, 10).join('`, `')}\``);
    }
    if (f.lastSummary) {
      mdLines.push(`  - Shift Handoff Note: ${f.lastSummary.replace(/\r?\n/g, ' ')}`);
    }
  }

  const progressMarkdown = mdLines.join('\n');

  if (mission.config.harness.writeProgressLedger) {
    const ledgerDir = path.join(mission.executionPath, '.codeagent');
    await fs.mkdir(ledgerDir, { recursive: true });
    await ensureGitLocalExclude(mission.executionPath);

    await fs.writeFile(
      path.join(ledgerDir, 'feature-list.json'),
      JSON.stringify(
        {
          missionId: mission.id,
          title: mission.title,
          updatedAt: new Date().toISOString(),
          features,
        },
        null,
        2
      ),
      'utf8'
    );
    await fs.writeFile(path.join(ledgerDir, 'PROGRESS.md'), progressMarkdown, 'utf8');
  }

  return progressMarkdown;
}

export function buildCompactedShiftHandoffPrompt(mission: Mission, currentStepIdx: number): string {
  if (!mission.plan || currentStepIdx === 0) return '';
  const priorSteps = mission.plan.steps.slice(0, currentStepIdx);
  const digestLines: string[] = [
    '【Harness 班次交接压缩记忆 (Compacted Shift-Work State)】',
    '以下是前序已完成班次的结构化交接摘要（已自动压缩冗余终端日志以保持上下文高信噪比）：',
  ];

  for (const [idx, s] of priorSteps.entries()) {
    const last = s.attempts[s.attempts.length - 1];
    digestLines.push(
      `- [Step ${idx + 1} · ${s.status === 'completed' ? 'passes=true' : s.status}] ${s.title}`
    );
    if (last?.changedFiles.length) {
      digestLines.push(`  变更文件: ${last.changedFiles.join(', ')}`);
    }
    if (last?.verdict?.summary) {
      digestLines.push(`  验收摘要: ${last.verdict.summary}`);
    }
  }

  if (mission.config.harness.writeProgressLedger) {
    digestLines.push(
      '提示：工作区 `.codeagent/PROGRESS.md` 与 `.codeagent/feature-list.json` 已由 Harness 自动同步最新状态，请勿手动伪造 passes 字段。'
    );
  }

  return digestLines.join('\n');
}

async function ensureGitLocalExclude(workspacePath: string): Promise<void> {
  const dotGit = path.join(workspacePath, '.git');
  if (!fsSync.existsSync(dotGit)) return;

  try {
    const st = await fs.stat(dotGit);
    let gitDir = dotGit;
    if (st.isFile()) {
      // Linked git worktree has a .git file pointing to gitdir: ...
      const raw = await fs.readFile(dotGit, 'utf8');
      const match = raw.match(/^gitdir:\s*(.+)$/m);
      if (match) {
        gitDir = path.resolve(workspacePath, match[1].trim());
      }
    }
    const excludeFile = path.join(gitDir, 'info', 'exclude');
    const existing = await fs.readFile(excludeFile, 'utf8').catch(() => '');
    if (!existing.includes('.codeagent/')) {
      await fs.mkdir(path.dirname(excludeFile), { recursive: true });
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      await fs.writeFile(excludeFile, `${existing}${prefix}.codeagent/\n`, 'utf8');
    }
  } catch {
    // Non-fatal if git info/exclude is not writable
  }
}
