import type {
  FaultLayer,
  ForensicIncident,
  IncidentSeverity,
  Mission,
  MissionCheckpoint,
  MissionForensicsReport,
  StepForensicTrace,
} from '../../shared/types.js';

export function computeMissionAnomalyCounters(mission: Mission): {
  retryCount: number;
  anomalyCount: number;
  unresolvedAnomalyCount: number;
  lastAnomalySummary?: string;
} {
  const steps = mission.plan?.steps ?? [];
  let retryCount = 0;
  let anomalyCount = 0;
  let unresolvedAnomalyCount = 0;
  let lastAnomalySummary: string | undefined;

  for (const step of steps) {
    if (step.attempts.length > 1) {
      retryCount += step.attempts.length - 1;
    }
    const stepResolved = step.status === 'completed' || step.status === 'skipped';
    for (const att of step.attempts) {
      const sensorFailed = Boolean(att.sensorReport && !att.sensorReport.passed);
      const verifyFailed = Boolean(att.verification && att.verification.exitCode !== 0);
      const verdictFailed = Boolean(att.verdict && !att.verdict.passed);
      const hasErr = Boolean(att.errorMessage);
      if (sensorFailed || verifyFailed || verdictFailed || hasErr) {
        anomalyCount += 1;
        if (!stepResolved) {
          unresolvedAnomalyCount += 1;
        }
        lastAnomalySummary =
          att.verdict?.summary ||
          att.errorMessage ||
          (verifyFailed ? `校验命令退出码 ${att.verification?.exitCode}` : '传感器拦截');
      }
    }
  }

  for (const evt of mission.events ?? []) {
    if (evt.kind === 'error' || evt.kind === 'circuit_breaker') {
      anomalyCount += 1;
      if (mission.status === 'failed' || mission.status === 'needs_attention') {
        unresolvedAnomalyCount += 1;
      }
      lastAnomalySummary = evt.detail || evt.title;
    }
  }

  return {
    retryCount,
    anomalyCount,
    unresolvedAnomalyCount,
    lastAnomalySummary: lastAnomalySummary?.slice(0, 120),
  };
}

function buildCliResumeCommand(
  adapterId: string,
  threadId: string | undefined,
  executionPath: string
): string | undefined {
  if (!threadId) return undefined;
  const quotedDir = JSON.stringify(executionPath);
  if (adapterId === 'agy') {
    return `cd ${quotedDir} && agy --conversation ${threadId}`;
  }
  if (adapterId === 'codex') {
    return `cd ${quotedDir} && codex resume ${threadId}`;
  }
  if (adapterId === 'claude') {
    return `cd ${quotedDir} && claude --resume ${threadId}`;
  }
  return `cd ${quotedDir} # Session ID: ${threadId}`;
}

function findPreStepCheckpoint(
  checkpoints: MissionCheckpoint[],
  stepIndex: number
): MissionCheckpoint | undefined {
  const candidates = checkpoints.filter((c) => c.stepIndex < stepIndex);
  return candidates.length > 0 ? candidates[candidates.length - 1] : checkpoints[0];
}

export function formatFaultLayerLabel(layer: FaultLayer): string {
  switch (layer) {
    case 'spec_or_prompt':
      return '需求契约与指令下发层';
    case 'worker_cli':
      return 'CLI 执行器与工具运行层';
    case 'harness_sensor':
      return 'Harness 确定性传感器护栏层';
    case 'verification_test':
      return '实跑测试与断言验证层';
    case 'commander_acceptance':
      return '指挥官 Diff 验收与熔断层';
    case 'system_runtime':
      return '系统环境与模型通信层';
  }
}

export function buildMissionForensicsReport(mission: Mission): MissionForensicsReport {
  const now = new Date().toISOString();
  const steps = mission.plan?.steps ?? [];
  const checkpoints = mission.checkpoints ?? [];
  const incidents: ForensicIncident[] = [];
  const stepTraces: StepForensicTrace[] = [];

  let totalAttempts = 0;
  let totalRetries = 0;
  let sensorInterceptCount = 0;

  for (const [sIdx, step] of steps.entries()) {
    const preCp = findPreStepCheckpoint(checkpoints, sIdx);
    const postCp = checkpoints.find((c) => c.stepId === step.id || c.stepIndex === sIdx);
    const stepResolved = step.status === 'completed' || step.status === 'skipped';

    if (step.attempts.length > 1) {
      totalRetries += step.attempts.length - 1;
    }

    const mappedAttempts: StepForensicTrace['attempts'] = [];

    for (const [aIdx, att] of step.attempts.entries()) {
      totalAttempts += 1;
      const prevAtt = aIdx > 0 ? step.attempts[aIdx - 1] : undefined;
      const durationMs =
        att.startedAt && att.finishedAt
          ? Math.max(0, new Date(att.finishedAt).getTime() - new Date(att.startedAt).getTime())
          : undefined;

      const cliResumeCommand = buildCliResumeCommand(
        att.workerAdapter,
        att.threadId,
        mission.executionPath
      );
      const localReproTestCommand = step.verificationCommand
        ? `cd ${JSON.stringify(mission.executionPath)} && ${step.verificationCommand}`
        : undefined;

      const failedSensors =
        att.sensorReport?.checks
          .filter((c) => !c.passed)
          .map((c) => `${c.name}: ${c.detail}`) ?? [];
      const revertedProtectedFiles = att.sensorReport?.revertedProtectedFiles ?? [];
      if (failedSensors.length > 0 || revertedProtectedFiles.length > 0) {
        sensorInterceptCount += 1;
      }

      const verOut = att.verification
        ? [att.verification.stdout, att.verification.stderr].filter(Boolean).join('\n').trim()
        : undefined;

      // Compute concise feedback diff between previous attempt prompt and retry prompt
      let promptDiffFromPrevAttempt: string | undefined;
      if (prevAtt && att.dispatchedPrompt !== prevAtt.dispatchedPrompt) {
        const retryMarkerIdx = att.dispatchedPrompt.indexOf('未通过门禁');
        const resumeMarkerIdx = att.dispatchedPrompt.indexOf('负反馈');
        const idx = retryMarkerIdx >= 0 ? retryMarkerIdx : resumeMarkerIdx;
        promptDiffFromPrevAttempt =
          idx >= 0
            ? att.dispatchedPrompt.slice(Math.max(0, idx - 20), idx + 1200)
            : `相比第 ${prevAtt.attemptNumber} 次尝试新增了负反馈纠偏上下文 (${
                att.dispatchedPrompt.length - prevAtt.dispatchedPrompt.length
              } 字符差异)`;
      }

      mappedAttempts.push({
        attemptNumber: att.attemptNumber,
        startedAt: att.startedAt,
        finishedAt: att.finishedAt,
        durationMs,
        workerAdapter: att.workerAdapter,
        threadId: att.threadId,
        cliResumeCommand,
        localReproTestCommand,
        dispatchedPrompt: att.dispatchedPrompt,
        promptDiffFromPrevAttempt,
        workerSummary: att.workerSummary,
        commandsRun: att.commandsRun,
        changedFiles: att.changedFiles,
        sensorPassed: att.sensorReport ? att.sensorReport.passed : true,
        failedSensors,
        revertedProtectedFiles,
        verificationExitCode: att.verification?.exitCode,
        verificationOutput: verOut,
        verdictPassed: att.verdict?.passed,
        verdictSummary: att.verdict?.summary,
        verdictIssues: att.verdict?.issues ?? [],
        correctiveInstruction: att.verdict?.correctiveInstruction,
        errorFingerprint: att.errorFingerprint,
        errorMessage: att.errorMessage,
      });

      // Classify root-cause incident if this attempt failed any gate!
      const severity: IncidentSeverity = stepResolved
        ? 'recovered'
        : step.status === 'failed' || mission.status === 'needs_attention'
          ? 'critical'
          : 'warning';

      if (att.errorMessage) {
        incidents.push({
          id: `inc-${step.id}-try${att.attemptNumber}-cli`,
          timestamp: att.finishedAt || att.startedAt,
          severity,
          layer: 'worker_cli',
          stepId: step.id,
          stepIndex: sIdx,
          stepTitle: step.title,
          attemptNumber: att.attemptNumber,
          title: `步骤 ${sIdx + 1} (第 ${att.attemptNumber} 次尝试) CLI 执行器进程报错`,
          evidence: att.errorMessage.slice(0, 240),
          outputExcerpt: att.workerSummary?.slice(0, 1200),
          errorFingerprint: att.errorFingerprint,
          threadId: att.threadId,
          safeRollbackCheckpointId: preCp?.id,
          safeRollbackCheckpointLabel: preCp?.label,
          resolutionHint: stepResolved
            ? '已在后续重试班次中自动恢复通过。'
            : cliResumeCommand
              ? `可在本地终端执行 \`${cliResumeCommand}\` 进入该 CLI 会话排查环境或认证错误，或在检查点回滚后重试。`
              : '请检查「执行器中心」CLI 二进制路径、登录授权状态或网络沙箱权限。',
        });
      } else if (failedSensors.length > 0) {
        incidents.push({
          id: `inc-${step.id}-try${att.attemptNumber}-sensor`,
          timestamp: att.finishedAt || att.startedAt,
          severity,
          layer: 'harness_sensor',
          stepId: step.id,
          stepIndex: sIdx,
          stepTitle: step.title,
          attemptNumber: att.attemptNumber,
          title: `步骤 ${sIdx + 1} (第 ${att.attemptNumber} 次尝试) 被 Harness 确定性传感器拦截`,
          evidence: failedSensors.join(' | ').slice(0, 280),
          outputExcerpt:
            revertedProtectedFiles.length > 0
              ? `已自动还原受保护文件: ${revertedProtectedFiles.join(', ')}`
              : undefined,
          errorFingerprint: att.errorFingerprint,
          threadId: att.threadId,
          safeRollbackCheckpointId: preCp?.id,
          safeRollbackCheckpointLabel: preCp?.label,
          resolutionHint: stepResolved
            ? '传感器负反馈注入后，执行器已在下一轮尝试中修正违规改动。'
            : '请检查是否存在静态类型错误、Git 冲突标记、硬编码密钥或误改受保护路径。',
        });
      } else if (att.verification && att.verification.exitCode !== 0) {
        incidents.push({
          id: `inc-${step.id}-try${att.attemptNumber}-verify`,
          timestamp: att.finishedAt || att.startedAt,
          severity,
          layer: 'verification_test',
          stepId: step.id,
          stepIndex: sIdx,
          stepTitle: step.title,
          attemptNumber: att.attemptNumber,
          title: `步骤 ${sIdx + 1} (第 ${att.attemptNumber} 次尝试) 实跑验证命令未通过 (exit ${att.verification.exitCode})`,
          evidence: `${att.verification.command} -> exitCode=${att.verification.exitCode}`,
          outputExcerpt: verOut?.slice(0, 1600),
          errorFingerprint: att.errorFingerprint,
          threadId: att.threadId,
          safeRollbackCheckpointId: preCp?.id,
          safeRollbackCheckpointLabel: preCp?.label,
          resolutionHint: stepResolved
            ? `已通过自动负反馈重试修复测试断言并通过校验。`
            : localReproTestCommand
              ? `可在终端复制执行 \`${localReproTestCommand}\` 本地复现失败断言，或在左侧对话补充修复思路。`
              : '请查看下方测试输出堆栈并在对话中指导指挥官修正边界实现。',
        });
      } else if (att.verdict && !att.verdict.passed) {
        incidents.push({
          id: `inc-${step.id}-try${att.attemptNumber}-verdict`,
          timestamp: att.finishedAt || att.startedAt,
          severity,
          layer: 'commander_acceptance',
          stepId: step.id,
          stepIndex: sIdx,
          stepTitle: step.title,
          attemptNumber: att.attemptNumber,
          title: `步骤 ${sIdx + 1} (第 ${att.attemptNumber} 次尝试) 被指挥官契约验收打回`,
          evidence: att.verdict.summary,
          outputExcerpt: [
            ...att.verdict.issues.map((i) => `- ${i}`),
            att.verdict.correctiveInstruction
              ? `纠偏指令: ${att.verdict.correctiveInstruction}`
              : '',
          ]
            .filter(Boolean)
            .join('\n'),
          errorFingerprint: att.errorFingerprint,
          threadId: att.threadId,
          safeRollbackCheckpointId: preCp?.id,
          safeRollbackCheckpointLabel: preCp?.label,
          resolutionHint: stepResolved
            ? '执行器已按指挥官纠偏指令补齐缺失契约并通过复验。'
            : '说明代码虽可编译但未完全满足冻结 Spec 契约；可在对话框微调验收标准或指导执行器补全逻辑。',
        });
      }
    }

    stepTraces.push({
      stepId: step.id,
      stepIndex: sIdx,
      title: step.title,
      status: step.status,
      verificationCommand: step.verificationCommand,
      targetFiles: step.targetFiles,
      preStepCheckpoint: preCp,
      postStepCheckpoint: postCp,
      attempts: mappedAttempts,
    });
  }

  // Integrate pstack Hillclimb scientific experiment iterations into forensics telemetry!
  if (mission.hillclimb && mission.hillclimb.iterations.length > 0) {
    const hc = mission.hillclimb;
    const unit = hc.config.metricUnit ? ` ${hc.config.metricUnit}` : '';
    const baseCp = checkpoints.find((c) => c.id === hc.baselineCheckpointId) ?? checkpoints[0];
    const bestCp = checkpoints.find((c) => c.id === hc.bestCheckpointId) ?? baseCp;

    const hcAttempts: StepForensicTrace['attempts'] = hc.iterations.map((it) => {
      totalAttempts += 1;
      if (it.verdict === 'reverted') {
        incidents.push({
          id: `inc-hc-iter-${it.iteration}`,
          timestamp: it.timestamp,
          severity: 'recovered',
          layer: !it.testsPassed ? 'verification_test' : 'commander_acceptance',
          stepIndex: 0,
          stepTitle: `Hillclimb 第 ${it.iteration} 轮实验`,
          attemptNumber: it.iteration,
          title: `Hillclimb 第 ${it.iteration} 轮假设未达标或劣化，已自动回滚至最优基线`,
          evidence: `[${it.limiter}] ${it.beforeMedian}${unit} -> ${
            it.afterStats ? `${it.afterStats.median}${unit}` : 'ERR'
          }`,
          outputExcerpt: `假设: ${it.hypothesis}\n裁决: ${it.verdictReason}`,
          safeRollbackCheckpointId: bestCp?.id,
          safeRollbackCheckpointLabel: bestCp?.label,
          resolutionHint: 'pstack Hillclimb 已自动回滚该轮无增益变更，保持代码树处于已知最优绿灯快照。',
        });
      }
      return {
        attemptNumber: it.iteration,
        startedAt: it.timestamp,
        finishedAt: it.timestamp,
        durationMs: it.durationMs,
        workerAdapter: mission.config.workerAdapter,
        localReproTestCommand: `cd ${JSON.stringify(mission.executionPath)} && ${hc.config.benchmarkCommand}`,
        dispatchedPrompt: `[Hillclimb #${it.iteration} 单假设实验]\n瓶颈 (Limiter): ${it.limiter}\n假设 (Hypothesis): ${it.hypothesis}`,
        workerSummary: it.changeSummary,
        commandsRun: 1,
        changedFiles: it.changedFiles,
        sensorPassed: true,
        failedSensors: [],
        revertedProtectedFiles: [],
        verificationExitCode: it.testsPassed ? 0 : 1,
        verdictPassed: it.verdict === 'kept',
        verdictSummary: `${it.verdict === 'kept' ? 'KEPT 保留' : 'REVERTED 自动回滚'}: ${it.verdictReason}`,
        verdictIssues: it.verdict === 'reverted' ? [it.verdictReason] : [],
      };
    });

    const hasExecutedRegularSteps = stepTraces.some((st) => st.attempts.length > 0);
    const hcStepTrace: StepForensicTrace = {
      stepId: 'hillclimb-loop',
      stepIndex: hasExecutedRegularSteps ? stepTraces.length : 0,
      title: `pstack Hillclimb 科学爬山实验 (${hc.config.metricName})`,
      status: hc.status === 'completed' ? 'completed' : 'running',
      verificationCommand: hc.config.benchmarkCommand,
      targetFiles: [],
      preStepCheckpoint: baseCp,
      postStepCheckpoint: bestCp,
      attempts: hcAttempts,
    };

    if (!hasExecutedRegularSteps) {
      stepTraces.splice(0, stepTraces.length, hcStepTrace);
    } else {
      stepTraces.push(hcStepTrace);
    }
  }

  let failedCommandCount = 0;
  let circuitBreakerTrips = 0;

  for (const evt of mission.events ?? []) {
    if (
      evt.kind === 'worker_command' &&
      evt.exitCode !== null &&
      evt.exitCode !== undefined &&
      evt.exitCode !== 0
    ) {
      failedCommandCount += 1;
    }
    if (evt.kind === 'circuit_breaker') {
      circuitBreakerTrips += 1;
      incidents.push({
        id: `inc-cb-${evt.id}`,
        timestamp: evt.timestamp,
        severity: mission.status === 'completed' ? 'recovered' : 'critical',
        layer: 'commander_acceptance',
        stepId: evt.stepId,
        title: evt.title,
        evidence: evt.detail || '连续命中相同错误指纹或达到 Token 预算上限触发熔断保护',
        resolutionHint:
          '熔断器阻止了无效空转消耗；建议先一键回滚至故障前检查点，在左侧对话室重新审视架构前提 (Attack the Premise) 后再执行。',
      });
    } else if (evt.kind === 'error') {
      incidents.push({
        id: `inc-err-${evt.id}`,
        timestamp: evt.timestamp,
        severity: mission.status === 'completed' ? 'recovered' : 'critical',
        layer: 'system_runtime',
        stepId: evt.stepId,
        title: evt.title,
        evidence: evt.detail || '系统或模型接口调用异常',
        resolutionHint:
          '请检查顶部「模型与 Token」API Key 额度/网络连通性，或切换为本地 CLI 只读推理引擎。',
      });
    }
  }

  incidents.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  const hasCritical = incidents.some((i) => i.severity === 'critical');
  const hasWarning = incidents.some((i) => i.severity === 'warning');
  const hasRecovered = incidents.some((i) => i.severity === 'recovered');

  const healthStatus: MissionForensicsReport['healthStatus'] = hasCritical
    ? 'blocked'
    : hasWarning
      ? 'degraded'
      : hasRecovered || totalRetries > 0
        ? 'self_healed'
        : 'healthy';

  const postmortemLines: string[] = [
    `# ${mission.title} · 全链路问题追溯与黑匣子诊断报告`,
    '',
    `- **会话 ID**: \`${mission.id}\``,
    `- **工作区路径**: \`${mission.workspacePath}\``,
    `- **当前执行路径**: \`${mission.executionPath}\`${
      mission.worktree ? ` (Worktree: \`${mission.worktree.branchName}\` · ${mission.worktree.status})` : ''
    }`,
    `- **当前状态**: \`${mission.status}\` · **健康评级**: \`${healthStatus}\``,
    `- **统计指标**: 总班次尝试 ${totalAttempts} 次 · 自动重试 ${totalRetries} 次 · 非零退出终端命令 ${failedCommandCount} 次 · 传感器拦截 ${sensorInterceptCount} 次 · 熔断 ${circuitBreakerTrips} 次`,
    '',
    '## 1. 异常与故障定界清单 (Root-Cause Incidents)',
    '',
  ];

  if (incidents.length === 0) {
    postmortemLines.push('本次任务全链路零异常、零重试，所有传感器门禁与实跑测试均一次通过。');
  } else {
    for (const inc of incidents) {
      postmortemLines.push(
        `### [${inc.severity.toUpperCase()}] ${inc.title}`,
        `- **发生时间**: ${inc.timestamp}`,
        `- **故障归因层**: ${formatFaultLayerLabel(inc.layer)} (\`${inc.layer}\`)`,
        `- **核心证据**: \`${inc.evidence}\``,
        ...(inc.errorFingerprint ? [`- **错误去重指纹**: \`${inc.errorFingerprint}\``] : []),
        ...(inc.threadId ? [`- **CLI 会话 ID**: \`${inc.threadId}\``] : []),
        ...(inc.safeRollbackCheckpointLabel
          ? [`- **安全回滚锚点**: ${inc.safeRollbackCheckpointLabel} (\`${inc.safeRollbackCheckpointId}\`)`]
          : []),
        `- **排查与处置建议**: ${inc.resolutionHint}`,
        ...(inc.outputExcerpt ? ['', '```text', inc.outputExcerpt, '```'] : []),
        ''
      );
    }
  }

  postmortemLines.push('', '## 2. 逐步骤班次黑匣子记录 (Step & Attempt Black-Box)', '');
  for (const st of stepTraces) {
    postmortemLines.push(
      `### 步骤 ${st.stepIndex + 1}: ${st.title} (\`${st.status}\`)`,
      `- **预设验证命令**: \`${st.verificationCommand || '(传感器与 Diff 验收)'}\``,
      `- **回滚前锚点**: ${st.preStepCheckpoint ? `${st.preStepCheckpoint.label} (\`${st.preStepCheckpoint.id}\`)` : '无'}`,
      ''
    );
    for (const att of st.attempts) {
      postmortemLines.push(
        `#### 尝试 #${att.attemptNumber} (${att.workerAdapter}${att.threadId ? ` · session=${att.threadId}` : ''})`,
        `- **变更文件**: ${att.changedFiles.map((f) => `\`${f}\``).join(', ') || '(无)'}`,
        `- **验证退出码**: \`${att.verificationExitCode ?? 'n/a'}\` · **传感器**: \`${att.sensorPassed ? 'PASS' : 'FAIL'}\` · **验收结论**: ${att.verdictSummary || att.errorMessage || '执行中'}`,
        ...(att.cliResumeCommand ? [`- **本地续接复现命令**: \`${att.cliResumeCommand}\``] : []),
        ''
      );
    }
  }

  return {
    missionId: mission.id,
    generatedAt: now,
    healthStatus,
    totalAttempts,
    totalRetries,
    failedCommandCount,
    sensorInterceptCount,
    circuitBreakerTrips,
    incidents,
    stepTraces,
    postmortemMarkdown: postmortemLines.join('\n').trim() + '\n',
  };
}
