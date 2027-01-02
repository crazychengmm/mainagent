import React, { useEffect, useRef, useState } from 'react';
import type {
  Mission,
  MissionSummary,
  PlanStepStatus,
  PlaybookKind,
  SkillItem,
  TaskComplexityTier,
} from '../../shared/types';
import { api } from '../api';
import { MarkdownRenderer } from './MarkdownRenderer';

export type EngineeringDocSection =
  | 'requirement'
  | 'implementation'
  | 'verification'
  | 'briefing'
  | 'reference';

interface EngineeringDocsViewProps {
  mission: Mission | null;
  missions?: MissionSummary[];
  skills: SkillItem[];
  initialSection?: EngineeringDocSection;
  onQuickPrompt?: (text: string) => void;
  onMissionUpdated: (mission: Mission) => void;
  onSelectMission: (missionId: string) => void;
  onRefreshMissions: () => void;
}

export const EngineeringDocsView: React.FC<EngineeringDocsViewProps> = ({
  mission,
  missions = [],
  skills,
  initialSection,
  onQuickPrompt,
  onMissionUpdated,
  onSelectMission,
  onRefreshMissions,
}) => {
  const [section, setSection] = useState<EngineeringDocSection>(
    initialSection ?? 'requirement'
  );
  const [rawMarkdownMode, setRawMarkdownMode] = useState(false);
  const [busyAction, setBusyAction] = useState('');
  const [polishElapsedSec, setPolishElapsedSec] = useState(0);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const prevMissionStateRef = useRef<{ id?: string; status?: string }>({});

  useEffect(() => {
    if (initialSection) {
      setSection(initialSection);
    }
  }, [initialSection]);

  // Only switch to 'briefing' automatically when selecting a different completed mission
  // or when the active mission transitions INTO 'completed' — never reset tab on export/polish!
  useEffect(() => {
    const prev = prevMissionStateRef.current;
    const curId = mission?.id;
    const curStatus = mission?.status;
    if (curId !== prev.id) {
      if (!initialSection) {
        setSection(curStatus === 'completed' ? 'briefing' : 'requirement');
      }
      setFeedback('');
      setError('');
    } else if (curStatus === 'completed' && prev.status && prev.status !== 'completed') {
      if (!initialSection) {
        setSection('briefing');
      }
    }
    prevMissionStateRef.current = { id: curId, status: curStatus };
  }, [mission?.id, mission?.status, initialSection]);

  useEffect(() => {
    if (busyAction !== 'polish') {
      setPolishElapsedSec(0);
      return;
    }
    const timer = setInterval(() => {
      setPolishElapsedSec((s) => s + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [busyAction]);

  if (!mission) {
    const recentActive = missions.filter((m) => !m.archived).slice(0, 5);
    return (
      <div className="empty-workbench">
        <h2 className="section-heading">结构化工程与技术交付文档中心</h2>
        <p className="plan-summary-prose" style={{ color: 'var(--text-muted)' }}>
          融合 Cursor pstack 工程体系，从第 1 轮需求探讨到最终测试交付，全程自动沉淀 5 份结构化工程与技术文档，并支持将大任务拆解为带依赖关系的多个独立可验证子任务会话。
        </p>

        {recentActive.length > 0 && (
          <section style={{ marginTop: 18, marginBottom: 8 }}>
            <h3 className="spec-subhead">最近活跃研发会话（点击一键接续）</h3>
            <table className="docs-table">
              <thead>
                <tr>
                  <th>会话标题</th>
                  <th>工作区</th>
                  <th>进度 / 状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {recentActive.map((item) => {
                  const wsParts = item.workspacePath.replace(/\/+$/, '').split('/');
                  const repoShort = wsParts[wsParts.length - 1] || item.workspacePath;
                  return (
                    <tr key={item.id}>
                      <td style={{ fontWeight: 600 }}>{item.title}</td>
                      <td className="mono">{repoShort}/</td>
                      <td className="tabular">
                        {item.hillclimbSummary
                          ? item.hillclimbSummary
                          : item.stepCount > 0
                            ? `${item.completedStepCount}/${item.stepCount} 步`
                            : `${item.turnCount} 轮对话`}
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <button
                          type="button"
                          className="text-link-btn"
                          onClick={() => onSelectMission(item.id)}
                        >
                          进入会话 →
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        )}

        <div className="spec-guide-grid">
          <div className="spec-guide-item">
            <h3>1. 需求是什么与大任务如何拆分</h3>
            <p>
              先冻结核心数据结构与接口契约 (/architect)，通过四维吞吐量评估将复杂需求拆分为可并行或按序推进的子任务单元，支持一键批量派生独立子会话。
            </p>
          </div>
          <div className="spec-guide-item">
            <h3>2. 完成是怎么完成的与决策轨迹</h3>
            <p>
              按班次记录每一步代码变更落点、技术取舍 (Tradeoffs)、负反馈自愈修复经过，以及符合 show-me-your-work 标准的 decisions.tsv 审计表。
            </p>
          </div>
          <div className="spec-guide-item">
            <h3>3. 最终交付怎么测试与技术参考文档</h3>
            <p>
              汇总真实运行面校验命令与退出码证据、单一安全不变量证明 (/blast-radius)、一分钟 PR 交付简报以及 Diátaxis 技术维护手册，可一键落盘至项目 docs/ 目录。
            </p>
          </div>
        </div>
      </div>
    );
  }

  const spec = mission.spec;
  const suite = mission.docsSuite;
  const plan = mission.plan;

  if (!spec && !suite) {
    return (
      <div>
        <h2 className="section-heading">正在生成结构化需求与拆解文档...</h2>
        <p className="plan-summary-prose" style={{ color: 'var(--text-muted)' }}>
          指挥官正在只读检索目标仓库与前馈规约，即将建立第一版需求契约、吞吐量拆解评估与工程文档集。
        </p>
      </div>
    );
  }

  const getCurrentDocMarkdown = (): string => {
    if (!suite) return '';
    switch (section) {
      case 'requirement':
        return suite.requirementAndDecompositionDoc;
      case 'implementation':
        return suite.implementationAndDecisionsDoc;
      case 'verification':
        return suite.verificationAndBlastRadiusDoc;
      case 'briefing':
        return suite.deliveryBriefingDoc;
      case 'reference':
        return suite.technicalReferenceDoc;
    }
  };

  const handleCopyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback(`${label} 已复制到剪贴板`);
      setTimeout(() => setFeedback(''), 2400);
    } catch {
      setError('复制失败，请切换至 Markdown 源码视图手动复制');
    }
  };

  const handleRegenerateDocs = async (useAiPolish: boolean) => {
    setBusyAction(useAiPolish ? 'polish' : 'refresh');
    setError('');
    setFeedback('');
    try {
      const res = await api.regenerateDocs(mission.id, useAiPolish);
      onMissionUpdated(res.mission);
      setFeedback(
        useAiPolish
          ? '已完成 AI 深度提炼并更新全套工程与技术文档'
          : '已根据最新状态刷新全套工程文档'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '刷新文档失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleExportToRepo = async () => {
    setBusyAction('export');
    setError('');
    setFeedback('');
    try {
      const res = await api.exportDocsToRepo(mission.id);
      onMissionUpdated(res.mission);
      setFeedback(
        `已落盘 ${res.writtenFiles.length} 份结构化文档至仓库目录 ${res.exportedRelDir}`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '导出文档到仓库失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleSpawnWorkstreams = async (ids?: string[]) => {
    setBusyAction(ids && ids.length === 1 ? `spawn:${ids[0]}` : 'spawn-all');
    setError('');
    setFeedback('');
    try {
      const res = await api.spawnWorkstreams(mission.id, ids);
      onMissionUpdated(res.parentMission);
      onRefreshMissions();
      setFeedback(
        `已派生 ${res.spawnedMissions.length} 个独立子任务会话，可在左侧会话栏或下方直接点击进入`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '派生子任务会话失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleLaunchReadyWorkstreams = async () => {
    setBusyAction('launch-ready');
    setError('');
    setFeedback('');
    try {
      const res = await api.launchReadyWorkstreams(mission.id);
      onMissionUpdated(res.parentMission);
      onRefreshMissions();
      if (res.launchedMissionIds.length > 0) {
        setFeedback(
          `已并发启动 ${res.launchedMissionIds.length} 个前置就绪的子任务会话${
            res.blockedReasons.length > 0
              ? `（另有 ${res.blockedReasons.length} 个子任务等待前置依赖完成后解锁）`
              : ''
          }`
        );
      } else if (res.blockedReasons.length > 0) {
        setError(`暂无可启动子任务：${res.blockedReasons[0]}`);
      } else {
        setFeedback('所有已派生子任务均已在运行或交付完成');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '并发启动子任务失败');
    } finally {
      setBusyAction('');
    }
  };

  const workstreams = spec?.workstreams ?? [];
  const unspawnedCount = workstreams.filter((w) => !w.spawnedMissionId).length;
  const spawnedPendingCount = workstreams.filter((w) => {
    if (!w.spawnedMissionId) return false;
    const childSum = missions.find((m) => m.id === w.spawnedMissionId);
    return childSum && childSum.status === 'awaiting_approval';
  }).length;
  const trail = mission.decisionTrail ?? [];
  const steps = plan?.steps ?? [];
  const diffFiles = mission.latestDiff?.files ?? [];
  const mountedSkills = skills.filter((s) =>
    (plan?.activatedSkillIds ?? []).includes(s.id)
  );

  return (
    <div>
      <div className="docs-header-block">
        <div>
          <h2 className="section-heading" style={{ marginBottom: 4 }}>
            工程与技术文档集{spec ? ` (Spec v${spec.version})` : ''}
          </h2>
          <div className="docs-meta-line">
            {formatPlaybookShort(spec?.playbook)} · {formatTierShort(spec?.complexityTier)}
            {suite ? ` · 文档修订 #${suite.version}` : ''}
            {suite?.exportedDir ? ` · 已归档至 ${suite.exportedDir}` : ' · 实时同步至 .codeagent/docs/'}
          </div>
        </div>

        <div className="docs-toolbar-actions">
          <button
            type="button"
            className="btn-secondary"
            style={{ padding: '6px 10px' }}
            onClick={() => setRawMarkdownMode((v) => !v)}
          >
            {rawMarkdownMode ? '阅读视图' : 'Markdown 源码'}
          </button>
          {suite && (
            <button
              type="button"
              className="btn-secondary"
              style={{ padding: '6px 10px' }}
              onClick={() => void handleCopyText(getCurrentDocMarkdown(), '当前文档 Markdown')}
            >
              复制当前页
            </button>
          )}
          <button
            type="button"
            className="btn-secondary"
            style={{ padding: '6px 11px' }}
            disabled={Boolean(busyAction)}
            onClick={() => void handleRegenerateDocs(true)}
            title="调用指挥官模型按 Diátaxis 与 pstack 规范深度提炼技术参考手册与爆炸半径证明"
          >
            {busyAction === 'polish'
              ? `AI 提炼中 (${polishElapsedSec}s)...`
              : 'AI 深度提炼'}
          </button>
          <button
            type="button"
            className="btn-primary"
            style={{ padding: '6px 13px', fontSize: 'var(--text-sm)' }}
            disabled={Boolean(busyAction)}
            onClick={() => void handleExportToRepo()}
            title="将 5 份结构化工程与技术文档、INDEX.md 目录与 decisions.tsv 决策表一键落盘到项目 docs/deliverables/ 目录"
          >
            {busyAction === 'export' ? '写入中...' : '导出到仓库 docs/'}
          </button>
        </div>
      </div>

      <div
        className="segmented-tabs docs-section-tabs"
        role="tablist"
        aria-label="全生命周期工程文档切换"
      >
        <button
          type="button"
          role="tab"
          aria-selected={section === 'requirement'}
          className={`segmented-tab${section === 'requirement' ? ' is-selected' : ''}`}
          onClick={() => setSection('requirement')}
        >
          1. 需求拆解{workstreams.length > 0 ? ` (${workstreams.length})` : ''}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={section === 'implementation'}
          className={`segmented-tab${section === 'implementation' ? ' is-selected' : ''}`}
          onClick={() => setSection('implementation')}
        >
          2. 实现决策 ({trail.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={section === 'verification'}
          className={`segmented-tab${section === 'verification' ? ' is-selected' : ''}`}
          onClick={() => setSection('verification')}
        >
          3. 测试与影响面
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={section === 'briefing'}
          className={`segmented-tab${section === 'briefing' ? ' is-selected' : ''}`}
          onClick={() => setSection('briefing')}
        >
          4. PR 简报
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={section === 'reference'}
          className={`segmented-tab${section === 'reference' ? ' is-selected' : ''}`}
          onClick={() => setSection('reference')}
        >
          5. 技术手册
        </button>
      </div>

      {feedback && <div className="docs-feedback-line is-pass">{feedback}</div>}
      {error && <div className="docs-feedback-line is-fail">{error}</div>}

      {rawMarkdownMode && suite ? (
        <pre className="docs-markdown-raw mono">{getCurrentDocMarkdown()}</pre>
      ) : (
        <>
          {/* ==================== SECTION 1: REQUIREMENT & DECOMPOSITION ==================== */}
          {section === 'requirement' && spec && (
            <div className="docs-body">
              <section className="docs-section">
                <h3 className="spec-subhead">需求背景与问题定义 (What & Why)</h3>
                <p className="plan-summary-prose">{spec.problemAndGoal}</p>
              </section>

              {(spec.dataShapesAndContracts || spec.technicalDesign) && (
                <section className="docs-section">
                  <h3 className="spec-subhead">核心数据形态与模块契约 (/architect)</h3>
                  {spec.dataShapesAndContracts &&
                    (spec.dataShapesAndContracts.includes('```') ? (
                      <MarkdownRenderer content={spec.dataShapesAndContracts} />
                    ) : (
                      <pre className="docs-code-sheet mono">{spec.dataShapesAndContracts}</pre>
                    ))}
                  {spec.technicalDesign &&
                    spec.technicalDesign !== spec.dataShapesAndContracts && (
                      <MarkdownRenderer content={spec.technicalDesign} />
                    )}
                </section>
              )}

              <section className="docs-section">
                <h3 className="spec-subhead">四维吞吐量与并发拆解检查点 (Throughput Checkpoint)</h3>
                <table className="docs-table">
                  <tbody>
                    <tr>
                      <th scope="row">阻塞前置项</th>
                      <td>
                        {spec.throughputCheckpoint?.blockingFirstSteps ||
                          '先冻结核心类型定义与模块接口边界，再推进具体实现步骤。'}
                      </td>
                    </tr>
                    <tr>
                      <th scope="row">独立并行工作流</th>
                      <td>
                        {spec.throughputCheckpoint?.independentWorkstreams ||
                          (workstreams.length > 1
                            ? `已拆解为 ${workstreams.length} 个子工作流单元，无文件冲突单元可独立 Git Worktree 并行。`
                            : '当前任务改动集中于同一业务链路，单会话顺序推进效率最高。')}
                      </td>
                    </tr>
                    <tr>
                      <th scope="row">共享可变状态切分</th>
                      <td>
                        {spec.throughputCheckpoint?.sharedStateStrategy ||
                          '按模块文件职责隔离写入范围，并发执行时自动切换至独立 Git Worktree 分支。'}
                      </td>
                    </tr>
                    <tr>
                      <th scope="row">最小安全拆分依据</th>
                      <td>
                        {spec.throughputCheckpoint?.decompositionRationale ||
                          '每个执行单元结束时均需通过确定性传感器与实跑验证命令闭环。'}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </section>

              <section className="docs-section">
                <div className="docs-section-title-row">
                  <h3 className="spec-subhead" style={{ marginBottom: 0 }}>
                    大任务多阶段拆解与依赖拓扑 ({workstreams.length} 个子任务单元)
                  </h3>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {workstreams.length > 0 && unspawnedCount > 0 && (
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={Boolean(busyAction)}
                        onClick={() => void handleSpawnWorkstreams()}
                      >
                        {busyAction === 'spawn-all'
                          ? '派生中...'
                          : `批量派生 ${unspawnedCount} 个独立子会话`}
                      </button>
                    )}
                    {spawnedPendingCount > 0 && (
                      <button
                        type="button"
                        className="btn-primary"
                        style={{ padding: '6px 12px', fontSize: 'var(--text-sm)' }}
                        disabled={Boolean(busyAction)}
                        onClick={() => void handleLaunchReadyWorkstreams()}
                        title="自动检测前置依赖完成状态，一键并发启动所有依赖已就绪的子会话"
                      >
                        {busyAction === 'launch-ready'
                          ? '启动中...'
                          : `并发启动就绪子会话 (${spawnedPendingCount})`}
                      </button>
                    )}
                    {workstreams.length === 0 && onQuickPrompt && (
                      <button
                        type="button"
                        className="text-link-btn"
                        onClick={() =>
                          onQuickPrompt(
                            '当前任务规模较大，请按 pstack multi-phase-plan 规范将其拆分为多个带依赖关系的独立可验证子任务单元 (workstreams)，明确每个子任务的文件边界与独立测试方法。'
                          )
                        }
                      >
                        让指挥官拆分为多子任务
                      </button>
                    )}
                  </div>
                </div>

                {workstreams.length === 0 ? (
                  <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', marginTop: 8 }}>
                    当前任务可在单会话内通过 {steps.length || 1} 个步骤闭环交付。若需求涉及跨子系统大型改造，可点击右上角让指挥官将其拆分为多个并行或栈式子任务会话。
                  </p>
                ) : (
                  <div className="workstream-list">
                    {workstreams.map((ws) => {
                      const childSum = ws.spawnedMissionId
                        ? missions.find((m) => m.id === ws.spawnedMissionId)
                        : undefined;
                      return (
                        <div key={ws.id} className="workstream-row">
                          <div className="workstream-row-head">
                            <div>
                              <strong className="workstream-title">
                                <span className="tabular">{ws.order}. </span>
                                {ws.title}
                              </strong>
                              <span className="workstream-meta mono">
                                {ws.id} ·{' '}
                                {ws.dependsOnIds.length > 0
                                  ? `依赖 ${ws.dependsOnIds.join(', ')}`
                                  : '主干直出'}
                                {' · '}
                                {ws.canParallelize ? '可 Worktree 并行' : '按序串行'}
                              </span>
                            </div>

                            {ws.spawnedMissionId ? (
                              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                                {childSum && (
                                  <span
                                    className={`status-text ${
                                      childSum.status === 'completed'
                                        ? childSum.worktreeActive
                                          ? 'is-warn'
                                          : 'is-pass'
                                        : childSum.isRunning || childSum.status === 'executing'
                                          ? 'is-active'
                                          : childSum.status === 'needs_attention' ||
                                              childSum.status === 'failed'
                                            ? 'is-fail'
                                            : ''
                                    }`}
                                    style={{ fontSize: 'var(--text-sm)' }}
                                  >
                                    {childSum.status === 'completed'
                                      ? childSum.worktreeActive
                                        ? '待合并回主干'
                                        : '已交付'
                                      : childSum.isRunning || childSum.status === 'executing'
                                        ? '执行中'
                                        : childSum.status === 'needs_attention'
                                          ? '待人工介入'
                                          : '待授权执行'}
                                  </span>
                                )}
                                <button
                                  type="button"
                                  className="text-link-btn"
                                  onClick={() => onSelectMission(ws.spawnedMissionId!)}
                                >
                                  打开子会话 ({ws.spawnedMissionId.slice(0, 6)})
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                className="btn-secondary"
                                style={{ padding: '4px 10px' }}
                                disabled={Boolean(busyAction)}
                                onClick={() => void handleSpawnWorkstreams([ws.id])}
                              >
                                {busyAction === `spawn:${ws.id}` ? '创建中...' : '派生子会话'}
                              </button>
                            )}
                          </div>

                          <p className="workstream-goal">{ws.goalAndScope}</p>
                          <div className="workstream-foot">
                            {ws.targetFiles.length > 0 && (
                              <span className="mono">
                                文件边界: {ws.targetFiles.join(', ')}
                              </span>
                            )}
                            <span>验收判据: {ws.verificationPlan}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              <section className="docs-section">
                <h3 className="spec-subhead">
                  已敲定架构决策 ({spec.confirmedDecisions.length} 项) 与边界约束
                </h3>
                {spec.confirmedDecisions.length > 0 ? (
                  <ul className="step-criteria-list" style={{ color: 'var(--text-primary)' }}>
                    {spec.confirmedDecisions.map((d, i) => (
                      <li key={i} style={{ marginBottom: 6 }}>
                        {d}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
                    尚未冻结额外技术选型，可在左侧对话中继续补充。
                  </p>
                )}

                {spec.edgeCasesAndConstraints.length > 0 && (
                  <ul className="step-criteria-list" style={{ marginTop: 10 }}>
                    {spec.edgeCasesAndConstraints.map((c, i) => (
                      <li key={i} style={{ marginBottom: 4 }}>
                        边界约束: {c}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {spec.openQuestions.length > 0 && (
                <section className="docs-section">
                  <h3 className="spec-subhead">待决开放问题 ({spec.openQuestions.length})</h3>
                  <ul className="step-criteria-list" style={{ color: 'var(--state-warn)' }}>
                    {spec.openQuestions.map((q, i) => (
                      <li key={i} style={{ marginBottom: 6 }}>
                        {q}
                        {onQuickPrompt && (
                          <button
                            type="button"
                            className="text-link-btn"
                            style={{ marginLeft: 8 }}
                            onClick={() => onQuickPrompt(`关于「${q}」，我的决定是：`)}
                          >
                            在对话中回应
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {mountedSkills.length > 0 && (
                <section className="docs-section" style={{ borderBottom: 'none' }}>
                  <h3 className="spec-subhead">已挂载工程规程 ({mountedSkills.length})</h3>
                  <ul className="step-criteria-list">
                    {mountedSkills.map((s) => (
                      <li key={s.id} style={{ marginBottom: 4 }}>
                        <strong>{s.name}</strong>: {s.description}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </div>
          )}

          {/* ==================== SECTION 2: IMPLEMENTATION & DECISION TRAIL ==================== */}
          {section === 'implementation' && (
            <div className="docs-body">
              <section className="docs-section">
                <h3 className="spec-subhead">完成过程与分步实施记录 (How It Was Completed)</h3>
                {steps.length === 0 ? (
                  <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
                    当前尚未冻结并运行执行步骤。方案确认启动后，此处将详实记录每一步如何由 CLI 执行器落地及负反馈自愈修复细节。
                  </p>
                ) : (
                  <div className="workstream-list">
                    {steps.map((step, idx) => {
                      const last = step.attempts[step.attempts.length - 1];
                      return (
                        <div key={step.id} className="workstream-row">
                          <div className="workstream-row-head">
                            <strong className="workstream-title">
                              <span className="tabular">{idx + 1}. </span>
                              {step.title}
                            </strong>
                            <span className="mono" style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
                              状态: {formatStepStatusZh(step.status)} · 尝试 {step.attempts.length} 次
                            </span>
                          </div>
                          <p className="workstream-goal">{step.objective}</p>
                          {step.attempts.length > 1 && (
                            <p style={{ fontSize: 'var(--text-sm)', color: 'var(--state-warn)', margin: '6px 0' }}>
                              自愈修复记录: 前序尝试遇到「
                              {step.attempts[0].verdict?.summary || step.attempts[0].errorMessage || '门禁拦截'}
                              」，经自动负反馈重试后修复通过。
                            </p>
                          )}
                          {last?.workerSummary && (
                            <div className="docs-callout">
                              {last.workerSummary.slice(0, 560)}
                            </div>
                          )}
                          <div className="workstream-foot">
                            <span className="mono">
                              实际变更文件:{' '}
                              {last?.changedFiles.length
                                ? last.changedFiles.join(', ')
                                : step.targetFiles.join(', ') || '无'}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              <section className="docs-section">
                <h3 className="spec-subhead">
                  代码变更拓扑 ({diffFiles.length} 个文件) 与技术取舍 (Tradeoffs)
                </h3>
                {diffFiles.length > 0 && (
                  <table className="docs-table" style={{ marginBottom: 14 }}>
                    <thead>
                      <tr>
                        <th>状态</th>
                        <th>文件路径</th>
                        <th>增删行数</th>
                      </tr>
                    </thead>
                    <tbody>
                      {diffFiles.map((f) => (
                        <tr key={f.path}>
                          <td className="mono">{f.status}</td>
                          <td className="mono">{f.path}</td>
                          <td className="mono tabular">
                            {f.additions !== undefined || f.deletions !== undefined
                              ? `+${f.additions ?? 0} / -${f.deletions ?? 0}`
                              : '-'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}

                <ul className="step-criteria-list" style={{ color: 'var(--text-primary)' }}>
                  {(plan?.tradeoffs && plan.tradeoffs.length > 0
                    ? plan.tradeoffs
                    : spec?.confirmedDecisions.length
                      ? spec.confirmedDecisions
                      : ['采用最小侵入式改动策略 (Laziness Protocol)，复用项目既有模块边界。']
                  ).map((t, idx) => (
                    <li key={idx} style={{ marginBottom: 4 }}>
                      {t}
                    </li>
                  ))}
                </ul>
              </section>

              <section className="docs-section" style={{ borderBottom: 'none' }}>
                <div className="docs-section-title-row">
                  <h3 className="spec-subhead" style={{ marginBottom: 0 }}>
                    可审计决策轨迹表 (show-me-your-work decisions.tsv · {trail.length} 条)
                  </h3>
                  {suite?.decisionsTsv && (
                    <button
                      type="button"
                      className="text-link-btn mono"
                      onClick={() => void handleCopyText(suite.decisionsTsv, 'decisions.tsv')}
                    >
                      复制原始 TSV
                    </button>
                  )}
                </div>

                {trail.length === 0 ? (
                  <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', marginTop: 8 }}>
                    尚无决策轨迹记录。
                  </p>
                ) : (
                  <div style={{ overflowX: 'auto', marginTop: 10 }}>
                    <table className="docs-table">
                      <thead>
                        <tr>
                          <th>时间</th>
                          <th>阶段</th>
                          <th>决策与动作</th>
                          <th>原因依据</th>
                          <th>证据指针</th>
                          <th>结果</th>
                        </tr>
                      </thead>
                      <tbody>
                        {trail.map((row, idx) => (
                          <tr key={`${row.ts}-${idx}`}>
                            <td className="mono tabular">{row.ts.slice(11, 19)}</td>
                            <td className="mono">{row.phase}</td>
                            <td>{row.decision}</td>
                            <td style={{ color: 'var(--text-muted)' }}>{row.why}</td>
                            <td className="mono">{row.evidence}</td>
                            <td style={{ fontWeight: 600 }}>{row.result}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </div>
          )}

          {/* ==================== SECTION 3: VERIFICATION & BLAST RADIUS ==================== */}
          {section === 'verification' && (
            <div className="docs-body">
              <section className="docs-section">
                <h3 className="spec-subhead">
                  单一核心安全不变量与爆炸半径 (/blast-radius)
                </h3>
                <div className="docs-callout is-accent">
                  <strong>单一安全不变量 (The One Safety Invariant): </strong>
                  {plan?.safetyInvariant ||
                    '所有变更严格限定在目标模块边界内，对外公开契约保持向后兼容，并经 Harness 受保护路径护栏与自动化测试实跑确认零回归。'}
                </div>
                {(plan?.risksAndBoundaries.length ?? 0) > 0 && (
                  <ul className="step-criteria-list" style={{ marginTop: 12 }}>
                    {plan!.risksAndBoundaries.map((r, idx) => (
                      <li key={idx} style={{ marginBottom: 4 }}>
                        {r}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="docs-section">
                <h3 className="spec-subhead">真实运行面实跑测试矩阵 (Prove It Works)</h3>
                {steps.length === 0 ? (
                  <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
                    待计划生成并执行后，此处逐项展示实跑测试命令、退出码、耗时与控制台证据输出。
                  </p>
                ) : (
                  <div style={{ overflowX: 'auto' }}>
                    <table className="docs-table">
                      <thead>
                        <tr>
                          <th>步骤</th>
                          <th>实跑验证命令 / 门禁</th>
                          <th>退出码与耗时</th>
                          <th>验收结论</th>
                        </tr>
                      </thead>
                      <tbody>
                        {steps.map((s, idx) => {
                          const last = s.attempts[s.attempts.length - 1];
                          const v = last?.verification;
                          return (
                            <tr key={s.id}>
                              <td>
                                <strong className="tabular">{idx + 1}. </strong>
                                {s.title}
                              </td>
                              <td className="mono">
                                {v?.command || s.verificationCommand || 'Harness 传感器 + Diff 审查'}
                              </td>
                              <td className="mono tabular">
                                {v ? (
                                  <span
                                    style={{
                                      color:
                                        v.exitCode === 0
                                          ? 'var(--state-pass)'
                                          : 'var(--state-fail)',
                                      fontWeight: 600,
                                    }}
                                  >
                                    exit {v.exitCode} ({v.durationMs}ms)
                                  </span>
                                ) : last ? (
                                  '传感器已核验'
                                ) : (
                                  '待运行'
                                )}
                              </td>
                              <td>{last?.verdict?.summary || '待执行'}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                {steps.map((s, idx) => {
                  const last = s.attempts[s.attempts.length - 1];
                  const out = [last?.verification?.stdout, last?.verification?.stderr]
                    .filter(Boolean)
                    .join('\n')
                    .trim();
                  if (!out) return null;
                  return (
                    <div key={`${s.id}-out`} style={{ marginTop: 14 }}>
                      <div style={{ fontSize: 'var(--text-sm)', fontWeight: 600, marginBottom: 4 }}>
                        步骤 {idx + 1} 实跑标准输出证据 ({last?.verification?.command}):
                      </div>
                      <pre className="docs-code-sheet mono">{out.slice(0, 1600)}</pre>
                    </div>
                  );
                })}
              </section>

              <section className="docs-section" style={{ borderBottom: 'none' }}>
                <h3 className="spec-subhead">完整测试与爆炸半径报告全文</h3>
                <div className="docs-rendered-sheet">
                  <MarkdownRenderer content={suite?.verificationAndBlastRadiusDoc} />
                </div>
              </section>
            </div>
          )}

          {/* ==================== SECTION 4: PR DELIVERY BRIEFING ==================== */}
          {section === 'briefing' && (
            <div className="docs-body">
              <div className="docs-section-title-row" style={{ marginBottom: 12 }}>
                <h3 className="spec-subhead" style={{ marginBottom: 0 }}>
                  一分钟交付简报 (pstack opening-a-pr 标准格式)
                </h3>
                {suite && (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() =>
                      void handleCopyText(suite.deliveryBriefingDoc, 'PR 交付简报')
                    }
                  >
                    一键复制 PR 描述
                  </button>
                )}
              </div>
              <div className="docs-rendered-sheet">
                <MarkdownRenderer content={suite?.deliveryBriefingDoc} />
              </div>
            </div>
          )}

          {/* ==================== SECTION 5: TECHNICAL REFERENCE DOC ==================== */}
          {section === 'reference' && (
            <div className="docs-body">
              <div className="docs-section-title-row" style={{ marginBottom: 12 }}>
                <h3 className="spec-subhead" style={{ marginBottom: 0 }}>
                  Diátaxis 技术参考与运维维护手册
                </h3>
                {suite && (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() =>
                      void handleCopyText(suite.technicalReferenceDoc, '技术参考手册')
                    }
                  >
                    复制技术文档
                  </button>
                )}
              </div>
              <div className="docs-rendered-sheet">
                <MarkdownRenderer content={suite?.technicalReferenceDoc} />
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
};

function formatPlaybookShort(pb?: PlaybookKind): string {
  switch (pb) {
    case 'feature':
      return 'Playbook: Feature 新功能';
    case 'bug_fix':
      return 'Playbook: Bug Fix 根因修复';
    case 'refactoring':
      return 'Playbook: Refactoring 重构';
    case 'multi_phase_epic':
      return 'Playbook: Multi-Phase 多阶段拆解';
    case 'investigation':
      return 'Playbook: Investigation 架构摸底';
    case 'perf':
      return 'Playbook: Perf 性能调优';
    default:
      return 'Playbook: Feature 工程交付';
  }
}

function formatStepStatusZh(status: PlanStepStatus): string {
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

function formatTierShort(tier?: TaskComplexityTier): string {
  switch (tier) {
    case 'single_unit':
      return '单单元交付';
    case 'multi_task_epic':
      return '多子任务并行史诗';
    default:
      return '多步骤序列验证';
  }
}
