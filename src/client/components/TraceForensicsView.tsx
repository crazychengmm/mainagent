import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  FaultLayer,
  IncidentSeverity,
  Mission,
  MissionForensicsReport,
  ReflectTargetKind,
  SkillItem,
} from '../../shared/types';
import { api } from '../api';

interface TraceForensicsViewProps {
  mission: Mission | null;
  onMissionUpdated: (mission: Mission) => void;
  onSkillsUpdated?: (skills: SkillItem[]) => void;
  onJumpToDiff?: () => void;
  onSwitchToStream?: () => void;
  onPrefillChat?: (prompt: string) => void;
}

type ForensicsSubTab = 'incidents' | 'blackbox' | 'timeline' | 'reflect';
type TimelineFilter = 'all' | 'anomalies' | 'commands' | 'decisions';

export const TraceForensicsView: React.FC<TraceForensicsViewProps> = ({
  mission,
  onMissionUpdated,
  onSkillsUpdated,
  onJumpToDiff,
  onSwitchToStream,
  onPrefillChat,
}) => {
  const [report, setReport] = useState<MissionForensicsReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [subTab, setSubTab] = useState<ForensicsSubTab>('incidents');
  const [selectedStepIdx, setSelectedStepIdx] = useState(0);
  const [selectedAttemptIdx, setSelectedAttemptIdx] = useState(0);
  const [showFullPrompt, setShowFullPrompt] = useState(false);
  const [promptFilter, setPromptFilter] = useState('');
  const [timelineQuery, setTimelineQuery] = useState('');
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>('all');
  const [busyRollbackId, setBusyRollbackId] = useState('');
  const [recoveryGuidance, setRecoveryGuidance] = useState('');
  const [busyRecovery, setBusyRecovery] = useState('');
  const [reflectBusy, setReflectBusy] = useState('');
  const [reflectElapsedSec, setReflectElapsedSec] = useState(0);
  const [selectedReflectIds, setSelectedReflectIds] = useState<Set<string>>(new Set());
  const [reflectDrafts, setReflectDrafts] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const initializedForMissionRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (reflectBusy !== 'analyze') {
      setReflectElapsedSec(0);
      return;
    }
    const timer = setInterval(() => {
      setReflectElapsedSec((s) => s + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [reflectBusy]);

  useEffect(() => {
    const items = mission?.reflection?.accepted ?? [];
    const unapplied = items.filter((i) => !i.applied).map((i) => i.id);
    setSelectedReflectIds(new Set(unapplied));
    const drafts: Record<string, string> = {};
    for (const it of items) {
      drafts[it.id] = it.proposedContent;
    }
    setReflectDrafts(drafts);
  }, [
    mission?.id,
    mission?.reflection?.generatedAt,
    mission?.reflection?.lastAppliedSummary,
  ]);

  useEffect(() => {
    if (!mission) {
      setReport(null);
      initializedForMissionRef.current = undefined;
      return;
    }
    const isNewMissionSwitch = initializedForMissionRef.current !== mission.id;
    let cancelled = false;
    setLoading(true);
    void api
      .getMissionForensics(mission.id)
      .then((res) => {
        if (cancelled) return;
        setReport(res.report);
        // Only auto-pick default sub-tab when switching to a different mission; never hijack active sub-tab on refresh!
        if (isNewMissionSwitch) {
          initializedForMissionRef.current = mission.id;
          if (res.report.incidents.length > 0) {
            setSubTab('incidents');
          } else if (res.report.stepTraces.some((s) => s.attempts.length > 0)) {
            setSubTab('blackbox');
          } else {
            setSubTab('incidents');
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : '加载追溯报告失败');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mission?.id, mission?.updatedAt, mission?.events.length]);

  useEffect(() => {
    setSelectedStepIdx(0);
    setSelectedAttemptIdx(0);
    setShowFullPrompt(false);
  }, [mission?.id]);

  const filteredEvents = useMemo(() => {
    const evts = mission?.events ?? [];
    const q = timelineQuery.trim().toLowerCase();
    return evts.filter((e) => {
      if (timelineFilter === 'anomalies') {
        const isAnomaly =
          e.kind === 'error' ||
          e.kind === 'circuit_breaker' ||
          e.passed === false ||
          (e.exitCode !== null && e.exitCode !== undefined && e.exitCode !== 0);
        if (!isAnomaly) return false;
      } else if (timelineFilter === 'commands') {
        if (e.kind !== 'worker_command' && e.kind !== 'verification_result') return false;
      } else if (timelineFilter === 'decisions') {
        if (
          e.kind !== 'checkpoint_saved' &&
          e.kind !== 'acceptance_verdict' &&
          e.kind !== 'plan_ready' &&
          e.kind !== 'sensor_report'
        ) {
          return false;
        }
      }
      if (!q) return true;
      return (
        e.title.toLowerCase().includes(q) ||
        (e.detail && e.detail.toLowerCase().includes(q)) ||
        (e.command && e.command.toLowerCase().includes(q)) ||
        (e.output && e.output.toLowerCase().includes(q))
      );
    });
  }, [mission?.events, timelineFilter, timelineQuery]);

  if (!mission) {
    return (
      <div className="empty-workbench">
        <h2 className="section-heading">全链路问题追溯与黑匣子排障中心</h2>
        <p className="plan-summary-prose" style={{ color: 'var(--text-muted)' }}>
          当任务执行出现报错、测试未过、传感器拦截或交付结果不符合预期时，可在此按「五层因果归因」精准定位问题根源，回放每一班次下发给 CLI 的原始完整 Prompt、复现失败终端会话或一键时间旅行回滚止损。
        </p>
        <div className="spec-guide-grid">
          <div className="spec-guide-item">
            <h3>1. 五层自动故障定界 (Fault Attribution)</h3>
            <p>
              自动区分问题是出在「需求契约与指令层」、「CLI 执行器运行层」、「Harness 确定性传感器层」、「实跑测试断言层」还是「指挥官 Diff 验收与熔断层」。
            </p>
          </div>
          <div className="spec-guide-item">
            <h3>2. 班次级黑匣子回放与本地 CLI 续接</h3>
            <p>
              完整留存每次尝试下发给 CLI 的原始 Prompt、负反馈纠偏差异、CLI 会话 ID（支持一键复制 `agy --conversation` 在终端现场接管排查）与校验输出。
            </p>
          </div>
          <div className="spec-guide-item">
            <h3>3. 关联检查点一键止损与排障报告导出</h3>
            <p>
              每条异常直接绑定故障发生前的干净检查点锚点，支持一键无损回滚，并可导出标准 Markdown 排障复盘报告。
            </p>
          </div>
        </div>
      </div>
    );
  }

  const copyText = async (txt: string, label: string) => {
    try {
      await navigator.clipboard.writeText(txt);
      setFeedback(`${label} 已复制到剪贴板`);
      setTimeout(() => setFeedback(''), 2400);
    } catch {
      setError('复制失败，请手动选中文本复制');
    }
  };

  const handleRollback = async (cpId: string, cpLabel: string) => {
    setBusyRollbackId(cpId);
    setError('');
    setFeedback('');
    try {
      const res = await api.rollbackCheckpoint(mission.id, cpId);
      onMissionUpdated(res.mission);
      setFeedback(`已无损回滚至故障前安全快照「${cpLabel}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '检查点回滚失败');
    } finally {
      setBusyRollbackId('');
    }
  };

  const openStepAttemptBlackbox = (stepIdx: number, attemptNum?: number) => {
    const safeStepIdx = Math.max(0, Math.min((report?.stepTraces.length ?? 1) - 1, stepIdx));
    setSelectedStepIdx(safeStepIdx);
    const stepTrace = report?.stepTraces[safeStepIdx];
    if (stepTrace && attemptNum) {
      const aIdx = stepTrace.attempts.findIndex((a) => a.attemptNumber === attemptNum);
      setSelectedAttemptIdx(aIdx >= 0 ? aIdx : 0);
    } else {
      setSelectedAttemptIdx(0);
    }
    setSubTab('blackbox');
  };

  const activeStepTrace = report?.stepTraces[selectedStepIdx] ?? report?.stepTraces[0];
  const activeAttempt =
    activeStepTrace?.attempts[selectedAttemptIdx] ??
    activeStepTrace?.attempts[activeStepTrace.attempts.length - 1];

  const displayedPrompt = useMemo(() => {
    if (!activeAttempt?.dispatchedPrompt) return '';
    const q = promptFilter.trim().toLowerCase();
    if (!q) {
      return showFullPrompt
        ? activeAttempt.dispatchedPrompt
        : activeAttempt.dispatchedPrompt.slice(0, 2400);
    }
    return activeAttempt.dispatchedPrompt
      .split('\n')
      .filter((line) => line.toLowerCase().includes(q))
      .join('\n');
  }, [activeAttempt?.dispatchedPrompt, promptFilter, showFullPrompt]);

  const handleInlineIntervene = async (action: 'retry' | 'skip') => {
    setBusyRecovery(action);
    setError('');
    setFeedback('');
    try {
      const res = await api.interveneStep(mission.id, action, recoveryGuidance);
      setRecoveryGuidance('');
      onMissionUpdated(res.mission);
      setFeedback(
        action === 'retry'
          ? '已注入修复指令并重新调度当前步骤执行，可在「终端」查看实时流式输出'
          : '已跳过当前步骤并继续后续流程'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '恢复调度失败');
    } finally {
      setBusyRecovery('');
    }
  };

  const handleAnalyzeReflection = async () => {
    setReflectBusy('analyze');
    setError('');
    setFeedback('');
    try {
      const res = await api.analyzeReflection(mission.id);
      if (res.mission) {
        onMissionUpdated(res.mission);
      }
      setSubTab('reflect');
      setFeedback(
        `已完成 pstack /reflect 经验挖掘：提炼 ${res.report.accepted.length} 条可固化规则，剔除 ${res.report.rejected.length} 条一次性噪音`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '提炼会话经验失败');
    } finally {
      setReflectBusy('');
    }
  };

  const handleApplyReflection = async () => {
    const ids = Array.from(selectedReflectIds);
    if (ids.length === 0) {
      setError('请至少勾选 1 条待固化的经验规则');
      return;
    }
    setReflectBusy('apply');
    setError('');
    setFeedback('');
    try {
      const res = await api.applyReflection(mission.id, ids, reflectDrafts);
      onMissionUpdated(res.mission);
      if (res.skills && onSkillsUpdated) {
        onSkillsUpdated(res.skills);
      }
      setFeedback(
        res.mission.reflection?.lastAppliedSummary || '已成功将所选防呆经验结构化写入目标配置'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '固化防呆经验失败');
    } finally {
      setReflectBusy('');
    }
  };

  return (
    <div>
      {(mission.status === 'needs_attention' || mission.status === 'paused') && (
        <div className="action-banner is-warn" style={{ alignItems: 'flex-start', marginBottom: 14 }}>
          <div style={{ flex: 1 }}>
            <h2 style={{ margin: '0 0 4px', fontSize: 'var(--text-heading)' }}>
              现场纠偏与恢复执行: 步骤 {mission.currentStepIndex + 1}
              {mission.plan?.steps[mission.currentStepIndex]
                ? `「${mission.plan.steps[mission.currentStepIndex].title}」`
                : ''}
            </h2>
            <p
              style={{
                margin: '0 0 10px',
                fontSize: 'var(--text-sm)',
                color: 'var(--text-muted)',
              }}
            >
              定位根因或回滚快照后，可直接在此注入修复约束并重新下发当前步骤，无需切换标签页。
            </p>
            <textarea
              className="textarea-input"
              style={{ minHeight: 62, marginBottom: 8, fontSize: 'var(--text-sm)' }}
              value={recoveryGuidance}
              onChange={(e) => setRecoveryGuidance(e.target.value)}
              placeholder="可选：输入给 CLI 执行器的具体修复方向、内部签章参数或环境注意事项..."
            />
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <button
                type="button"
                className="btn-primary"
                disabled={Boolean(busyRecovery)}
                onClick={() => void handleInlineIntervene('retry')}
              >
                {busyRecovery === 'retry'
                  ? '调度中...'
                  : recoveryGuidance.trim()
                    ? '注入指令并重试'
                    : '继续/重试本步'}
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={Boolean(busyRecovery)}
                onClick={() => void handleInlineIntervene('skip')}
              >
                跳过本步
              </button>
              {onSwitchToStream && (
                <button
                  type="button"
                  className="text-link-btn"
                  onClick={onSwitchToStream}
                >
                  查看实时终端 →
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      <div className="docs-header-block">
        <div>
          <h2 className="section-heading" style={{ marginBottom: 2 }}>
            问题追溯与黑匣子排障中心
          </h2>
          <div className="docs-meta-line">
            健康评级:{' '}
            <strong className={`status-text ${healthColorClass(report?.healthStatus)}`}>
              {formatHealthLabel(report?.healthStatus)}
            </strong>
            {report
              ? ` · 累计尝试 ${report.totalAttempts} 次 · 自动重试 ${report.totalRetries} 次 · 失败命令 ${report.failedCommandCount} 次 · 护栏拦截 ${report.sensorInterceptCount} 次`
              : ''}
          </div>
        </div>

        <div className="docs-toolbar-actions">
          {report && (
            <button
              type="button"
              className="btn-secondary"
              style={{ padding: '6px 11px' }}
              onClick={() =>
                void copyText(report.postmortemMarkdown, '全链路排障诊断报告 Markdown')
              }
            >
              复制排障复盘报告
            </button>
          )}
          {onJumpToDiff && (mission.latestDiff?.files.length ?? 0) > 0 && (
            <button
              type="button"
              className="btn-secondary"
              style={{ padding: '6px 11px' }}
              onClick={onJumpToDiff}
            >
              对照代码 Diff ({mission.latestDiff!.files.length})
            </button>
          )}
        </div>
      </div>

      <div className="segmented-tabs docs-section-tabs" role="tablist" aria-label="追溯诊断视图">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'incidents'}
          className={`segmented-tab${subTab === 'incidents' ? ' is-selected' : ''}`}
          onClick={() => setSubTab('incidents')}
        >
          1. 根因定界 ({report?.incidents.length ?? 0})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'blackbox'}
          className={`segmented-tab${subTab === 'blackbox' ? ' is-selected' : ''}`}
          onClick={() => setSubTab('blackbox')}
        >
          2. 黑匣子取证 ({report?.stepTraces.length ?? 0}步)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'timeline'}
          className={`segmented-tab${subTab === 'timeline' ? ' is-selected' : ''}`}
          onClick={() => setSubTab('timeline')}
        >
          3. 时间线检索 ({mission.events.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'reflect'}
          className={`segmented-tab${subTab === 'reflect' ? ' is-selected' : ''}`}
          onClick={() => setSubTab('reflect')}
        >
          4. 反思固化{mission.reflection ? ` (${mission.reflection.accepted.length})` : ''}
        </button>
      </div>

      {feedback && <div className="docs-feedback-line is-pass">{feedback}</div>}
      {error && <div className="docs-feedback-line is-fail">{error}</div>}
      {loading && !report && (
        <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
          正在分析全链路因果轨迹与班次黑匣子...
        </p>
      )}

      {/* ==================== TAB 1: ROOT-CAUSE INCIDENTS ==================== */}
      {report && subTab === 'incidents' && (
        <div className="docs-body">
          {report.incidents.length === 0 ? (
            <section className="docs-section" style={{ borderBottom: 'none' }}>
              <div className="docs-callout is-accent">
                <strong>全链路零异常通过: </strong>
                当前会话在五层防御门禁（需求契约层、CLI 执行层、Harness 传感器层、实跑测试层、指挥官 Diff 验收层）均未检出异常或失败重试。若交付代码存在业务逻辑偏差，可切至「2. 班次黑匣子取证」核查下发给 CLI 的原始指令或一键回滚检查点。
              </div>

              {report.stepTraces.length > 0 && (
                <div style={{ overflowX: 'auto', marginTop: 14 }}>
                  <table className="docs-table">
                    <thead>
                      <tr>
                        <th>执行步骤</th>
                        <th>尝试</th>
                        <th>CLI 会话 ID</th>
                        <th>校验结果</th>
                        <th>取证</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.stepTraces.map((st) => {
                        const last = st.attempts[st.attempts.length - 1];
                        return (
                          <tr key={st.stepId}>
                            <td>
                              <strong>{st.stepIndex + 1}. </strong>
                              {st.title}
                            </td>
                            <td className="tabular">{st.attempts.length}次</td>
                            <td className="mono">
                              {last?.threadId ? last.threadId.slice(0, 12) : '-'}
                            </td>
                            <td className="mono">
                              {last?.verificationExitCode !== undefined
                                ? `exit ${last.verificationExitCode}`
                                : st.status === 'completed'
                                  ? '通过'
                                  : '待执行'}
                            </td>
                            <td style={{ whiteSpace: 'nowrap' }}>
                              <button
                                type="button"
                                className="text-link-btn"
                                onClick={() => openStepAttemptBlackbox(st.stepIndex)}
                              >
                                黑匣子 →
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          ) : (
            <div className="workstream-list" style={{ borderTop: 'none', marginTop: 0 }}>
              {report.incidents.map((inc) => (
                <div key={inc.id} className="workstream-row">
                  <div className="workstream-row-head">
                    <div>
                      <span
                        className={`status-text ${severityColorClass(inc.severity)}`}
                        style={{ marginRight: 8 }}
                      >
                        [{formatSeverityLabel(inc.severity)}]
                      </span>
                      <strong className="workstream-title">{inc.title}</strong>
                    </div>
                    <span className="workstream-meta mono">
                      归因层: {formatLayerZh(inc.layer)} ·{' '}
                      {new Date(inc.timestamp).toLocaleTimeString('zh-CN', { hour12: false })}
                    </span>
                  </div>

                  <div className="docs-callout" style={{ marginTop: 8 }}>
                    <div>
                      <strong>根因证据: </strong>
                      <code className="mono">{inc.evidence}</code>
                    </div>
                    {inc.errorFingerprint && (
                      <div style={{ marginTop: 4, color: 'var(--text-muted)' }}>
                        错误指纹: <code className="mono">{inc.errorFingerprint}</code>
                      </div>
                    )}
                    <div style={{ marginTop: 4 }}>
                      <strong>排障处置建议: </strong>
                      {inc.resolutionHint}
                    </div>
                  </div>

                  {inc.outputExcerpt && (
                    <pre className="docs-code-sheet mono" style={{ maxHeight: 180 }}>
                      {inc.outputExcerpt}
                    </pre>
                  )}

                  <div className="workstream-foot" style={{ marginTop: 8, alignItems: 'center' }}>
                    {inc.stepIndex !== undefined && (
                      <button
                        type="button"
                        className="text-link-btn"
                        onClick={() =>
                          openStepAttemptBlackbox(inc.stepIndex!, inc.attemptNumber)
                        }
                      >
                        打开步骤 {inc.stepIndex + 1} 尝试 #{inc.attemptNumber ?? 1} 黑匣子
                      </button>
                    )}

                    {inc.safeRollbackCheckpointId && mission.status !== 'executing' && (
                      <button
                        type="button"
                        className="text-link-btn"
                        disabled={Boolean(busyRollbackId)}
                        onClick={() =>
                          void handleRollback(
                            inc.safeRollbackCheckpointId!,
                            inc.safeRollbackCheckpointLabel || '故障前检查点'
                          )
                        }
                      >
                        {busyRollbackId === inc.safeRollbackCheckpointId
                          ? '回滚中...'
                          : `回滚至「${inc.safeRollbackCheckpointLabel || '故障前快照'}」`}
                      </button>
                    )}

                    {onPrefillChat && inc.severity !== 'recovered' && (
                      <button
                        type="button"
                        className="text-link-btn"
                        onClick={() =>
                          onPrefillChat(
                            `针对「${inc.title}」（证据：${inc.evidence.slice(0, 80)}），请按以下思路调整方案修复：`
                          )
                        }
                      >
                        带证据在对话室纠偏
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ==================== TAB 2: STEP & ATTEMPT BLACK-BOX ==================== */}
      {report && subTab === 'blackbox' && (
        <div className="docs-body">
          {report.stepTraces.length === 0 ? (
            <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
              当前会话尚未生成分步执行计划。
            </p>
          ) : (
            <>
              <div
                style={{
                  display: 'flex',
                  gap: 12,
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  paddingBottom: 12,
                  borderBottom: '1px solid var(--border-line)',
                }}
              >
                <label style={{ fontSize: 'var(--text-sm)', fontWeight: 600 }}>
                  选择追溯步骤:
                </label>
                <select
                  aria-label="选择追溯步骤"
                  className="select-input"
                  style={{ width: 'auto', minWidth: 220, padding: '6px 10px', fontSize: 'var(--text-sm)' }}
                  value={selectedStepIdx}
                  onChange={(e) => {
                    setSelectedStepIdx(Number(e.target.value));
                    setSelectedAttemptIdx(0);
                  }}
                >
                  {report.stepTraces.map((st) => (
                    <option key={st.stepId} value={st.stepIndex}>
                      步骤 {st.stepIndex + 1}: {st.title} ({st.attempts.length} 次尝试)
                    </option>
                  ))}
                </select>

                {activeStepTrace && activeStepTrace.attempts.length > 0 && (
                  <div className="segmented-tabs">
                    {activeStepTrace.attempts.map((att, idx) => (
                      <button
                        key={att.attemptNumber}
                        type="button"
                        className={`segmented-tab${selectedAttemptIdx === idx ? ' is-selected' : ''}`}
                        style={{ padding: '5px 10px' }}
                        onClick={() => setSelectedAttemptIdx(idx)}
                      >
                        尝试 #{att.attemptNumber}{' '}
                        {att.verdictPassed === true
                          ? '(通过)'
                          : att.verdictPassed === false || att.errorMessage
                            ? '(失败)'
                            : ''}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {!activeAttempt ? (
                <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', marginTop: 14 }}>
                  该步骤尚未启动执行，暂无班次黑匣子记录。
                </p>
              ) : (
                <>
                  <section className="docs-section">
                    <div className="docs-section-title-row">
                      <h3 className="spec-subhead" style={{ marginBottom: 0 }}>
                        现场复现凭证与时间旅行锚点
                      </h3>
                      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                        {activeAttempt.cliResumeCommand && (
                          <button
                            type="button"
                            className="text-link-btn mono"
                            onClick={() =>
                              void copyText(
                                activeAttempt.cliResumeCommand!,
                                '终端续接 CLI 会话命令'
                              )
                            }
                          >
                            复制 CLI 续接命令
                          </button>
                        )}
                        {activeAttempt.localReproTestCommand && (
                          <button
                            type="button"
                            className="text-link-btn mono"
                            onClick={() =>
                              void copyText(
                                activeAttempt.localReproTestCommand!,
                                '本地复现测试命令'
                              )
                            }
                          >
                            复制测试复现命令
                          </button>
                        )}
                        {activeStepTrace?.preStepCheckpoint &&
                          mission.status !== 'executing' && (
                            <button
                              type="button"
                              className="text-link-btn"
                              disabled={Boolean(busyRollbackId)}
                              onClick={() =>
                                void handleRollback(
                                  activeStepTrace.preStepCheckpoint!.id,
                                  activeStepTrace.preStepCheckpoint!.label
                                )
                              }
                            >
                              回滚至步前快照 ({activeStepTrace.preStepCheckpoint.label})
                            </button>
                          )}
                      </div>
                    </div>

                    <table className="docs-table">
                      <tbody>
                        <tr>
                          <th scope="row">执行器与会话 ID</th>
                          <td className="mono">
                            {activeAttempt.workerAdapter}
                            {activeAttempt.threadId ? ` · Session: ${activeAttempt.threadId}` : ''}
                            {activeAttempt.durationMs !== undefined
                              ? ` (${(activeAttempt.durationMs / 1000).toFixed(1)}s)`
                              : ''}
                          </td>
                        </tr>
                        {activeAttempt.cliResumeCommand && (
                          <tr>
                            <th scope="row">终端现场接管命令</th>
                            <td className="mono">{activeAttempt.cliResumeCommand}</td>
                          </tr>
                        )}
                        <tr>
                          <th scope="row">本班次变更文件</th>
                          <td className="mono">
                            {activeAttempt.changedFiles.length > 0
                              ? activeAttempt.changedFiles.join(', ')
                              : '(本班次未产生新文件差异)'}
                          </td>
                        </tr>
                        <tr>
                          <th scope="row">传感器与实跑校验</th>
                          <td>
                            <span
                              className={`status-text ${
                                activeAttempt.sensorPassed ? 'is-pass' : 'is-fail'
                              }`}
                            >
                              传感器: {activeAttempt.sensorPassed ? '通过' : '拦截'}
                            </span>
                            {' · '}
                            <span className="mono">
                              测试退出码:{' '}
                              {activeAttempt.verificationExitCode !== undefined
                                ? activeAttempt.verificationExitCode
                                : !activeAttempt.sensorPassed
                                  ? '前置传感器已拦截（跳过后置校验）'
                                  : '无独立命令'}
                            </span>
                          </td>
                        </tr>
                        <tr>
                          <th scope="row">指挥官验收判词</th>
                          <td>
                            {activeAttempt.verdictSummary ||
                              activeAttempt.errorMessage ||
                              '尚无验收结论'}
                          </td>
                        </tr>
                      </tbody>
                    </table>

                    {activeAttempt.failedSensors.length > 0 && (
                      <div className="docs-callout" style={{ borderLeftColor: 'var(--state-fail)' }}>
                        <strong>传感器拦截详情:</strong>
                        {activeAttempt.failedSensors.map((s, i) => (
                          <div key={i}>- {s}</div>
                        ))}
                      </div>
                    )}

                    {activeAttempt.verdictIssues.length > 0 && (
                      <div className="docs-callout" style={{ borderLeftColor: 'var(--state-warn)' }}>
                        <strong>指挥官指出的问题与修复指令:</strong>
                        {activeAttempt.verdictIssues.map((iss, i) => (
                          <div key={i}>- {iss}</div>
                        ))}
                        {activeAttempt.correctiveInstruction && (
                          <div style={{ marginTop: 4 }}>
                            纠偏指令: {activeAttempt.correctiveInstruction}
                          </div>
                        )}
                      </div>
                    )}

                    {activeAttempt.verificationOutput && (
                      <div style={{ marginTop: 10 }}>
                        <div style={{ fontSize: 'var(--text-sm)', fontWeight: 600 }}>
                          实跑验证命令标准输出 / 报错堆栈:
                        </div>
                        <pre className="docs-code-sheet mono" style={{ maxHeight: 200 }}>
                          {activeAttempt.verificationOutput}
                        </pre>
                      </div>
                    )}
                  </section>

                  {activeAttempt.promptDiffFromPrevAttempt && (
                    <section className="docs-section">
                      <h3 className="spec-subhead">
                        相比上一轮失败尝试注入的负反馈纠偏指令
                      </h3>
                      <pre className="docs-code-sheet mono">
                        {activeAttempt.promptDiffFromPrevAttempt}
                      </pre>
                    </section>
                  )}

                  <section className="docs-section" style={{ borderBottom: 'none' }}>
                    <div className="docs-section-title-row">
                      <h3 className="spec-subhead" style={{ marginBottom: 0 }}>
                        下发给 CLI 的原始完整 Prompt 黑匣子 ({activeAttempt.dispatchedPrompt.length.toLocaleString()} 字符)
                      </h3>
                      <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                        <input
                          aria-label="在 Prompt 中搜索关键字"
                          className="text-input"
                          style={{ width: 180, padding: '4px 8px', fontSize: 'var(--text-sm)' }}
                          placeholder="搜索 Prompt 关键字..."
                          value={promptFilter}
                          onChange={(e) => setPromptFilter(e.target.value)}
                        />
                        <button
                          type="button"
                          className="text-link-btn"
                          onClick={() =>
                            void copyText(activeAttempt.dispatchedPrompt, '原始下发 Prompt')
                          }
                        >
                          复制完整 Prompt
                        </button>
                      </div>
                    </div>

                    <pre className="docs-code-sheet mono" style={{ maxHeight: 320 }}>
                      {displayedPrompt || '(无匹配行)'}
                    </pre>

                    {!promptFilter && activeAttempt.dispatchedPrompt.length > 2400 && (
                      <button
                        type="button"
                        className="text-link-btn"
                        onClick={() => setShowFullPrompt((v) => !v)}
                      >
                        {showFullPrompt
                          ? '收起完整 Prompt'
                          : `展开查看全部 ${activeAttempt.dispatchedPrompt.length.toLocaleString()} 字符`}
                      </button>
                    )}
                  </section>
                </>
              )}
            </>
          )}
        </div>
      )}

      {/* ==================== TAB 3: FULL-CHAIN SEARCHABLE TIMELINE ==================== */}
      {subTab === 'timeline' && (
        <div className="docs-body">
          <div
            style={{
              display: 'flex',
              gap: 10,
              flexWrap: 'wrap',
              alignItems: 'center',
              marginBottom: 12,
            }}
          >
            <input
              aria-label="检索全链路事件与输出"
              className="text-input"
              style={{ flex: '1 1 220px', padding: '6px 10px', fontSize: 'var(--text-sm)' }}
              placeholder="输入报错关键字、命令名、文件路径或退出码检索..."
              value={timelineQuery}
              onChange={(e) => setTimelineQuery(e.target.value)}
            />
            <div className="segmented-tabs">
              <button
                type="button"
                className={`segmented-tab${timelineFilter === 'all' ? ' is-selected' : ''}`}
                style={{ padding: '5px 10px' }}
                onClick={() => setTimelineFilter('all')}
              >
                全部 ({mission.events.length})
              </button>
              <button
                type="button"
                className={`segmented-tab${timelineFilter === 'anomalies' ? ' is-selected' : ''}`}
                style={{ padding: '5px 10px' }}
                onClick={() => setTimelineFilter('anomalies')}
              >
                异常/失败
              </button>
              <button
                type="button"
                className={`segmented-tab${timelineFilter === 'commands' ? ' is-selected' : ''}`}
                style={{ padding: '5px 10px' }}
                onClick={() => setTimelineFilter('commands')}
              >
                终端命令
              </button>
              <button
                type="button"
                className={`segmented-tab${timelineFilter === 'decisions' ? ' is-selected' : ''}`}
                style={{ padding: '5px 10px' }}
                onClick={() => setTimelineFilter('decisions')}
              >
                门禁/快照
              </button>
            </div>
          </div>

          {filteredEvents.length === 0 ? (
            <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
              当前筛选条件下未找到匹配事件。
            </p>
          ) : (
            <table className="docs-table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>类型</th>
                  <th>事件 / 命令与输出证据</th>
                  <th>状态码</th>
                </tr>
              </thead>
              <tbody>
                {filteredEvents.map((evt) => {
                  const isBad =
                    evt.kind === 'error' ||
                    evt.kind === 'circuit_breaker' ||
                    evt.passed === false ||
                    (evt.exitCode !== null && evt.exitCode !== undefined && evt.exitCode !== 0);
                  return (
                    <tr key={evt.id}>
                      <td className="mono tabular">
                        {new Date(evt.timestamp).toLocaleTimeString('zh-CN', { hour12: false })}
                      </td>
                      <td className="mono">{evt.kind}</td>
                      <td>
                        <div style={{ fontWeight: 600, color: isBad ? 'var(--state-fail)' : undefined }}>
                          {evt.command ? `$ ${evt.command}` : evt.title}
                        </div>
                        {evt.detail && (
                          <div style={{ color: 'var(--text-muted)', marginTop: 2 }}>
                            {evt.detail.slice(0, 260)}
                          </div>
                        )}
                        {evt.output && (timelineQuery || isBad) && (
                          <pre className="docs-code-sheet mono" style={{ maxHeight: 140, marginTop: 6 }}>
                            {evt.output.slice(0, 900)}
                          </pre>
                        )}
                      </td>
                      <td className="mono tabular">
                        {evt.exitCode !== null && evt.exitCode !== undefined
                          ? `exit ${evt.exitCode}`
                          : evt.passed === true
                            ? 'PASS'
                            : evt.passed === false
                              ? 'FAIL'
                              : '-'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}

      {/* ==================== TAB 4: PSTACK /REFLECT LESSON DISTILLATION ==================== */}
      {subTab === 'reflect' && (
        <div className="docs-body">
          {!mission.reflection ? (
            <div className="action-banner" style={{ marginBottom: 14 }}>
              <div className="action-banner-copy">
                <h2>pstack /reflect: 把踩坑与纠正编码进确定性结构</h2>
                <p>
                  自动挖掘本次会话中的门禁拦截、失败重试与人工纠偏，剔除一次性噪音，将 6 个月后仍有效的规则审批固化至仓库{' '}
                  <code className="mono">AGENTS.md</code>、Harness 传感器门禁或团队可复用 Skill。
                </p>
              </div>
              <button
                type="button"
                className="btn-primary"
                disabled={Boolean(reflectBusy)}
                onClick={() => void handleAnalyzeReflection()}
              >
                {reflectBusy === 'analyze'
                  ? `正在挖掘经验 (${reflectElapsedSec}s)...`
                  : '从本次会话提炼经验'}
              </button>
            </div>
          ) : (
            (() => {
              const acceptedItems = mission.reflection.accepted;
              const appliedCount = acceptedItems.filter((i) => i.applied).length;
              const pendingCount = acceptedItems.length - appliedCount;
              const allApplied = acceptedItems.length > 0 && pendingCount === 0;

              return (
                <>
                  <div
                    className="docs-section-title-row"
                    style={{
                      paddingBottom: 10,
                      marginBottom: 10,
                      borderBottom: '1px solid var(--border-line)',
                    }}
                  >
                    <div>
                      <strong style={{ fontSize: 'var(--text-body)' }}>
                        pstack /reflect 结构化经验防呆结果
                      </strong>
                      <span
                        style={{
                          marginLeft: 10,
                          fontSize: 'var(--text-sm)',
                          color: 'var(--text-muted)',
                        }}
                      >
                        已写入 {appliedCount}/{acceptedItems.length} 条 · 过滤短期噪音{' '}
                        {mission.reflection.rejected.length} 条
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn-secondary"
                      style={{ padding: '5px 11px' }}
                      disabled={Boolean(reflectBusy)}
                      onClick={() => void handleAnalyzeReflection()}
                    >
                      {reflectBusy === 'analyze'
                        ? `重新挖掘中 (${reflectElapsedSec}s)...`
                        : '重新挖掘经验'}
                    </button>
                  </div>

                  <section className="docs-section" style={{ paddingTop: 4 }}>
                    <div className="docs-section-title-row">
                      <div>
                        <h3 className="spec-subhead" style={{ marginBottom: 0 }}>
                          {allApplied
                            ? `已结构化固化的长效经验 (${appliedCount} 条已生效)`
                            : appliedCount > 0
                              ? `长效防呆经验审批 (${pendingCount} 条待固化 · ${appliedCount} 条已生效)`
                              : `待审批固化的长效经验 (${acceptedItems.length} 条)`}
                        </h3>
                        {allApplied && (
                          <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', marginTop: 2 }}>
                            以下规则已全部落盘生效；如需修订文本，勾选对应条目编辑后可再次覆盖同步。
                          </div>
                        )}
                      </div>

                      {acceptedItems.length > 0 && (!allApplied || selectedReflectIds.size > 0) && (
                        <button
                          type="button"
                          className="btn-primary"
                          style={{ padding: '6px 13px', fontSize: 'var(--text-sm)' }}
                          disabled={Boolean(reflectBusy) || selectedReflectIds.size === 0}
                          onClick={() => void handleApplyReflection()}
                        >
                          {reflectBusy === 'apply'
                            ? '正在写入...'
                            : allApplied
                              ? `覆盖同步所选 (${selectedReflectIds.size})`
                              : `确认固化所选 (${selectedReflectIds.size})`}
                        </button>
                      )}
                    </div>

                    {acceptedItems.length === 0 ? (
                      <p
                        style={{
                          fontSize: 'var(--text-sm)',
                          color: 'var(--text-muted)',
                          marginTop: 8,
                        }}
                      >
                        本次会话未发现尚未覆盖的新增防呆规则（已有规则均在下方剔除列表中标注）。
                      </p>
                    ) : (
                      <div className="workstream-list">
                        {acceptedItems.map((item) => {
                          const checked = selectedReflectIds.has(item.id);
                          return (
                            <div key={item.id} className="workstream-row">
                              <div className="workstream-row-head">
                                <label className="checkbox-row" style={{ marginTop: 0 }}>
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() =>
                                      setSelectedReflectIds((prev) => {
                                        const next = new Set(prev);
                                        if (next.has(item.id)) next.delete(item.id);
                                        else next.add(item.id);
                                        return next;
                                      })
                                    }
                                  />
                                  <strong className="workstream-title">{item.problem}</strong>
                                </label>
                                <span className="workstream-meta mono">
                                  {formatReflectTargetLabel(item.targetKind)}
                                  {item.applied && (
                                    <span
                                      className="status-text is-pass"
                                      style={{ marginLeft: 8 }}
                                    >
                                      ✓ 已写入生效
                                    </span>
                                  )}
                                </span>
                              </div>

                              {item.failureExample && (
                                <p
                                  className="workstream-goal"
                                  style={{ color: 'var(--text-muted)', marginBottom: 6 }}
                                >
                                  触发证据: <code className="mono">{item.failureExample}</code>
                                </p>
                              )}

                              <textarea
                                aria-label={`编辑待固化规则 ${item.problem}`}
                                className="textarea-input mono"
                                style={{ minHeight: 62, fontSize: 'var(--text-sm)' }}
                                value={reflectDrafts[item.id] ?? item.proposedContent}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setReflectDrafts((prev) => ({
                                    ...prev,
                                    [item.id]: val,
                                  }));
                                  if (item.applied && !selectedReflectIds.has(item.id)) {
                                    setSelectedReflectIds((prev) => new Set(prev).add(item.id));
                                  }
                                }}
                              />
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>

                  {mission.reflection.structuralBacklog.length > 0 && (
                    <section className="docs-section">
                      <h3 className="spec-subhead">
                        结构化工具杠杆待办 (Build the Lever Backlog ·{' '}
                        {mission.reflection.structuralBacklog.length})
                      </h3>
                      <ul className="step-criteria-list" style={{ color: 'var(--text-primary)' }}>
                        {mission.reflection.structuralBacklog.map((b, idx) => (
                          <li key={idx} style={{ marginBottom: 6 }}>
                            <strong>{b.checkIdea}</strong>: {b.rationale}
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}

                  {mission.reflection.rejected.length > 0 && (
                    <section className="docs-section" style={{ borderBottom: 'none' }}>
                      <h3 className="spec-subhead">
                        已过滤剔除的短期噪音与重复项 ({mission.reflection.rejected.length})
                      </h3>
                      <table className="docs-table">
                        <thead>
                          <tr>
                            <th>会话现象</th>
                            <th>剔除原因 (6 个月耐久性过滤)</th>
                          </tr>
                        </thead>
                        <tbody>
                          {mission.reflection.rejected.map((r, idx) => (
                            <tr key={idx}>
                              <td>{r.finding}</td>
                              <td style={{ color: 'var(--text-muted)' }}>{r.reason}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </section>
                  )}
                </>
              );
            })()
          )}
        </div>
      )}
    </div>
  );
};

function formatHealthLabel(h?: MissionForensicsReport['healthStatus']): string {
  switch (h) {
    case 'healthy':
      return '一次直通零异常';
    case 'self_healed':
      return '经负反馈自愈通过';
    case 'degraded':
      return '存在告警记录';
    case 'blocked':
      return '存在阻塞故障待排查';
    default:
      return '正常';
  }
}

function healthColorClass(h?: MissionForensicsReport['healthStatus']): string {
  switch (h) {
    case 'healthy':
      return 'is-pass';
    case 'self_healed':
    case 'degraded':
      return 'is-warn';
    case 'blocked':
      return 'is-fail';
    default:
      return '';
  }
}

function formatSeverityLabel(s: IncidentSeverity): string {
  switch (s) {
    case 'critical':
      return '阻塞故障';
    case 'warning':
      return '运行告警';
    case 'recovered':
      return '已自愈恢复';
  }
}

function severityColorClass(s: IncidentSeverity): string {
  switch (s) {
    case 'critical':
      return 'is-fail';
    case 'warning':
      return 'is-warn';
    case 'recovered':
      return 'is-pass';
  }
}

function formatLayerZh(layer: FaultLayer): string {
  switch (layer) {
    case 'spec_or_prompt':
      return '需求与指令层';
    case 'worker_cli':
      return 'CLI 执行层';
    case 'harness_sensor':
      return '传感器护栏层';
    case 'verification_test':
      return '实跑测试层';
    case 'commander_acceptance':
      return '指挥官验收/熔断层';
    case 'system_runtime':
      return '系统通信层';
  }
}

function formatReflectTargetLabel(kind: ReflectTargetKind): string {
  switch (kind) {
    case 'agents_md':
      return '目标: 仓库 AGENTS.md';
    case 'harness_sensor':
      return '目标: Harness 传感器门禁';
    case 'skill':
      return '目标: 团队可复用 Skill';
  }
}
