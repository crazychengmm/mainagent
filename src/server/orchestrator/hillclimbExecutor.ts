import crypto from 'node:crypto';
import type {
  HarnessConfig,
  HillclimbConfig,
  HillclimbIterationRecord,
  HillclimbRunState,
  Mission,
  TokenCallRecord,
} from '../../shared/types.js';
import type { AdapterRegistry } from '../adapters/registry.js';
import type { CheckpointManager } from '../harness/checkpointManager.js';
import {
  appendDecisionLog,
  syncMissionDocumentationSuite,
} from '../harness/docSuiteGenerator.js';
import {
  buildHillclimbWorkerPrompt,
  evaluateHillclimbKeepOrRevert,
  isHillclimbTargetReached,
  runMultiSampleBenchmark,
  syncHillclimbTsvLedger,
} from '../harness/hillclimbRunner.js';
import { runBackpressureSensorPipeline } from '../harness/sensorAndGuardrail.js';
import type { MissionStore } from '../store/missionStore.js';
import type { TokenStore } from '../store/tokenStore.js';
import {
  buildWorkspaceContextSummary,
  captureWorkspaceBaseline,
  captureWorkspaceDiff,
  readReferencedWorkspaceFiles,
  runVerificationCommand,
  searchWorkspaceFiles,
  type WorkspaceBaseline,
} from '../workspace/workspaceInspector.js';
import type { CommanderBrain } from './commanderBrain.js';

export function normalizeHillclimbConfig(
  rawConfig: Partial<HillclimbConfig> & { benchmarkCommand: string }
): HillclimbConfig {
  const benchmarkCommand = rawConfig.benchmarkCommand.trim();
  if (!benchmarkCommand) {
    throw new Error('请填写可重复运行的基准测量命令 (Benchmark Command)');
  }
  return {
    metricName: (rawConfig.metricName || '核心性能指标').trim(),
    metricUnit: (rawConfig.metricUnit || 'ms').trim(),
    direction: rawConfig.direction === 'higher_is_better' ? 'higher_is_better' : 'lower_is_better',
    benchmarkCommand,
    metricPattern: (rawConfig.metricPattern || '').trim(),
    regressionGateCommand: (rawConfig.regressionGateCommand || '').trim(),
    frozenBenchmarkPaths: (rawConfig.frozenBenchmarkPaths ?? [])
      .map((p) => p.trim())
      .filter(Boolean),
    sampleRuns: Math.max(1, Math.min(9, Math.round(rawConfig.sampleRuns ?? 3))),
    minImprovementPct: Math.max(0.1, Number(rawConfig.minImprovementPct ?? 1.5)),
    maxIterations: Math.max(1, Math.min(12, Math.round(rawConfig.maxIterations ?? 3))),
    minIterationsFloor: Math.max(1, Math.round(rawConfig.minIterationsFloor ?? 1)),
    targetValue:
      rawConfig.targetValue !== undefined && Number.isFinite(Number(rawConfig.targetValue))
        ? Number(rawConfig.targetValue)
        : undefined,
  };
}

export interface HillclimbLoopDeps {
  missionId: string;
  signal: AbortSignal;
  missionStore: MissionStore;
  adapters: AdapterRegistry;
  brain: CommanderBrain;
  checkpointManager: CheckpointManager;
  tokenStore: TokenStore;
  ensureBaseline: (missionId: string, executionPath: string) => Promise<WorkspaceBaseline>;
  getBaseline: (missionId: string) => WorkspaceBaseline | undefined;
  appendTokenRecord: (mission: Mission, record: TokenCallRecord | undefined) => Promise<void>;
  requireMission: (missionId: string) => Promise<Mission>;
  onFinishBeforeSave: () => void;
}

export async function executeHillclimbLoop(deps: HillclimbLoopDeps): Promise<void> {
  const {
    missionId,
    signal,
    missionStore,
    adapters,
    brain,
    checkpointManager,
    tokenStore,
    ensureBaseline,
    getBaseline,
    appendTokenRecord,
    requireMission,
    onFinishBeforeSave,
  } = deps;

  let mission = await requireMission(missionId);
  const hc = mission.hillclimb;
  if (!hc) return;
  const cfg = hc.config;
  const unit = cfg.metricUnit ? ` ${cfg.metricUnit}` : '';

  await ensureBaseline(missionId, mission.executionPath);

  // 1. Pre-flight Regression Gate check before freezing baseline
  if (cfg.regressionGateCommand) {
    await missionStore.appendOrUpdateCommandEvent(missionId, {
      kind: 'commander_thought',
      title: `Hillclimb 基线前检: 验证回归测试门禁 (${cfg.regressionGateCommand})`,
    });
    const regRes = await runVerificationCommand(
      cfg.regressionGateCommand,
      mission.executionPath,
      signal
    );
    if (regRes.exitCode !== 0) {
      throw new Error(
        `启动前回归测试门禁未通过 (exit ${regRes.exitCode})，按 pstack Hillclimb 规范需先保持绿灯基线再启动优化:\n${[
          regRes.stdout,
          regRes.stderr,
        ]
          .filter(Boolean)
          .join('\n')
          .slice(0, 400)}`
      );
    }
  }

  // 2. Measure Frozen Baseline (Median of N)
  await missionStore.appendOrUpdateCommandEvent(missionId, {
    kind: 'commander_thought',
    title: `正在冻结测量基线 (采样 ${cfg.sampleRuns} 次取中位数): ${cfg.benchmarkCommand}`,
  });
  const baseBench = await runMultiSampleBenchmark({
    executionPath: mission.executionPath,
    config: cfg,
    signal,
  });
  if (!baseBench.ok || !baseBench.stats) {
    throw new Error(`基线测量失败: ${baseBench.errorDetail || '无法解析数值指标'}`);
  }

  const baseCp = await checkpointManager.createCheckpoint({
    missionId,
    executionPath: mission.executionPath,
    label: `Hillclimb #0 基线快照 (${baseBench.stats.median}${unit})`,
    stepIndex: mission.currentStepIndex,
    changedFilesCount: mission.latestDiff?.files.length ?? 0,
  });

  mission = await requireMission(missionId);
  mission.checkpoints.push(baseCp);
  mission.hillclimb!.baseline = baseBench.stats;
  mission.hillclimb!.baselineCheckpointId = baseCp.id;
  mission.hillclimb!.bestStats = baseBench.stats;
  mission.hillclimb!.bestCheckpointId = baseCp.id;
  await syncHillclimbTsvLedger(mission.executionPath, mission.hillclimb!);
  await missionStore.save(mission);

  await missionStore.appendOrUpdateCommandEvent(missionId, {
    kind: 'hillclimb_iteration',
    title: `已冻结基线: ${cfg.metricName} = ${baseBench.stats.median}${unit} (范围 [${baseBench.stats.min}..${baseBench.stats.max}]，波动 ${baseBench.stats.spreadPct}%)`,
    passed: true,
  });

  let bestCp = baseCp;
  let bestStats = baseBench.stats;

  // 3. Iterative Hypothesis -> Delegate -> Gate -> Measure -> Keep or Revert loop
  for (let iter = 1; iter <= cfg.maxIterations; iter++) {
    if (signal.aborted) return;
    mission = await requireMission(missionId);
    const iterStarted = Date.now();

    const workspaceContext = await buildWorkspaceContextSummary(mission.executionPath);
    const allSourceFiles = await searchWorkspaceFiles(mission.executionPath, '', 24);
    const frozenSet = new Set(cfg.frozenBenchmarkPaths);
    const candidateRelPaths = allSourceFiles
      .filter((f) => !frozenSet.has(f) && !f.startsWith('.codeagent'))
      .slice(0, 6);
    const candidateSnippets = await readReferencedWorkspaceFiles(
      mission.executionPath,
      candidateRelPaths,
      ''
    );

    const { proposal, tokenRecord } = await brain.proposeHillclimbHypothesis({
      mission,
      state: mission.hillclimb!,
      iteration: iter,
      workspaceContext,
      candidateSnippets,
      signal,
    });

    mission = await requireMission(missionId);
    await appendTokenRecord(mission, tokenRecord);

    await missionStore.appendOrUpdateCommandEvent(missionId, {
      kind: 'commander_thought',
      title: `Hillclimb 第 ${iter}/${cfg.maxIterations} 轮假设 [${proposal.limiter}]: ${proposal.hypothesis}`,
      detail: proposal.workerInstruction,
    });

    const adapter = await adapters.get(mission.config.workerAdapter);
    const iterBaseline = await captureWorkspaceBaseline(mission.executionPath);
    const workerPrompt = buildHillclimbWorkerPrompt({
      config: cfg,
      iteration: iter,
      proposal,
    });

    const workerStarted = Date.now();
    const workerRes = await adapter.run(
      {
        prompt: workerPrompt,
        workspacePath: mission.executionPath,
        sandboxMode: mission.config.sandboxMode,
        model: mission.config.workerModel || undefined,
        signal,
      },
      {
        onCommandEvent: (cmd) => {
          void missionStore.appendOrUpdateCommandEvent(missionId, {
            kind: 'worker_command',
            title: `[Hillclimb #${iter}] ${cmd.command}`,
            command: cmd.command,
            commandItemId: `hc_${iter}_${cmd.itemId}`,
            commandStatus: cmd.status,
            exitCode: cmd.exitCode,
            output: cmd.output.slice(0, 6000),
          });
        },
      }
    );

    if (signal.aborted) return;

    mission = await requireMission(missionId);
    if (workerRes.tokenUsage && workerRes.tokenUsage.totalTokens > 0) {
      const wRec: TokenCallRecord = {
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        missionId,
        actor: 'worker',
        phase: 'execution',
        providerId: `worker:${adapter.id}`,
        model: mission.config.workerModel || adapter.label,
        inputTokens: workerRes.tokenUsage.inputTokens,
        outputTokens: workerRes.tokenUsage.outputTokens,
        cachedTokens: workerRes.tokenUsage.cachedTokens,
        reasoningTokens: workerRes.tokenUsage.reasoningTokens,
        totalTokens: workerRes.tokenUsage.totalTokens,
        durationMs: Date.now() - workerStarted,
      };
      await tokenStore.recordCall(wRec);
      await appendTokenRecord(mission, wRec);
    }

    const iterDiff = await captureWorkspaceDiff(mission.executionPath, iterBaseline);
    const changedFiles = iterDiff.files.map((f) => f.path);

    // Anti-cheat & Backpressure Sensor Gate (locks frozenBenchmarkPaths automatically)
    const effectiveHarness: HarnessConfig = {
      ...mission.config.harness,
      enableBackpressureSensors: true,
      protectedPaths: Array.from(
        new Set([...mission.config.harness.protectedPaths, ...cfg.frozenBenchmarkPaths])
      ),
    };
    const sensorRes = await runBackpressureSensorPipeline({
      executionPath: mission.executionPath,
      harness: effectiveHarness,
      stepBaseline: iterBaseline,
      stepDiff: iterDiff,
      signal,
    });

    let iterRecord: HillclimbIterationRecord;

    if (!workerRes.success || !sensorRes.passed || changedFiles.length === 0) {
      await checkpointManager.rollbackToCheckpoint(mission.executionPath, bestCp);
      const failReason = !sensorRes.passed
        ? `触发传感器/反作弊护栏拦截 (${sensorRes.checks
            .filter((c) => !c.passed)
            .map((c) => c.detail)
            .join('; ')})，已回滚`
        : changedFiles.length === 0
          ? '本轮未产生有效源码变更，跳过并回滚'
          : `CLI 执行器异常 (${workerRes.stderr || workerRes.finalMessage})，已回滚`;

      iterRecord = {
        iteration: iter,
        timestamp: new Date().toISOString(),
        limiter: proposal.limiter,
        hypothesis: proposal.hypothesis,
        changeSummary: workerRes.finalMessage.slice(0, 140),
        changedFiles,
        beforeMedian: bestStats.median,
        testsPassed: false,
        verdict: 'reverted',
        verdictReason: failReason.slice(0, 220),
        durationMs: Date.now() - iterStarted,
      };
    } else {
      let regPassed = true;
      let regErrSnippet = '';
      if (cfg.regressionGateCommand) {
        const regRes = await runVerificationCommand(
          cfg.regressionGateCommand,
          mission.executionPath,
          signal
        );
        regPassed = regRes.exitCode === 0;
        if (!regPassed) {
          regErrSnippet = [regRes.stdout, regRes.stderr].filter(Boolean).join(' ').slice(0, 180);
        }
      }

      if (!regPassed) {
        await checkpointManager.rollbackToCheckpoint(mission.executionPath, bestCp);
        iterRecord = {
          iteration: iter,
          timestamp: new Date().toISOString(),
          limiter: proposal.limiter,
          hypothesis: proposal.hypothesis,
          changeSummary: changedFiles.join(', '),
          changedFiles,
          beforeMedian: bestStats.median,
          testsPassed: false,
          verdict: 'reverted',
          verdictReason: `破坏回归测试门禁 (${regErrSnippet || 'exit != 0'})，已立即回滚至上一绿灯基线`,
          durationMs: Date.now() - iterStarted,
        };
      } else {
        const afterBench = await runMultiSampleBenchmark({
          executionPath: mission.executionPath,
          config: cfg,
          signal,
        });

        if (!afterBench.ok || !afterBench.stats) {
          await checkpointManager.rollbackToCheckpoint(mission.executionPath, bestCp);
          iterRecord = {
            iteration: iter,
            timestamp: new Date().toISOString(),
            limiter: proposal.limiter,
            hypothesis: proposal.hypothesis,
            changeSummary: changedFiles.join(', '),
            changedFiles,
            beforeMedian: bestStats.median,
            testsPassed: true,
            verdict: 'reverted',
            verdictReason: `基准测量报错 (${afterBench.errorDetail || '无有效指标'})，已回滚`,
            durationMs: Date.now() - iterStarted,
          };
        } else {
          const judgment = evaluateHillclimbKeepOrRevert({
            beforeMedian: bestStats.median,
            afterStats: afterBench.stats,
            direction: cfg.direction,
            minImprovementPct: cfg.minImprovementPct,
          });

          if (judgment.verdict === 'kept') {
            const overallDiff = await captureWorkspaceDiff(
              mission.executionPath,
              getBaseline(missionId)
            );
            const newBestCp = await checkpointManager.createCheckpoint({
              missionId,
              executionPath: mission.executionPath,
              label: `Hillclimb #${iter} 晋级基线 (${afterBench.stats.median}${unit})`,
              stepIndex: mission.currentStepIndex,
              changedFilesCount: overallDiff.files.length,
            });
            bestCp = newBestCp;
            bestStats = afterBench.stats;
            mission = await requireMission(missionId);
            mission.checkpoints.push(newBestCp);
            mission.latestDiff = overallDiff;
            mission.hillclimb!.bestStats = bestStats;
            mission.hillclimb!.bestCheckpointId = newBestCp.id;
            mission.hillclimb!.bestIteration = iter;

            const baseMed = mission.hillclimb!.baseline!.median;
            const baseDenom = Math.abs(baseMed) > 1e-9 ? Math.abs(baseMed) : 1;
            const cumRaw = ((bestStats.median - baseMed) / baseDenom) * 100;
            mission.hillclimb!.cumulativeImprovementPct = Number(
              (cfg.direction === 'lower_is_better' ? -cumRaw : cumRaw).toFixed(2)
            );

            iterRecord = {
              iteration: iter,
              timestamp: new Date().toISOString(),
              limiter: proposal.limiter,
              hypothesis: proposal.hypothesis,
              changeSummary:
                workerRes.finalMessage.replace(/\s+/g, ' ').trim().slice(0, 140) ||
                changedFiles.join(', '),
              changedFiles,
              beforeMedian: iterRecordBeforeMedian(mission.hillclimb!, iter, baseMed),
              afterStats: afterBench.stats,
              deltaPct: judgment.deltaPct,
              testsPassed: true,
              verdict: 'kept',
              verdictReason: judgment.reason,
              checkpointId: newBestCp.id,
              durationMs: Date.now() - iterStarted,
            };
          } else {
            await checkpointManager.rollbackToCheckpoint(mission.executionPath, bestCp);
            iterRecord = {
              iteration: iter,
              timestamp: new Date().toISOString(),
              limiter: proposal.limiter,
              hypothesis: proposal.hypothesis,
              changeSummary: changedFiles.join(', '),
              changedFiles,
              beforeMedian: bestStats.median,
              afterStats: afterBench.stats,
              deltaPct: judgment.deltaPct,
              testsPassed: true,
              verdict: 'reverted',
              verdictReason: judgment.reason,
              durationMs: Date.now() - iterStarted,
            };
          }
        }
      }
    }

    mission = await requireMission(missionId);
    mission.hillclimb!.iterations.push(iterRecord);
    await syncHillclimbTsvLedger(mission.executionPath, mission.hillclimb!);
    await missionStore.save(mission);

    await missionStore.appendOrUpdateCommandEvent(missionId, {
      kind: 'hillclimb_iteration',
      title: `Hillclimb 第 ${iter} 轮 [${iterRecord.verdict === 'kept' ? '保留晋级 KEPT' : '自动回滚 REVERTED'}]: ${
        iterRecord.beforeMedian
      }${unit} -> ${iterRecord.afterStats ? `${iterRecord.afterStats.median}${unit}` : 'ERR'}`,
      detail: `${iterRecord.hypothesis}\n结论: ${iterRecord.verdictReason}`,
      passed: iterRecord.verdict === 'kept',
    });

    if (
      iter >= Math.max(1, cfg.minIterationsFloor) &&
      isHillclimbTargetReached(bestStats.median, cfg)
    ) {
      mission = await requireMission(missionId);
      mission.hillclimb!.stopReason = `在第 ${iter} 轮达成预设目标阈值 (${bestStats.median}${unit}) 且满足最少探索轮数 (${cfg.minIterationsFloor} 轮)`;
      await missionStore.save(mission);
      break;
    }
  }

  const done = await requireMission(missionId);
  const hcDone = done.hillclimb!;
  hcDone.status = 'completed';
  hcDone.finishedAt = new Date().toISOString();
  if (!hcDone.stopReason) {
    hcDone.stopReason = `已完成全部 ${hcDone.iterations.length} 轮科学爬山迭代`;
  }
  await syncHillclimbTsvLedger(done.executionPath, hcDone);

  done.latestDiff = await captureWorkspaceDiff(done.executionPath, getBaseline(missionId));
  done.status = 'completed';
  const keptCount = hcDone.iterations.filter((x) => x.verdict === 'kept').length;
  const revCount = hcDone.iterations.length - keptCount;
  const summaryText = `pstack Hillclimb 科学爬山实验完成：共探索 ${hcDone.iterations.length} 轮单一假设（保留晋级 ${keptCount} 轮，自动回滚 ${revCount} 轮），指标「${cfg.metricName}」从基线 ${hcDone.baseline?.median}${unit} 优化至 ${hcDone.bestStats?.median}${unit}（累计净改善 +${hcDone.cumulativeImprovementPct}%）。实验全记录已写入 .codeagent/hillclimb.tsv。`;

  appendDecisionLog(done, {
    phase: 'hillclimb',
    decision: `完成 ${hcDone.iterations.length} 轮科学爬山调优 (${cfg.metricName})`,
    why: hcDone.stopReason,
    evidence: `${hcDone.baseline?.median}${unit} -> ${hcDone.bestStats?.median}${unit} (+${hcDone.cumulativeImprovementPct}%, kept=${keptCount})`,
    result: keptCount > 0 ? 'improved & verified' : 'baseline preserved',
  });
  await syncMissionDocumentationSuite(done);

  done.finalSummary = summaryText;
  done.messages.push({
    id: crypto.randomUUID(),
    role: 'commander',
    stepBadge: `Hillclimb +${hcDone.cumulativeImprovementPct}%`,
    content: summaryText,
    createdAt: new Date().toISOString(),
  });

  onFinishBeforeSave();
  await missionStore.save(done);
  await missionStore.appendOrUpdateCommandEvent(missionId, {
    kind: 'mission_completed',
    title: summaryText,
  });
}

function iterRecordBeforeMedian(
  hc: HillclimbRunState,
  currentIter: number,
  fallbackBase: number
): number {
  for (let i = hc.iterations.length - 1; i >= 0; i--) {
    const prev = hc.iterations[i];
    if (prev.iteration < currentIter && prev.verdict === 'kept' && prev.afterStats) {
      return prev.afterStats.median;
    }
  }
  return fallbackBase;
}
