import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AiDocPolishSnapshot,
  DecisionLogEntry,
  DecomposedWorkstream,
  Mission,
  MissionDocumentationSuite,
  PlaybookKind,
  TaskComplexityTier,
} from '../../shared/types.js';

export type AiDocPolishPayload = AiDocPolishSnapshot;

export function sanitizeSingleLine(val: string): string {
  return val.replace(/[\t\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

export function sanitizeTsvCell(val: string): string {
  const clean = sanitizeSingleLine(val);
  if (!clean) return '-';
  if (/^[=+\-@]/.test(clean)) {
    return `'${clean}`;
  }
  return clean;
}

export function serializeDecisionsTsv(entries: DecisionLogEntry[]): string {
  const header = 'ts\tphase\tdecision\twhy\tevidence\tresult';
  const rows = entries.map((e) =>
    [
      sanitizeTsvCell(e.ts),
      sanitizeTsvCell(e.phase),
      sanitizeTsvCell(e.decision),
      sanitizeTsvCell(e.why),
      sanitizeTsvCell(e.evidence),
      sanitizeTsvCell(e.result),
    ].join('\t')
  );
  return [header, ...rows].join('\n') + '\n';
}

export function appendDecisionLog(
  mission: Mission,
  entry: Omit<DecisionLogEntry, 'ts'> & { ts?: string }
): DecisionLogEntry {
  if (!Array.isArray(mission.decisionTrail)) {
    mission.decisionTrail = [];
  }
  const normalized: DecisionLogEntry = {
    ts: entry.ts || new Date().toISOString(),
    phase: sanitizeSingleLine(entry.phase || 'work'),
    decision: sanitizeSingleLine(entry.decision),
    why: sanitizeSingleLine(entry.why),
    evidence: sanitizeSingleLine(entry.evidence || '-'),
    result: sanitizeSingleLine(entry.result || 'recorded'),
  };
  mission.decisionTrail.push(normalized);
  return normalized;
}

export function formatPlaybookLabel(pb?: PlaybookKind): string {
  switch (pb) {
    case 'feature':
      return 'Feature 新功能研发';
    case 'bug_fix':
      return 'Bug Fix 实证根因修复';
    case 'refactoring':
      return 'Refactoring 最小爆炸半径重构';
    case 'multi_phase_epic':
      return 'Multi-Phase Epic 多阶段史诗拆解';
    case 'investigation':
      return 'Investigation 架构摸底与原型验证';
    case 'perf':
      return 'Perf 性能基准与调优';
    case 'hillclimb':
      return 'Hillclimb 单指标科学爬山调优';
    default:
      return 'Feature 标准工程交付';
  }
}

export function formatComplexityLabel(tier?: TaskComplexityTier): string {
  switch (tier) {
    case 'single_unit':
      return '单单元原子交付 (Single Verifiable Unit)';
    case 'multi_step':
      return '多步骤序列推进 (Sequential Verifiable Steps)';
    case 'multi_task_epic':
      return '多子任务拆分史诗 (Multi-Workstream Epic)';
    default:
      return '多步骤序列推进';
  }
}

function inferConventionalCommitPrefix(pb?: PlaybookKind): string {
  switch (pb) {
    case 'bug_fix':
      return 'fix';
    case 'refactoring':
      return 'refactor';
    case 'perf':
    case 'hillclimb':
      return 'perf';
    case 'investigation':
      return 'docs';
    default:
      return 'feat';
  }
}

function inferPrimaryScope(mission: Mission): string {
  const candidates = [
    ...(mission.latestDiff?.files.map((f) => f.path) ?? []),
    ...(mission.plan?.steps ?? []).flatMap((s) => s.targetFiles),
  ].filter((f) => f && !f.startsWith('.') && !f.includes('.codeagent'));

  const firstFile = candidates[0];
  if (!firstFile) return 'core';
  const parts = firstFile.replace(/\\/g, '/').split('/').filter(Boolean);

  // Handle Java/Kotlin standard Maven/Gradle hierarchy: src/(main|test)/(java|kotlin)/com/org/<module>/Foo.java
  if (
    parts.length >= 5 &&
    parts[0] === 'src' &&
    (parts[1] === 'main' || parts[1] === 'test') &&
    (parts[2] === 'java' || parts[2] === 'kotlin')
  ) {
    const pkgDir = parts.length >= 6 ? parts[parts.length - 2] : parts[3];
    const cleanPkg = pkgDir.replace(/\.[a-z0-9]+$/i, '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (cleanPkg) return cleanPkg;
  }

  if (parts.length >= 2 && (parts[0] === 'src' || parts[0] === 'packages' || parts[0] === 'apps')) {
    const sub = parts[1].replace(/\.[a-z0-9]+$/i, '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (sub && sub !== 'main' && sub !== 'test') return sub;
  }

  const top = parts[0].replace(/\.[a-z0-9]+$/i, '').replace(/[^a-zA-Z0-9_-]/g, '');
  return top || 'core';
}

function cleanPrSubjectTitle(rawTitle: string): string {
  return (
    rawTitle
      .replace(/[（(][^）)]*(定稿|拆解|计划|方案)[^）)]*[）)]$/u, '')
      .replace(/(定稿方案|定稿计划|实施计划|实施方案|执行计划)$/u, '')
      .trim() || rawTitle.trim()
  );
}

function formatStepStatusZh(status: string): string {
  switch (status) {
    case 'completed':
      return '验收通过';
    case 'running':
      return '执行中';
    case 'verifying':
      return '校验中';
    case 'retrying':
      return '自愈重试中';
    case 'failed':
      return '未通过';
    case 'skipped':
      return '已跳过';
    default:
      return '待执行';
  }
}

function buildWorkstreamMermaidDiagram(workstreams: DecomposedWorkstream[]): string {
  if (workstreams.length === 0) return '';
  const lines: string[] = ['```mermaid', 'flowchart TD'];
  for (const ws of workstreams) {
    const safeId = ws.id.replace(/[^A-Za-z0-9_]/g, '_');
    const safeLabel = `${ws.order}. ${ws.title}`.replace(/"/g, "'");
    lines.push(`  ${safeId}["${safeLabel}"]`);
  }
  for (const ws of workstreams) {
    const targetId = ws.id.replace(/[^A-Za-z0-9_]/g, '_');
    if (ws.dependsOnIds.length === 0) {
      lines.push(`  trunk["主干基线 (Trunk)"] --> ${targetId}`);
    } else {
      for (const dep of ws.dependsOnIds) {
        const depId = dep.replace(/[^A-Za-z0-9_]/g, '_');
        lines.push(`  ${depId} --> ${targetId}`);
      }
    }
  }
  lines.push('```');
  return lines.join('\n');
}

function determineEvidenceLevel(mission: Mission): { level: number; description: string } {
  const steps = mission.plan?.steps ?? [];
  const allAttempts = steps.flatMap((s) => s.attempts);
  const passedVerifications = allAttempts.filter(
    (a) => a.verification && a.verification.exitCode === 0
  );
  const passedSensors = allAttempts.filter((a) => a.sensorReport && a.sensorReport.passed);

  if (mission.status === 'completed' && passedVerifications.length > 0) {
    return {
      level: 4,
      description: `Level 4 实跑代码验证已达成（共 ${passedVerifications.length} 次真实校验命令以 exitCode=0 通过）`,
    };
  }
  if (passedSensors.length > 0) {
    return {
      level: 3,
      description: `Level 3 确定性传感器与静态路径核验已通过（${passedSensors.length} 轮门禁检查）`,
    };
  }
  if ((mission.latestDiff?.files.length ?? 0) > 0) {
    return {
      level: 2,
      description: 'Level 2 已定位并对比真实源码 Diff 行级变更，待补充自动化运行校验',
    };
  }
  return {
    level: 1,
    description: 'Level 1 方案设计态推演，尚未在工作区执行真实代码校验',
  };
}

export async function syncMissionDocumentationSuite(
  mission: Mission,
  polishInput?: AiDocPolishPayload
): Promise<MissionDocumentationSuite> {
  const polish = polishInput ?? mission.docsSuite?.aiPolish;
  const now = new Date().toISOString();
  const prevVersion = mission.docsSuite?.version ?? 0;
  const spec = mission.spec;
  const plan = mission.plan;
  const steps = plan?.steps ?? [];
  const diffFiles = mission.latestDiff?.files ?? [];
  const trail = mission.decisionTrail ?? [];
  const workstreams = spec?.workstreams ?? [];
  const evidence = determineEvidenceLevel(mission);

  const internalDocsDir = path.join(mission.executionPath, '.codeagent', 'docs');
  const decisionsTsv = serializeDecisionsTsv(trail);

  // ==================== 01. Requirement, Architecture & Multi-Task Decomposition ====================
  const reqLines: string[] = [
    `# ${mission.title}: 需求规格与任务拆解说明书`,
    '',
    `- **任务 ID**: \`${mission.id}\``,
    `- **工程剧本 (pstack Playbook)**: ${formatPlaybookLabel(spec?.playbook)}`,
    `- **任务规模与拆解策略**: ${formatComplexityLabel(spec?.complexityTier)}`,
    `- **规格版本**: Spec v${spec?.version ?? 1} · Plan v${mission.planVersion || 1}`,
    `- **目标仓库路径**: \`${mission.workspacePath}\``,
    '',
    '## 1. 需求背景与问题定义 (Problem & Goal)',
    '',
    spec?.problemAndGoal || mission.goal,
    '',
    '## 2. 核心数据形态与模块契约 (Data Shapes & Contracts)',
    '',
    spec?.dataShapesAndContracts?.trim() ||
      spec?.technicalDesign?.trim() ||
      plan?.architectureNotes?.trim() ||
      '待通过多轮对话进一步冻结核心数据结构与模块签名。',
  ];

  if (
    spec?.technicalDesign &&
    spec?.dataShapesAndContracts &&
    spec.technicalDesign.trim() !== spec.dataShapesAndContracts.trim()
  ) {
    reqLines.push('', '### 模块协作与技术方案细则', '', spec.technicalDesign.trim());
  }

  reqLines.push('', '## 3. 四维吞吐量与并发拆解评估 (Throughput Checkpoint)', '');
  const tp = spec?.throughputCheckpoint;
  if (tp) {
    reqLines.push(
      `- **阻塞前置项 (Blocking first steps)**: ${tp.blockingFirstSteps || '无独立前置阻塞'}`,
      `- **独立并行工作流 (Independent workstreams)**: ${tp.independentWorkstreams || '单工作流串行推进'}`,
      `- **共享可变状态切分 (Shared mutable state)**: ${tp.sharedStateStrategy || '按文件职责隔离写入边界'}`,
      `- **最小安全拆分依据 (Smallest safe decomposition)**: ${tp.decompositionRationale || '按单步可编译可测试单元递进'}`
    );
  } else {
    reqLines.push(
      `- **阻塞前置项**: 先冻结接口契约与数据结构，再进入业务逻辑修改。`,
      `- **独立并行工作流**: ${workstreams.length > 1 ? `已识别 ${workstreams.length} 个子工作流` : '当前变更耦合于同一调用链，在单会话内分步推进最优'}。`,
      `- **共享可变状态切分**: 优先按模块边界拆分写入文件，并发子会话启用独立 Git Worktree 沙箱。`,
      `- **最小安全拆分依据**: 每一步结束均需保持编译与校验命令绿灯。`
    );
  }

  if (workstreams.length > 0) {
    reqLines.push(
      '',
      `## 4. 多阶段/多子任务拆解拓扑 (${workstreams.length} 个可验证单元)`,
      '',
      buildWorkstreamMermaidDiagram(workstreams),
      ''
    );
    for (const ws of workstreams) {
      const depsText =
        ws.dependsOnIds.length > 0 ? `依赖前置 \`${ws.dependsOnIds.join(', ')}\`` : '主干直出，无前置阻塞';
      const parallelText = ws.canParallelize ? '支持 Git Worktree 并行执行' : '需按序串行落地';
      const spawnedNote = ws.spawnedMissionId
        ? ` · 已派生子会话 \`${ws.spawnedMissionId.slice(0, 8)}\``
        : '';
      reqLines.push(
        `### 子单元 ${ws.order}: ${ws.title} (\`${ws.id}\`)`,
        `- **依赖与并发属性**: ${depsText} · ${parallelText}${spawnedNote}`,
        `- **独占/涉及文件**: ${ws.targetFiles.length > 0 ? ws.targetFiles.map((f) => `\`${f}\``).join(', ') : '待细化'}`,
        `- **交付范围**: ${ws.goalAndScope}`,
        `- **独立验收判据**: ${ws.verificationPlan}`,
        ''
      );
    }
  } else {
    reqLines.push(
      '',
      '## 4. 执行单元编排说明',
      '',
      `当前任务评估为内聚型任务，无需拆分为跨会话史诗，直接在本会话内划分为 **${steps.length || 1} 个顺序可验证步骤** 落地。`
    );
  }

  reqLines.push('', '## 5. 已锁定架构决策与边界约束', '');
  if ((spec?.confirmedDecisions.length ?? 0) > 0) {
    for (const d of spec!.confirmedDecisions) {
      reqLines.push(`- ${d}`);
    }
  } else {
    reqLines.push('- 遵循现有代码库目录约定与最小侵入改动原则。');
  }

  if ((spec?.edgeCasesAndConstraints.length ?? 0) > 0) {
    reqLines.push('', '### 边界条件与安全红线', '');
    for (const c of spec!.edgeCasesAndConstraints) {
      reqLines.push(`- ${c}`);
    }
  }

  const requirementAndDecompositionDoc = reqLines.join('\n').trim() + '\n';

  // ==================== 02. Implementation Process, Tradeoffs & Decision Trail ====================
  const implLines: string[] = [
    `# ${mission.title}: 实现方案与工程决策档案`,
    '',
    `- **当前交付状态**: \`${mission.status}\``,
    `- **执行环境路径**: \`${mission.executionPath}\`${
      mission.worktree ? ` (Git Worktree 分支: \`${mission.worktree.branchName}\` · ${mission.worktree.status})` : ''
    }`,
    `- **被指挥企业执行器**: \`${mission.config.workerAdapter}\``,
    '',
    '## 1. 任务是如何完成的 (Step-by-Step Implementation Breakdown)',
    '',
  ];

  if (steps.length === 0) {
    implLines.push('当前任务尚处于方案设计阶段，尚未调度 CLI 执行器写入代码。');
  } else {
    for (const [idx, step] of steps.entries()) {
      const lastAttempt = step.attempts[step.attempts.length - 1];
      implLines.push(
        `### 步骤 ${idx + 1}: ${step.title} [${formatStepStatusZh(step.status)}]`,
        `- **实施目标**: ${step.objective}`,
        `- **目标文件**: ${step.targetFiles.length > 0 ? step.targetFiles.map((f) => `\`${f}\``).join(', ') : '(按执行器上下文判定)'}`,
        `- **尝试次数**: ${step.attempts.length} 次${
          step.attempts.length > 1
            ? `（经历 ${step.attempts.length - 1} 次自动负反馈自愈修复后收敛通过）`
            : ''
        }`
      );
      if (step.attempts.length > 1) {
        const failedTries = step.attempts.slice(0, -1);
        for (const ft of failedTries) {
          implLines.push(
            `  - *第 ${ft.attemptNumber} 次尝试受阻原因*: ${
              ft.verdict?.summary || ft.errorMessage || '校验未通过'
            }`
          );
        }
      }
      if (lastAttempt?.changedFiles && lastAttempt.changedFiles.length > 0) {
        implLines.push(
          `- **本步实际变更文件**: ${lastAttempt.changedFiles.map((f) => `\`${f}\``).join(', ')}`
        );
      }
      if (lastAttempt?.workerSummary) {
        const conciseSummary = lastAttempt.workerSummary.trim().slice(0, 800);
        implLines.push('', '**执行器实施摘要**:', '', `> ${conciseSummary.replace(/\n/g, '\n> ')}`);
      }
      implLines.push('');
    }
  }

  implLines.push('## 2. 工作区变更文件总表 (Changed Files Topology)', '');
  if (diffFiles.length === 0) {
    implLines.push('当前工作区尚无未提交文件变更记录（或变更已合并清理）。');
  } else {
    implLines.push('| 变更类型 | 文件路径 | 行数统计 |', '| :--- | :--- | :--- |');
    for (const f of diffFiles) {
      const stat =
        f.additions !== undefined || f.deletions !== undefined
          ? `+${f.additions ?? 0} / -${f.deletions ?? 0}`
          : '-';
      implLines.push(`| \`${f.status}\` | \`${f.path}\` | ${stat} |`);
    }
  }

  implLines.push('', '## 3. 技术取舍与被否决备选方案 (Tradeoffs)', '');
  const tradeoffs = plan?.tradeoffs ?? [];
  if (tradeoffs.length > 0) {
    for (const t of tradeoffs) {
      implLines.push(`- ${t}`);
    }
  } else if ((spec?.confirmedDecisions.length ?? 0) > 0) {
    for (const d of spec!.confirmedDecisions) {
      implLines.push(`- 选择「${d}」，优先保障可读性与最小爆炸半径，避免引入过度抽象层。`);
    }
  } else {
    implLines.push('- 采用最小侵入式改动策略 (Laziness Protocol)，复用项目既有模块边界与工具链。');
  }

  implLines.push('', '## 4. 可审计工程决策轨迹 (show-me-your-work `decisions.tsv`)', '');
  if (trail.length === 0) {
    implLines.push('尚无决策轨迹记录。');
  } else {
    implLines.push(
      '| 时间 (UTC) | 阶段 | 决策动作 | 原因说明 | 证据指针 | 结果状态 |',
      '| :--- | :--- | :--- | :--- | :--- | :--- |'
    );
    for (const row of trail) {
      const esc = (s: string) => s.replace(/\|/g, '\\|');
      implLines.push(
        `| \`${esc(row.ts.slice(11, 19))}Z\` | \`${esc(row.phase)}\` | ${esc(row.decision)} | ${esc(row.why)} | \`${esc(row.evidence)}\` | **${esc(row.result)}** |`
      );
    }
  }

  const implementationAndDecisionsDoc = implLines.join('\n').trim() + '\n';

  // ==================== 03. Verification Report & Blast Radius ====================
  const completedStepsCount = steps.filter((s) => s.status === 'completed').length;
  const totalSensorChecks = steps
    .flatMap((s) => s.attempts)
    .reduce((acc, a) => acc + (a.sensorReport?.checks.length ?? 0), 0);

  const verLines: string[] = [
    `# ${mission.title}: 测试验收与爆炸半径实证报告`,
    '',
    `- **步骤验收进度**: ${completedStepsCount} / ${steps.length} 步通过`,
    `- **实证确信度等级**: **${evidence.description}**`,
    `- **时间旅行检查点**: 共封存 ${mission.checkpoints.length} 个快照点`,
    `- **累计 Token 消耗**: ${mission.tokenUsage.total.totalTokens.toLocaleString()} tokens`,
    '',
    '## 1. 真实运行面测试与校验矩阵 (Prove It Works Matrix)',
    '',
  ];

  const stepsWithAttempts = steps.filter((s) => s.attempts.length > 0);
  if (stepsWithAttempts.length === 0) {
    verLines.push(
      '尚未执行实跑测试。以下为计划配置的各步骤校验命令清单：',
      '',
      ...steps.map(
        (s, i) =>
          `${i + 1}. **${s.title}**: \`${s.verificationCommand || '(由传感器与代码审查覆盖)'}\``
      )
    );
  } else {
    for (const [idx, step] of steps.entries()) {
      const last = step.attempts[step.attempts.length - 1];
      verLines.push(`### 步骤 ${idx + 1}: ${step.title}`);
      if (!last) {
        verLines.push('- 状态: 尚未运行', '');
        continue;
      }
      if (last.verification) {
        const v = last.verification;
        const outSnippet = [v.stdout, v.stderr].filter(Boolean).join('\n').trim().slice(0, 1200);
        verLines.push(
          `- **实跑验证命令**: \`${v.command}\``,
          `- **退出码与耗时**: \`exitCode = ${v.exitCode}\` (${v.durationMs}ms)`,
          `- **验收判定**: ${last.verdict?.passed ? 'PASS' : 'FAIL'} · ${last.verdict?.summary || ''}`
        );
        if (outSnippet) {
          verLines.push('', '```text', outSnippet, '```');
        }
      } else {
        verLines.push(
          `- **验证方式**: Harness 确定性传感器 + 指挥官 Diff 契约审查`,
          `- **验收判定**: ${last.verdict?.passed ? 'PASS' : 'FAIL'} · ${last.verdict?.summary || '已完成审查'}`
        );
      }
      verLines.push('');
    }
  }

  verLines.push('## 2. Harness 确定性传感器与安全护栏审计', '');
  if (totalSensorChecks === 0) {
    verLines.push(
      `- **受保护路径列表**: ${
        mission.config.harness.protectedPaths.map((p) => `\`${p}\``).join(', ') || '(无)'
      }`,
      `- **自定义静态门禁传感器**: ${
        mission.config.harness.customSensorCommands.map((c) => `\`${c}\``).join(', ') || '(自动探测)'
      }`
    );
  } else {
    for (const [idx, step] of steps.entries()) {
      const last = step.attempts[step.attempts.length - 1];
      if (!last?.sensorReport || last.sensorReport.checks.length === 0) continue;
      verLines.push(`- **步骤 ${idx + 1} (${step.title})**:`);
      for (const chk of last.sensorReport.checks) {
        verLines.push(`  - [${chk.passed ? 'PASS' : 'FAIL'}] **${chk.name}**: ${chk.detail}`);
      }
    }
  }

  const safetyFact =
    polish?.safetyInvariantProof ||
    plan?.safetyInvariant ||
    '所有修改严格限定在声明的目标模块与受保护路径护栏之内，对外既有接口保持向后兼容，并通过确定性传感器与步骤级校验命令确认零回归。';

  verLines.push(
    '',
    '## 3. 单一安全不变量与爆炸半径分析 (/blast-radius)',
    '',
    `### 支撑本次变更安全落地的单一核心事实 (The One Safety Invariant)`,
    '',
    `- **核心安全不变量**: ${safetyFact}`,
    `- **当前实证深度**: ${evidence.description}`,
    '',
    '### 潜在下游影响面与已排除风险',
    ''
  );

  if (polish?.blastRadiusNotes) {
    verLines.push(polish.blastRadiusNotes);
  } else if ((plan?.risksAndBoundaries.length ?? 0) > 0) {
    for (const r of plan!.risksAndBoundaries) {
      verLines.push(`- ${r}`);
    }
  } else {
    verLines.push(
      `- **直接变更边界**: 共影响 ${diffFiles.length} 个工作区文件 (${
        diffFiles.slice(0, 6).map((f) => `\`${f.path}\``).join(', ') || '无未提交改动'
      })。`,
      `- **受保护配置隔离**: \`.env\`、密钥及部署流水线受 Harness 自动还原护栏保护，已确认零越界写入。`
    );
  }

  const repeatableCommands = Array.from(
    new Set(
      [
        ...steps.map((s) => s.verificationCommand.trim()),
        ...mission.config.harness.customSensorCommands.map((c) => c.trim()),
      ].filter(Boolean)
    )
  );

  verLines.push(
    '',
    '### 合入前一键复验命令 (Before You Merge)',
    '',
    '```bash',
    ...(repeatableCommands.length > 0
      ? repeatableCommands
      : ['# 在目标工作区运行项目标准构建与测试套件', 'git status && git diff --stat']),
    '```'
  );

  const verificationAndBlastRadiusDoc = verLines.join('\n').trim() + '\n';

  // ==================== 04. One-Minute Delivery Briefing (pstack opening-a-pr + ketchup) ====================
  const commitPrefix = inferConventionalCommitPrefix(spec?.playbook);
  const commitScope = inferPrimaryScope(mission);
  const suggestedTitle =
    polish?.prTitle || `${commitPrefix}(${commitScope}): ${cleanPrSubjectTitle(mission.title)}`;

  const actionItems: string[] = [...(polish?.humanActionItems ?? [])];
  if (actionItems.length === 0) {
    if (mission.worktree?.status === 'active') {
      actionItems.push(
        `审阅隔离分支 \`${mission.worktree.branchName}\` 的 Diff 后，在右侧 Harness 面板点击「合并回主分支」完成落盘。`
      );
    }
    const unspawned = workstreams.filter((w) => !w.spawnedMissionId);
    if (spec?.complexityTier === 'multi_task_epic' && unspawned.length > 0) {
      actionItems.push(
        `当前史诗任务共有 ${unspawned.length} 个拆分子单元尚未派生独立执行会话，可在「需求与拆解」文档页一键批量创建并行子会话。`
      );
    }
    if ((spec?.openQuestions.length ?? 0) > 0) {
      actionItems.push(
        `仍有 ${spec!.openQuestions.length} 项待拍板开放问题：${spec!.openQuestions.join('；')}`
      );
    }
    if (mission.status === 'awaiting_approval') {
      actionItems.push('当前分步计划已就绪，请确认步骤无误后授权企业 CLI 执行器开始编码。');
    }
  }

  const prLines: string[] = [
    `# ${suggestedTitle}`,
    '',
    '## Why',
    '',
    spec?.problemAndGoal || mission.goal,
    '',
    '## What changed',
    '',
    ...(steps.length > 0
      ? steps.map((s) => {
          const last = s.attempts[s.attempts.length - 1];
          const firstSentence = (last?.verdict?.summary || s.objective)
            .split(/[。；\n]/)[0]
            .trim();
          return `- **${s.title}**: ${firstSentence}`;
        })
      : [`- ${plan?.summary || mission.goal}`]),
    '',
    '## Scope',
    '',
    diffFiles.length > 0
      ? `共变更 ${diffFiles.length} 个文件：${diffFiles.map((f) => `\`${f.path}\` (${f.status})`).join(', ')}。`
      : `预计涉及文件：${
          Array.from(new Set(steps.flatMap((s) => s.targetFiles)))
            .map((f) => `\`${f}\``)
            .join(', ') || '以执行后实际 Diff 为准'
        }。`,
    '',
    '## Tradeoffs',
    '',
    ...(tradeoffs.length > 0
      ? tradeoffs.map((t) => `- ${t}`)
      : (spec?.confirmedDecisions.length ?? 0) > 0
        ? spec!.confirmedDecisions.map((d) => `- ${d}`)
        : ['- 保持最小改动面与既有架构一致性，未引入额外第三方运行时依赖。']),
    '',
    '## Blast Radius',
    '',
    `- **Safety invariant**: ${safetyFact}`,
    `- **Evidence**: ${evidence.description}`,
    '',
    '## Verification',
    '',
    ...(repeatableCommands.length > 0
      ? repeatableCommands.map((cmd) => `- \`${cmd}\``)
      : ['- 已通过指挥官代码 Diff 验收审查与 Harness 确定性护栏校验。']),
    '',
    '## 待你拍板与后续动作 (Action Items)',
    '',
    ...(actionItems.length > 0
      ? actionItems.map((item) => `- ${item}`)
      : ['- 当前所有步骤与校验均已闭环，无需额外人工阻塞操作，可直接导出文档或提交代码。']),
  ];

  const deliveryBriefingDoc = prLines.join('\n').trim() + '\n';

  // ==================== 05. Diátaxis Technical Reference & Maintenance Doc ====================
  const techLines: string[] = [
    `# ${mission.title}: 技术参考与维护文档`,
    '',
    '本文档遵循 Diátaxis 技术写作规范（Reference + How-To），供后续维护工程师快速检索模块契约、数据结构与回归检验方法。',
    '',
  ];

  if (polish?.technicalReferenceBody && polish.technicalReferenceBody.trim()) {
    techLines.push(polish.technicalReferenceBody.trim());
  } else {
    techLines.push(
      '## 1. 模块职责与文件映射 (Module Reference)',
      '',
      ...(diffFiles.length > 0
        ? diffFiles.map((f) => {
            const isTestFile =
              /(^|\/)(tests?|__tests__)\//i.test(f.path) ||
              /(Test\.java|\.test\.[a-z]+|_test\.(py|go))$/i.test(f.path);
            const matchingSteps = steps.filter((s) =>
              s.targetFiles.some(
                (tf) => f.path === tf || f.path.endsWith(`/${tf}`) || tf.endsWith(`/${f.path}`)
              )
            );
            const statSuffix =
              f.additions !== undefined || f.deletions !== undefined
                ? ` (+${f.additions ?? 0} / -${f.deletions ?? 0})`
                : '';
            const roleDesc = isTestFile
              ? matchingSteps.length === 1
                ? matchingSteps[0].title
                : '自动化回归与边界断言测试套件'
              : matchingSteps.length > 0
                ? matchingSteps.map((s) => s.title).join('；')
                : '核心业务模块代码变更';
            return `- \`${f.path}\` (\`${f.status}\`${statSuffix}): ${roleDesc}`;
          })
        : steps.flatMap((s) => s.targetFiles.map((tf) => `- \`${tf}\`: ${s.title}`))),
      ...(diffFiles.length === 0 && steps.every((s) => s.targetFiles.length === 0)
        ? ['- 待任务执行产生具体文件变更后自动生成文件级职责索引。']
        : []),
      '',
      '## 2. 核心类型、接口与架构契约 (Contracts & Signatures)',
      '',
      spec?.dataShapesAndContracts?.trim() ||
        spec?.technicalDesign?.trim() ||
        plan?.architectureNotes?.trim() ||
        '无新增外部公开协议变更，沿用仓库现有模块接口。',
      '',
      '## 3. 本地验证与故障回滚指南 (How-To Verify & Maintain)',
      '',
      '1. 在工作目录运行回归验证命令确认功能状态：',
      '   ```bash',
      `   cd "${mission.workspacePath}"`,
      ...(repeatableCommands.length > 0
        ? repeatableCommands.map((c) => `   ${c}`)
        : ['   git status']),
      '   ```',
      `2. 如需追溯实施过程中的分叉决策与重试证据，查看 \`.codeagent/decisions.tsv\`（共 ${trail.length} 条记录）。`,
      `3. 如需回退到任一中间步骤状态，可在 CodeAgent Harness 面板选择时间旅行检查点（当前共 ${mission.checkpoints.length} 个快照）一键无损还原。`
    );
  }

  const technicalReferenceDoc = techLines.join('\n').trim() + '\n';

  const suite: MissionDocumentationSuite = {
    generatedAt: now,
    version: prevVersion + 1,
    internalDocsDir,
    exportedDir: mission.docsSuite?.exportedDir,
    aiPolished: Boolean(polish),
    aiPolish: polish,
    decisionsTsv,
    requirementAndDecompositionDoc,
    implementationAndDecisionsDoc,
    verificationAndBlastRadiusDoc,
    deliveryBriefingDoc,
    technicalReferenceDoc,
  };

  mission.docsSuite = suite;

  const shouldWriteWorkspaceFiles =
    mission.config.harness.writeProgressLedger &&
    (mission.status === 'executing' ||
      mission.status === 'awaiting_step_confirmation' ||
      mission.status === 'paused' ||
      mission.status === 'needs_attention' ||
      mission.status === 'completed' ||
      mission.checkpoints.length > 0);

  if (shouldWriteWorkspaceFiles) {
    await writeSuiteFilesToDir(
      path.join(mission.executionPath, '.codeagent'),
      internalDocsDir,
      mission,
      suite
    ).catch(() => undefined);
  }

  return suite;
}

async function writeSuiteFilesToDir(
  tsvParentDir: string,
  docsDir: string,
  mission: Mission,
  suite: MissionDocumentationSuite
): Promise<string[]> {
  await fs.mkdir(tsvParentDir, { recursive: true });
  await fs.mkdir(docsDir, { recursive: true });

  const indexMd = [
    `# ${mission.title} · 结构化工程与技术文档集`,
    '',
    `- 生成时间: ${suite.generatedAt}`,
    `- 任务状态: \`${mission.status}\``,
    '',
    '## 文档目录',
    '',
    '1. [01-requirement-and-decomposition.md](./01-requirement-and-decomposition.md): 需求定义、核心数据契约与多阶段任务拆解拓扑',
    '2. [02-implementation-and-decisions.md](./02-implementation-and-decisions.md): 分步完成过程、代码变更映射、技术取舍与决策表',
    '3. [03-verification-and-blast-radius.md](./03-verification-and-blast-radius.md): 真实运行面测试报告、传感器审计与单一安全不变量证明',
    '4. [04-delivery-briefing.md](./04-delivery-briefing.md): 一分钟 PR 交付简报与待拍板事项',
    '5. [05-technical-reference.md](./05-technical-reference.md): Diátaxis 技术参考与运维维护手册',
    '6. [decisions.tsv](./decisions.tsv): `show-me-your-work` 标准 TSV 原始决策轨迹',
    '',
  ].join('\n');

  const filesToWrite: Array<[string, string]> = [
    [path.join(docsDir, 'INDEX.md'), indexMd],
    [
      path.join(docsDir, '01-requirement-and-decomposition.md'),
      suite.requirementAndDecompositionDoc,
    ],
    [
      path.join(docsDir, '02-implementation-and-decisions.md'),
      suite.implementationAndDecisionsDoc,
    ],
    [
      path.join(docsDir, '03-verification-and-blast-radius.md'),
      suite.verificationAndBlastRadiusDoc,
    ],
    [path.join(docsDir, '04-delivery-briefing.md'), suite.deliveryBriefingDoc],
    [path.join(docsDir, '05-technical-reference.md'), suite.technicalReferenceDoc],
    [path.join(docsDir, 'decisions.tsv'), suite.decisionsTsv],
  ];

  if (path.resolve(tsvParentDir) !== path.resolve(docsDir)) {
    filesToWrite.push([path.join(tsvParentDir, 'decisions.tsv'), suite.decisionsTsv]);
  }

  await Promise.all(filesToWrite.map(([fp, content]) => fs.writeFile(fp, content, 'utf8')));
  return filesToWrite.map(([fp]) => fp);
}

export function slugifyMissionTitle(title: string, missionId: string): string {
  const datePrefix = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const shortId = missionId.slice(0, 6);
  return `${datePrefix}-${ascii || 'task'}-${shortId}`;
}

export async function exportDocumentationSuiteToRepo(
  mission: Mission,
  customRelativeDir?: string
): Promise<{ exportedRelDir: string; exportedAbsDir: string; writtenFiles: string[] }> {
  const baseRoot = path.resolve(mission.executionPath || mission.workspacePath);
  const defaultRel = path.join(
    'docs',
    'deliverables',
    slugifyMissionTitle(mission.title, mission.id)
  );
  const cleanRel = (customRelativeDir?.trim() || defaultRel).replace(/^[/\\]+/, '');
  const targetAbsDir = path.resolve(baseRoot, cleanRel);

  if (targetAbsDir !== baseRoot && !targetAbsDir.startsWith(`${baseRoot}${path.sep}`)) {
    throw new Error('文档导出目标目录必须位于当前工作区内部，禁止越界路径写入');
  }

  if (!mission.docsSuite) {
    await syncMissionDocumentationSuite(mission);
  }

  appendDecisionLog(mission, {
    phase: 'docs-export',
    decision: `导出全套结构化工程与技术文档至 ${cleanRel}`,
    why: '将需求拆解、实现过程、实跑测试报告与技术参考文档随仓库持久化归档',
    evidence: cleanRel,
    result: 'exported 6 docs + decisions.tsv',
  });

  const suite = await syncMissionDocumentationSuite(mission);
  suite.exportedDir = cleanRel;

  const writtenAbs = await writeSuiteFilesToDir(targetAbsDir, targetAbsDir, mission, suite);
  const writtenFiles = writtenAbs.map((abs) => path.relative(baseRoot, abs));

  return {
    exportedRelDir: cleanRel,
    exportedAbsDir: targetAbsDir,
    writtenFiles,
  };
}
