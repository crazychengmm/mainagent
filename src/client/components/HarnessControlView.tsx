import React, { useEffect, useState } from 'react';
import type {
  HarnessConfig,
  HillclimbDirection,
  HillclimbRunState,
  Mission,
} from '../../shared/types';
import { api } from '../api';

interface HarnessControlViewProps {
  mission: Mission;
  onMissionUpdated: (mission: Mission) => void;
}

export const HarnessControlView: React.FC<HarnessControlViewProps> = ({
  mission,
  onMissionUpdated,
}) => {
  const harness = mission.config.harness;
  const isEditable =
    mission.status === 'awaiting_approval' ||
    mission.status === 'paused' ||
    mission.status === 'needs_attention';

  const [subMode, setSubMode] = useState<'guardrails' | 'hillclimb'>(() =>
    mission.hillclimb || mission.spec?.playbook === 'hillclimb' ? 'hillclimb' : 'guardrails'
  );

  // Hillclimb scientific benchmark loop state
  const hc = mission.hillclimb;
  const [hcMetricName, setHcMetricName] = useState(hc?.config.metricName || '核心路径执行耗时');
  const [hcMetricUnit, setHcMetricUnit] = useState(hc?.config.metricUnit || 'ms');
  const [hcDirection, setHcDirection] = useState<HillclimbDirection>(
    hc?.config.direction || 'lower_is_better'
  );
  const [hcBenchCmd, setHcBenchCmd] = useState(hc?.config.benchmarkCommand || '');
  const [hcPattern, setHcPattern] = useState(
    hc?.config.metricPattern || 'METRIC=([0-9]+(?:\\.[0-9]+)?)'
  );
  const [hcRegCmd, setHcRegCmd] = useState(
    hc?.config.regressionGateCommand ||
      extractCleanRegressionGateCommand(mission.plan?.steps[0]?.verificationCommand) ||
      'npm test'
  );
  const [hcFrozenPaths, setHcFrozenPaths] = useState(
    (hc?.config.frozenBenchmarkPaths ?? []).join(', ')
  );
  const [hcSampleRuns, setHcSampleRuns] = useState(hc?.config.sampleRuns ?? 3);
  const [hcMinDeltaPct, setHcMinDeltaPct] = useState(hc?.config.minImprovementPct ?? 1.5);
  const [hcMaxIters, setHcMaxIters] = useState(hc?.config.maxIterations ?? 3);
  const [hcMinFloor, setHcMinFloor] = useState(hc?.config.minIterationsFloor ?? 1);
  const [hcTargetVal, setHcTargetVal] = useState<string>(
    hc?.config.targetValue !== undefined ? String(hc.config.targetValue) : ''
  );

  const [sensorText, setSensorText] = useState(harness.customSensorCommands.join('\n'));
  const [protectedText, setProtectedText] = useState(harness.protectedPaths.join(', '));
  const [tokenBudget, setTokenBudget] = useState(harness.maxTokenBudget);
  const [optUseWorktree, setOptUseWorktree] = useState(harness.useGitWorktree);
  const [optSensors, setOptSensors] = useState(harness.enableBackpressureSensors);
  const [optBreaker, setOptBreaker] = useState(harness.enableDoomLoopBreaker);
  const [optFastTrack, setOptFastTrack] = useState(harness.fastTrackGreenSteps !== false);
  const [hcElapsedSec, setHcElapsedSec] = useState(0);

  const [agentsMdText, setAgentsMdText] = useState('');
  const [showAgentsEditor, setShowAgentsEditor] = useState(false);
  const [busyAction, setBusyAction] = useState('');
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    setSensorText(mission.config.harness.customSensorCommands.join('\n'));
    setProtectedText(mission.config.harness.protectedPaths.join(', '));
    setTokenBudget(mission.config.harness.maxTokenBudget);
    setOptUseWorktree(mission.config.harness.useGitWorktree);
    setOptSensors(mission.config.harness.enableBackpressureSensors);
    setOptBreaker(mission.config.harness.enableDoomLoopBreaker);
    setOptFastTrack(mission.config.harness.fastTrackGreenSteps !== false);
    if (mission.hillclimb) {
      setHcMetricName(mission.hillclimb.config.metricName);
      setHcMetricUnit(mission.hillclimb.config.metricUnit);
      setHcDirection(mission.hillclimb.config.direction);
      setHcBenchCmd(mission.hillclimb.config.benchmarkCommand);
      setHcPattern(mission.hillclimb.config.metricPattern);
      setHcRegCmd(mission.hillclimb.config.regressionGateCommand);
      setHcFrozenPaths(mission.hillclimb.config.frozenBenchmarkPaths.join(', '));
      setHcSampleRuns(mission.hillclimb.config.sampleRuns);
      setHcMinDeltaPct(mission.hillclimb.config.minImprovementPct);
      setHcMaxIters(mission.hillclimb.config.maxIterations);
      setHcMinFloor(mission.hillclimb.config.minIterationsFloor);
      setHcTargetVal(
        mission.hillclimb.config.targetValue !== undefined
          ? String(mission.hillclimb.config.targetValue)
          : ''
      );
    }
    if (!mission.hillclimb) {
      setHcRegCmd(
        extractCleanRegressionGateCommand(mission.plan?.steps[0]?.verificationCommand) ||
          'npm test'
      );
    }
  }, [mission.id, mission.config.harness, mission.hillclimb?.startedAt, mission.planVersion]);

  useEffect(() => {
    if (hc?.status !== 'running') {
      setHcElapsedSec(0);
      return;
    }
    const startedMs = new Date(hc.startedAt).getTime();
    const tick = () => {
      setHcElapsedSec(Math.max(0, Math.floor((Date.now() - startedMs) / 1000)));
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [hc?.status, hc?.startedAt]);

  const updateHarnessPatch = async (patch: Partial<HarnessConfig>) => {
    setError('');
    setFeedback('');
    try {
      const res = await api.updatePlanAndConfig(mission.id, {
        config: { harness: patch },
      });
      onMissionUpdated(res.mission);
      setFeedback('Harness 护栏配置已更新');
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新 Harness 配置失败');
    }
  };

  const handleSaveSensorAndGuard = async (e: React.FormEvent) => {
    e.preventDefault();
    await updateHarnessPatch({
      customSensorCommands: sensorText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
      protectedPaths: protectedText
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean),
      maxTokenBudget: Math.max(0, Number(tokenBudget) || 0),
    });
  };

  const handleRollback = async (checkpointId: string, label: string) => {
    setBusyAction(`rb_${checkpointId}`);
    setError('');
    setFeedback('');
    try {
      const res = await api.rollbackCheckpoint(mission.id, checkpointId);
      onMissionUpdated(res.mission);
      setFeedback(`已成功将工作区文件与步骤进度无损回滚至「${label}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '回滚失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleMergeWorktree = async () => {
    setBusyAction('merge_wt');
    setError('');
    setFeedback('');
    try {
      const res = await api.mergeWorktree(mission.id);
      onMissionUpdated(res.mission);
      setFeedback('已将隔离分支变更成功合并回主工作目录并清理临时工作树');
    } catch (err) {
      setError(err instanceof Error ? err.message : '合并隔离分支失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleDiscardWorktree = async () => {
    setBusyAction('discard_wt');
    setError('');
    setFeedback('');
    try {
      const res = await api.discardWorktree(mission.id);
      onMissionUpdated(res.mission);
      setFeedback('已丢弃隔离工作树分支，主工作区保持原状');
    } catch (err) {
      setError(err instanceof Error ? err.message : '丢弃隔离工作树失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleLoadAgentsMd = async () => {
    setBusyAction('load_agents');
    setError('');
    try {
      const res = await api.inspectAgentsMd(mission.executionPath);
      setAgentsMdText(res.existingAgentsMd);
      setShowAgentsEditor(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取 AGENTS.md 失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleGenerateAgentsMd = async () => {
    setBusyAction('gen_agents');
    setError('');
    setFeedback('');
    try {
      const res = await api.generateAgentsMd(mission.executionPath);
      setAgentsMdText(res.markdown);
      setShowAgentsEditor(true);
      setFeedback('已生成精简版 AGENTS.md 仓库地图草稿，审阅后点击保存即可写入仓库');
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成 AGENTS.md 失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleSaveAgentsMd = async () => {
    if (!agentsMdText.trim()) return;
    setBusyAction('save_agents');
    setError('');
    try {
      await api.saveAgentsMd(mission.executionPath, agentsMdText);
      setFeedback('AGENTS.md 已写入工作区，后续调度将自动作为前馈工程地图注入');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存 AGENTS.md 失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleStartHillclimb = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hcBenchCmd.trim()) {
      setError('请先填写可重复执行的基准测量命令 (Benchmark Command)');
      return;
    }
    setBusyAction('start_hc');
    setError('');
    setFeedback('');
    try {
      const res = await api.startHillclimb(mission.id, {
        metricName: hcMetricName,
        metricUnit: hcMetricUnit,
        direction: hcDirection,
        benchmarkCommand: hcBenchCmd,
        metricPattern: hcPattern,
        regressionGateCommand: hcRegCmd,
        frozenBenchmarkPaths: hcFrozenPaths
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        sampleRuns: hcSampleRuns,
        minImprovementPct: hcMinDeltaPct,
        maxIterations: hcMaxIters,
        minIterationsFloor: hcMinFloor,
        targetValue: hcTargetVal.trim() !== '' ? Number(hcTargetVal) : undefined,
      });
      onMissionUpdated(res.mission);
      setFeedback('已启动 pstack 科学爬山基准实验循环，下方将实时刷新每轮测量中位数与去留裁决');
    } catch (err) {
      setError(err instanceof Error ? err.message : '启动科学爬山循环失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleCopyTsv = async (tsv: string) => {
    try {
      await navigator.clipboard.writeText(tsv);
      setFeedback('hillclimb.tsv 实验账本已复制到剪贴板');
    } catch {
      setError('复制失败，请手动选中复制');
    }
  };

  return (
    <div>
      <div className="segmented-tabs" style={{ marginTop: 0, marginBottom: 18 }}>
        <button
          type="button"
          className={`segmented-tab${subMode === 'guardrails' ? ' is-selected' : ''}`}
          onClick={() => setSubMode('guardrails')}
        >
          1. 沙箱护栏与时间旅行快照 ({mission.checkpoints.length})
        </button>
        <button
          type="button"
          className={`segmented-tab${subMode === 'hillclimb' ? ' is-selected' : ''}`}
          onClick={() => setSubMode('hillclimb')}
        >
          2. 科学爬山基准实验 (Hillclimb
          {hc ? ` · ${hc.iterations.length}轮` : ''})
        </button>
      </div>

      {feedback && (
        <div className="action-banner is-pass">
          <div className="action-banner-copy">
            <p style={{ color: 'var(--state-pass)', fontWeight: 600 }}>{feedback}</p>
          </div>
        </div>
      )}
      {error && (
        <div className="action-banner is-fail">
          <div className="action-banner-copy">
            <p style={{ color: 'var(--state-fail)', fontWeight: 600 }}>{error}</p>
          </div>
        </div>
      )}

      {subMode === 'hillclimb' ? (
        <div>
          {hc?.status === 'running' && (
            <div className="action-banner" style={{ marginBottom: 14 }}>
              <div className="action-banner-copy">
                <h2>
                  正在运行第 {Math.min(hc.config.maxIterations, hc.iterations.length + 1)}/
                  {hc.config.maxIterations} 轮单假设实验 ({hcElapsedSec}s)...
                </h2>
                <p>
                  {hc.baseline
                    ? `当前最优基线: ${hc.bestStats?.median ?? hc.baseline.median} ${hc.config.metricUnit} · 执行器正在独立验证本轮瓶颈假设与回归测试门禁。`
                    : `正在运行回归门禁前检并采集 ${hc.config.sampleRuns} 次初始基线中位数...`}
                </p>
              </div>
            </div>
          )}

          <div className="docs-callout is-accent" style={{ marginBottom: 16 }}>
            <strong>pstack Hillclimb 科学实验纪律: </strong>
            冻结测量脚本防作弊，每轮仅验证 1 个瓶颈机制假设，采样 N 次取中位数 (Median of N)，回归测试全绿且指标跨越波动噪声阈值才保留封存新基线，否则自动回滚至上一最优快照。
          </div>

          {hc && hc.baseline && (
            <section className="form-section" style={{ marginBottom: 24 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'baseline',
                  justifyContent: 'space-between',
                  gap: 12,
                  flexWrap: 'wrap',
                  marginBottom: 12,
                }}
              >
                <h2 className="section-heading" style={{ marginBottom: 0 }}>
                  实时爬山轨迹与实验账本 ({hc.status === 'running' ? '正在实验迭代...' : '实验已收口'})
                </h2>
                {hc.tsvLedger && (
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ padding: '5px 11px' }}
                    onClick={() => void handleCopyTsv(hc.tsvLedger)}
                  >
                    复制 hillclimb.tsv
                  </button>
                )}
              </div>

              <div className="token-summary-grid" style={{ marginBottom: 16 }}>
                <div className="token-metric-cell">
                  <div className="token-metric-label">冻结初始基线 (Median)</div>
                  <div className="token-metric-value tabular">
                    {hc.baseline.median} {hc.config.metricUnit}
                  </div>
                </div>
                <div className="token-metric-cell">
                  <div className="token-metric-label">当前最优水位</div>
                  <div className="token-metric-value tabular" style={{ color: 'var(--accent)' }}>
                    {hc.bestStats?.median ?? hc.baseline.median} {hc.config.metricUnit}
                  </div>
                </div>
                <div className="token-metric-cell">
                  <div className="token-metric-label">累计净改善幅度</div>
                  <div
                    className="token-metric-value tabular"
                    style={{
                      color:
                        hc.cumulativeImprovementPct > 0
                          ? 'var(--state-pass)'
                          : 'var(--text-primary)',
                    }}
                  >
                    {hc.cumulativeImprovementPct > 0 ? '+' : ''}
                    {hc.cumulativeImprovementPct}%
                  </div>
                </div>
                <div className="token-metric-cell">
                  <div className="token-metric-label">晋级保留 / 自动回滚</div>
                  <div className="token-metric-value tabular">
                    {hc.iterations.filter((x) => x.verdict === 'kept').length} /{' '}
                    {hc.iterations.filter((x) => x.verdict === 'reverted').length}
                  </div>
                </div>
              </div>

              {hc.iterations.length > 0 && <HillclimbTrajectorySvg state={hc} />}

              {hc.iterations.length > 0 && (
                <div className="workstream-list" style={{ marginTop: 14 }}>
                  {hc.iterations.map((it) => (
                    <div key={it.iteration} className="workstream-row">
                      <div className="workstream-row-head">
                        <div className="mono tabular" style={{ fontWeight: 600 }}>
                          #{it.iteration} · {it.beforeMedian} →{' '}
                          {it.afterStats ? it.afterStats.median : 'ERR'} {hc.config.metricUnit}
                          {it.deltaPct !== undefined
                            ? ` (${it.deltaPct >= 0 ? '+' : ''}${it.deltaPct}%)`
                            : ''}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <span className="mono" style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
                            {it.testsPassed ? '测试 PASS' : '测试 FAIL'}
                          </span>
                          <span
                            className={`status-text ${
                              it.verdict === 'kept' ? 'is-pass' : 'is-warn'
                            }`}
                          >
                            {it.verdict === 'kept' ? 'KEPT 保留' : 'REVERTED 回滚'}
                          </span>
                        </div>
                      </div>
                      <p className="workstream-goal" style={{ marginTop: 6, marginBottom: 4 }}>
                        <strong>[{it.limiter}]</strong> {it.hypothesis}
                      </p>
                      <div className="workstream-foot">
                        <span>{it.verdictReason}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          <form className="form-section" onSubmit={handleStartHillclimb}>
            <h2 className="section-heading">配置基准测量杠杆与停止条件 (Benchmark Checklist)</h2>

            <div className="two-col-fields">
              <div className="field-group">
                <label className="field-label" htmlFor="hc-metric-name">
                  量化指标名称
                </label>
                <input
                  id="hc-metric-name"
                  className="text-input"
                  disabled={mission.status === 'executing'}
                  value={hcMetricName}
                  onChange={(e) => setHcMetricName(e.target.value)}
                  placeholder="例如：JSON 批量解析耗时 或 吞吐量"
                />
              </div>
              <div className="two-col-fields">
                <div className="field-group">
                  <label className="field-label" htmlFor="hc-metric-unit">
                    指标单位
                  </label>
                  <input
                    id="hc-metric-unit"
                    className="text-input mono"
                    disabled={mission.status === 'executing'}
                    value={hcMetricUnit}
                    onChange={(e) => setHcMetricUnit(e.target.value)}
                    placeholder="ms / ops/s"
                  />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="hc-direction">
                    优化方向
                  </label>
                  <select
                    id="hc-direction"
                    className="select-input"
                    disabled={mission.status === 'executing'}
                    value={hcDirection}
                    onChange={(e) => setHcDirection(e.target.value as HillclimbDirection)}
                  >
                    <option value="lower_is_better">越小越优 (如耗时 ms / 体积)</option>
                    <option value="higher_is_better">越大越优 (如吞吐 ops/s / 得分)</option>
                  </select>
                </div>
              </div>
            </div>

            <div className="two-col-fields">
              <div className="field-group">
                <label className="field-label" htmlFor="hc-bench-cmd">
                  冻结基准测量命令 (退出码须为 0，输出数值指标)
                </label>
                <input
                  id="hc-bench-cmd"
                  className="text-input mono"
                  disabled={mission.status === 'executing'}
                  value={hcBenchCmd}
                  onChange={(e) => setHcBenchCmd(e.target.value)}
                  placeholder="例如：node bench.mjs 或 python3 bench.py"
                />
              </div>
              <div className="field-group">
                <label className="field-label" htmlFor="hc-pattern">
                  数值提取正则 (分组 1 提取数字，留空自动识别)
                </label>
                <input
                  id="hc-pattern"
                  className="text-input mono"
                  disabled={mission.status === 'executing'}
                  value={hcPattern}
                  onChange={(e) => setHcPattern(e.target.value)}
                  placeholder="METRIC=([0-9]+(?:\.[0-9]+)?)"
                />
              </div>
            </div>

            <div className="two-col-fields">
              <div className="field-group">
                <label className="field-label" htmlFor="hc-reg-cmd">
                  回归测试门禁命令 (每轮必须通过才允许保留)
                </label>
                <input
                  id="hc-reg-cmd"
                  className="text-input mono"
                  disabled={mission.status === 'executing'}
                  value={hcRegCmd}
                  onChange={(e) => setHcRegCmd(e.target.value)}
                  placeholder="npm test"
                />
              </div>
              <div className="field-group">
                <label className="field-label" htmlFor="hc-frozen-paths">
                  冻结只读跑分文件路径 (逗号分隔，防篡改作弊)
                </label>
                <input
                  id="hc-frozen-paths"
                  className="text-input mono"
                  disabled={mission.status === 'executing'}
                  value={hcFrozenPaths}
                  onChange={(e) => setHcFrozenPaths(e.target.value)}
                  placeholder="bench.mjs, tests/perf.test.mjs"
                />
              </div>
            </div>

            <div className="two-col-fields">
              <div className="two-col-fields">
                <div className="field-group">
                  <label className="field-label" htmlFor="hc-sample-runs">
                    每轮采样次数 (Median of N)
                  </label>
                  <input
                    id="hc-sample-runs"
                    type="number"
                    min={1}
                    max={9}
                    step={1}
                    className="text-input tabular"
                    disabled={mission.status === 'executing'}
                    value={hcSampleRuns}
                    onChange={(e) => setHcSampleRuns(Number(e.target.value))}
                  />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="hc-min-delta">
                    最小显著提升阈值 (%)
                  </label>
                  <input
                    id="hc-min-delta"
                    type="number"
                    min={0.1}
                    step="0.1"
                    className="text-input tabular"
                    disabled={mission.status === 'executing'}
                    value={hcMinDeltaPct}
                    onChange={(e) => setHcMinDeltaPct(Number(e.target.value))}
                  />
                </div>
              </div>

              <div className="two-col-fields">
                <div className="field-group">
                  <label className="field-label" htmlFor="hc-max-iters">
                    最大探索轮数 (1-12)
                  </label>
                  <input
                    id="hc-max-iters"
                    type="number"
                    min={1}
                    max={12}
                    step={1}
                    className="text-input tabular"
                    disabled={mission.status === 'executing'}
                    value={hcMaxIters}
                    onChange={(e) => setHcMaxIters(Number(e.target.value))}
                  />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="hc-target-val">
                    达标提前停止阈值 (可选)
                  </label>
                  <input
                    id="hc-target-val"
                    type="number"
                    step="any"
                    className="text-input tabular"
                    disabled={mission.status === 'executing'}
                    value={hcTargetVal}
                    onChange={(e) => setHcTargetVal(e.target.value)}
                    placeholder="达到该数值且满下限轮数即停"
                  />
                </div>
              </div>
            </div>

            <button
              type="submit"
              className="btn-primary"
              disabled={mission.status === 'executing' || busyAction === 'start_hc'}
            >
              {mission.status === 'executing'
                ? '科学爬山实验运行中...'
                : busyAction === 'start_hc'
                  ? '正在启动基线采样...'
                  : '启动科学爬山循环 (Hillclimb)'}
            </button>
          </form>
        </div>
      ) : (
        <>

      {/* 1. Git Worktree Sandboxed Isolation */}
      <section style={{ marginBottom: 32 }}>
        <h2 className="section-heading">Git Worktree 独立分支沙箱隔离</h2>
        {mission.worktree ? (
          <div className="action-banner">
            <div className="action-banner-copy">
              <h2>
                隔离分支: <span className="mono">{mission.worktree.branchName}</span> (
                {mission.worktree.status === 'active'
                  ? '隔离运行中'
                  : mission.worktree.status === 'merged'
                    ? '已合并回主目录'
                    : '已丢弃'}
                )
              </h2>
              <p style={{ wordBreak: 'break-all' }}>
                基线分支: <code className="mono">{mission.worktree.baseBranch}</code> · 沙箱目录:{' '}
                <code className="mono">{mission.worktree.worktreePath}</code>
              </p>
            </div>
            {mission.worktree.status === 'active' && mission.status !== 'executing' && (
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={Boolean(busyAction)}
                  onClick={() => void handleMergeWorktree()}
                >
                  {busyAction === 'merge_wt' ? '合并中...' : '合并回主工作区'}
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={Boolean(busyAction)}
                  onClick={() => void handleDiscardWorktree()}
                >
                  丢弃隔离分支
                </button>
              </div>
            )}
          </div>
        ) : (
          <div style={{ fontSize: 'var(--text-body)', color: 'var(--text-muted)' }}>
            <p style={{ margin: '0 0 8px' }}>
              当前任务直接在目标目录执行。在确认启动前开启此项后，Harness 会自动为 Git
              仓库开辟独立工作树分支，验收满意后再一键合并回主分支。
            </p>
            {mission.status === 'awaiting_approval' && (
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={optUseWorktree}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setOptUseWorktree(next);
                    void updateHarnessPatch({ useGitWorktree: next });
                  }}
                />
                <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
                  启动执行时自动创建独立 Git Worktree 隔离沙箱
                </span>
              </label>
            )}
          </div>
        )}
      </section>

      {/* 2. Time-Travel Checkpoints & Rollback */}
      <section className="form-section" style={{ marginBottom: 32 }}>
        <h2 className="section-heading">
          步骤级时间旅行检查点 ({mission.checkpoints.length} 个快照)
        </h2>
        {mission.checkpoints.length === 0 ? (
          <p style={{ fontSize: 'var(--text-body)', color: 'var(--text-muted)' }}>
            确认并启动执行后，Harness 会在首次修改前建立 #0 基线快照，并在每个步骤通过验收后自动封存时间旅行检查点。
          </p>
        ) : (
          <ul className="steps-list">
            {mission.checkpoints.map((cp, idx) => (
              <li
                key={cp.id}
                className="step-row"
                style={{
                  padding: '14px 0',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 16,
                }}
              >
                <div>
                  <div style={{ fontWeight: 600, fontSize: 'var(--text-body)' }}>
                    #{idx} · {cp.label}
                  </div>
                  <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
                    封存时间: {new Date(cp.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}{' '}
                    · 累计变更文件: {cp.changedFilesCount} 个
                  </div>
                </div>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={mission.status === 'executing' || Boolean(busyAction)}
                  onClick={() => void handleRollback(cp.id, cp.label)}
                >
                  {busyAction === `rb_${cp.id}` ? '回滚中...' : '回滚至此检查点'}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* 3. Feedforward AGENTS.md Guide */}
      <section className="form-section" style={{ marginBottom: 32 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap',
            marginBottom: 10,
          }}
        >
          <h2 className="section-heading" style={{ marginBottom: 0 }}>
            前馈工程地图 (AGENTS.md 规约)
          </h2>
          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="text-link-btn"
              disabled={Boolean(busyAction)}
              onClick={() => void handleLoadAgentsMd()}
            >
              查看/手写 AGENTS.md
            </button>
            <button
              type="button"
              className="text-link-btn"
              disabled={Boolean(busyAction)}
              onClick={() => void handleGenerateAgentsMd()}
            >
              {busyAction === 'gen_agents' ? '指挥官分析生成中...' : '一键生成 ~80 行 AGENTS.md'}
            </button>
          </div>
        </div>

        <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', margin: '0 0 12px' }}>
          {mission.repoGuide && mission.repoGuide.foundFiles.length > 0
            ? `已自动发现并注入前馈文件: ${mission.repoGuide.foundFiles
                .map((f) => `${f.relativePath} (${f.lineCount} 行)`)
                .join('、')}`
            : '当前工作区尚未建立 AGENTS.md，点击右上角可由指挥官自动梳理目录地图、构建测试命令与架构红线。'}
        </p>

        {showAgentsEditor && (
          <div className="step-edit-panel">
            <textarea
              className="textarea-input mono"
              style={{ minHeight: 200 }}
              value={agentsMdText}
              onChange={(e) => setAgentsMdText(e.target.value)}
              placeholder="# AGENTS.md&#10;..."
            />
            <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
              <button
                type="button"
                className="btn-primary"
                disabled={busyAction === 'save_agents' || !agentsMdText.trim()}
                onClick={() => void handleSaveAgentsMd()}
              >
                {busyAction === 'save_agents' ? '写入中...' : '保存 AGENTS.md 到工作区'}
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setShowAgentsEditor(false)}
              >
                收起编辑器
              </button>
            </div>
          </div>
        )}
      </section>

      {/* 4. Deterministic Backpressure Sensors, Protected Paths & Circuit Breakers */}
      <form className="form-section" onSubmit={handleSaveSensorAndGuard}>
        <h2 className="section-heading">确定性反馈传感器、路径护栏与熔断器</h2>

        <div className="two-col-fields" style={{ marginBottom: 16 }}>
          <label className="checkbox-row">
            <input
              type="checkbox"
              disabled={!isEditable}
              checked={optSensors}
              onChange={(e) => {
                const next = e.target.checked;
                setOptSensors(next);
                void updateHarnessPatch({ enableBackpressureSensors: next });
              }}
            />
            <span style={{ color: 'var(--text-primary)' }}>
              开启前置负反馈传感器 (越权路径还原 / 密钥与冲突扫描 / 编译门禁)
            </span>
          </label>

          <label className="checkbox-row">
            <input
              type="checkbox"
              disabled={!isEditable}
              checked={optBreaker}
              onChange={(e) => {
                const next = e.target.checked;
                setOptBreaker(next);
                void updateHarnessPatch({ enableDoomLoopBreaker: next });
              }}
            />
            <span style={{ color: 'var(--text-primary)' }}>
              开启死循环熔断器 (相同报错指纹或零 Diff 空转立即止损)
            </span>
          </label>
        </div>

        <label className="checkbox-row" style={{ marginTop: 0, marginBottom: 16 }}>
          <input
            type="checkbox"
            disabled={!isEditable}
            checked={optFastTrack}
            onChange={(e) => {
              const next = e.target.checked;
              setOptFastTrack(next);
              void updateHarnessPatch({ fastTrackGreenSteps: next });
            }}
          />
          <span style={{ color: 'var(--text-primary)' }}>
            开启确定性绿灯步骤直通验收 (Fast-Pass: 传感器 + 实跑测试全绿且文件范围收敛时免除冗余大模型验收调用)
          </span>
        </label>

        <div className="two-col-fields">
          <div className="field-group">
            <label className="field-label">
              受保护禁止修改路径 (逗号分隔，执行器误改将自动还原)
            </label>
            <input
              className="text-input mono"
              disabled={!isEditable}
              value={protectedText}
              onChange={(e) => setProtectedText(e.target.value)}
              placeholder=".env, .env.production, deploy/prod/*"
            />
          </div>

          <div className="field-group">
            <label className="field-label">单任务 Token 预算熔断上限 (0 表示不限)</label>
            <input
              type="number"
              min={0}
              step={10000}
              className="text-input tabular"
              disabled={!isEditable}
              value={tokenBudget}
              onChange={(e) => setTokenBudget(Number(e.target.value))}
            />
          </div>
        </div>

        <div className="field-group">
          <label className="field-label">
            负反馈静态检查/编译传感器命令 (每行一条，每次执行器改动后自动校验)
          </label>
          <textarea
            className="textarea-input mono"
            style={{ minHeight: 82 }}
            disabled={!isEditable}
            value={sensorText}
            onChange={(e) => setSensorText(e.target.value)}
            placeholder={'./test.sh\npython3 -m unittest discover -s tests\nnpx tsc --noEmit\ngo vet ./...'}
          />
        </div>

        {isEditable && (
          <button type="submit" className="btn-secondary">
            保存传感器与护栏规则
          </button>
        )}
      </form>

      {/* 5. Shift-Work Externalized Memory (.codeagent/PROGRESS.md) */}
      {mission.progressMarkdown && (
        <section className="form-section">
          <h2 className="section-heading">
            班次制外部化记忆账本 (.codeagent/PROGRESS.md)
          </h2>
          <pre
            className="step-edit-panel mono"
            style={{
              fontSize: 'var(--text-sm)',
              whiteSpace: 'pre-wrap',
              maxHeight: 280,
              overflowY: 'auto',
            }}
          >
            {mission.progressMarkdown}
          </pre>
        </section>
      )}
        </>
      )}
    </div>
  );
};

const HillclimbTrajectorySvg: React.FC<{ state: HillclimbRunState }> = ({ state }) => {
  if (!state.baseline) return null;
  const pts: Array<{ label: string; val: number; verdict: 'baseline' | 'kept' | 'reverted' }> = [
    { label: '#0 基线', val: state.baseline.median, verdict: 'baseline' },
  ];
  for (const it of state.iterations) {
    if (it.afterStats) {
      pts.push({
        label: `#${it.iteration}`,
        val: it.afterStats.median,
        verdict: it.verdict,
      });
    }
  }
  if (pts.length < 2) return null;

  const vals = pts.map((p) => p.val);
  const rawMin = Math.min(...vals);
  const rawMax = Math.max(...vals);
  const useLogScale = rawMin >= 0 && rawMax / Math.max(0.05, rawMin) >= 12;
  const projectVal = (v: number) => (useLogScale ? Math.log10(v + 1) : v);

  const projVals = vals.map(projectVal);
  const minVal = Math.min(...projVals);
  const maxVal = Math.max(...projVals);
  const span = Math.max(1e-6, maxVal - minVal);

  const width = 620;
  const height = 142;
  const padX = 46;
  const padY = 26;

  const toX = (idx: number) =>
    padX + (idx / Math.max(1, pts.length - 1)) * (width - padX * 2);
  const toY = (v: number) =>
    height - padY - ((projectVal(v) - minVal) / span) * (height - padY * 2);

  const polyPoints = pts.map((p, i) => `${toX(i)},${toY(p.val)}`).join(' ');

  return (
    <div
      style={{
        border: '1px solid var(--border-line)',
        borderRadius: 6,
        padding: '10px 12px',
        backgroundColor: 'var(--bg-subtle)',
      }}
    >
      <svg
        viewBox={`0 0 ${width} ${height}`}
        style={{ width: '100%', height: 142, display: 'block' }}
        role="img"
        aria-label="科学爬山指标演进趋势图"
      >
        {useLogScale && (
          <text x={width - 12} y={13} textAnchor="end" fontSize="11" fill="var(--text-muted)">
            对数纵轴 (Log10)
          </text>
        )}
        <polyline
          fill="none"
          stroke="var(--accent)"
          strokeWidth="2"
          points={polyPoints}
        />
        {pts.map((p, idx) => {
          const cx = toX(idx);
          const cy = toY(p.val);
          const fill =
            p.verdict === 'kept'
              ? 'var(--state-pass)'
              : p.verdict === 'reverted'
                ? 'var(--bg-sheet)'
                : 'var(--accent)';
          const stroke =
            p.verdict === 'kept'
              ? 'var(--state-pass)'
              : p.verdict === 'reverted'
                ? 'var(--state-warn)'
                : 'var(--accent)';
          return (
            <g key={idx}>
              <circle cx={cx} cy={cy} r={5} fill={fill} stroke={stroke} strokeWidth={2} />
              <text
                x={cx}
                y={Math.max(13, cy - 9)}
                textAnchor="middle"
                fontSize="11"
                fill="var(--text-primary)"
              >
                {p.val}
              </text>
              <text
                x={cx}
                y={height - 6}
                textAnchor="middle"
                fontSize="11"
                fill="var(--text-muted)"
              >
                {p.label}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
};

function extractCleanRegressionGateCommand(rawCmd?: string): string {
  if (!rawCmd || !rawCmd.trim()) return '';
  const clauses = rawCmd
    .split('&&')
    .map((c) => c.trim())
    .filter(Boolean);
  const nonBenchClauses = clauses.filter(
    (c) =>
      !/\bbench\b/i.test(c) &&
      !/^for\s+\w+\s+in\b/.test(c) &&
      !/METRIC=/.test(c) &&
      !/perf_counter/.test(c)
  );
  return (nonBenchClauses.length > 0 ? nonBenchClauses : clauses.slice(0, 1)).join(' && ');
}
