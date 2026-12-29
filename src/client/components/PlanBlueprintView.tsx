import React, { useState } from 'react';
import type {
  AdapterHealth,
  ExecutionPlan,
  Mission,
  PlanStep,
  SandboxMode,
  SkillItem,
  WorkerAdapterId,
} from '../../shared/types';
import { api } from '../api';

interface PlanBlueprintViewProps {
  mission: Mission | null;
  adapters: AdapterHealth[];
  skills: SkillItem[];
  onOpenWorkersModal: () => void;
  onMissionUpdated: (mission: Mission) => void;
  onSwitchToStream: () => void;
}

const AGY_MODEL_PRESETS = [
  { value: '', label: '跟随 agy 默认模型配置' },
  { value: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
  { value: 'gemini-4-neon-xhigh', label: 'Gemini Neon (XHigh)' },
  { value: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' },
  { value: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' },
  { value: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)' },
  { value: 'gemini-4-hydrogen-medium', label: 'Gemini Hydrogen (Medium)' },
  { value: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  { value: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { value: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
];

export const PlanBlueprintView: React.FC<PlanBlueprintViewProps> = ({
  mission,
  adapters,
  skills,
  onOpenWorkersModal,
  onMissionUpdated,
  onSwitchToStream,
}) => {
  const [editingStepId, setEditingStepId] = useState<string | null>(null);
  const [stepDraft, setStepDraft] = useState<{
    title: string;
    objective: string;
    targetFilesText: string;
    verificationCommand: string;
    criteriaText: string;
  } | null>(null);
  const [showSkillAdjuster, setShowSkillAdjuster] = useState(false);
  const [busyAction, setBusyAction] = useState('');
  const [error, setError] = useState('');

  if (!mission) {
    return (
      <div>
        <h2 className="section-heading">分步作战计划 (Execution Plan)</h2>
        <p className="plan-summary-prose" style={{ color: 'var(--text-muted)' }}>
          当左侧多轮对话形成明确技术路径后，指挥官会在此生成可编辑的分步执行清单。在点击「确认方案并启动执行」前，不会对目标工作区进行任何写操作。
        </p>
      </div>
    );
  }

  const isEditable =
    mission.status === 'awaiting_approval' ||
    mission.status === 'awaiting_step_confirmation' ||
    mission.status === 'awaiting_clarification' ||
    mission.status === 'discussing' ||
    mission.status === 'paused' ||
    mission.status === 'needs_attention';

  const selectedAdapterInfo = adapters.find((a) => a.id === mission.config.workerAdapter);

  const handleApproveAndStart = async (ignoreDependencies = false) => {
    setBusyAction('approve');
    setError('');
    try {
      const res = await api.approveMission(mission.id, ignoreDependencies);
      onMissionUpdated(res.mission);
      onSwitchToStream();
    } catch (err) {
      setError(err instanceof Error ? err.message : '启动执行失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleMergeWorktreeFromPlan = async () => {
    setBusyAction('merge_wt');
    setError('');
    try {
      const res = await api.mergeWorktree(mission.id);
      onMissionUpdated(res.mission);
    } catch (err) {
      setError(err instanceof Error ? err.message : '合并隔离分支失败');
    } finally {
      setBusyAction('');
    }
  };

  const startEditingStep = (step: PlanStep) => {
    setEditingStepId(step.id);
    setStepDraft({
      title: step.title,
      objective: step.objective,
      targetFilesText: step.targetFiles.join(', '),
      verificationCommand: step.verificationCommand,
      criteriaText: step.acceptanceCriteria.join('\n'),
    });
  };

  const saveStepEdit = async (stepId: string) => {
    if (!mission.plan || !stepDraft) return;
    const nextSteps = mission.plan.steps.map((s) =>
      s.id === stepId
        ? {
            ...s,
            title: stepDraft.title.trim() || s.title,
            objective: stepDraft.objective.trim() || s.objective,
            targetFiles: stepDraft.targetFilesText
              .split(',')
              .map((f) => f.trim())
              .filter(Boolean),
            verificationCommand: stepDraft.verificationCommand.trim(),
            acceptanceCriteria: stepDraft.criteriaText
              .split('\n')
              .map((c) => c.trim())
              .filter(Boolean),
          }
        : s
    );
    await persistUpdatedPlan({ ...mission.plan, steps: nextSteps });
    setEditingStepId(null);
    setStepDraft(null);
  };

  const togglePlanSkill = async (skillId: string) => {
    if (!mission.plan) return;
    const current = mission.plan.activatedSkillIds ?? [];
    const next = current.includes(skillId)
      ? current.filter((id) => id !== skillId)
      : [...current, skillId];
    await persistUpdatedPlan({ ...mission.plan, activatedSkillIds: next });
  };

  const addStep = async () => {
    if (!mission.plan) return;
    const newStep: PlanStep = {
      id: `step-manual-${Date.now()}`,
      title: '新增自定义步骤',
      objective: '请填写需要执行器完成的具体修改内容...',
      targetFiles: [],
      verificationCommand: '',
      acceptanceCriteria: ['代码修改完成且验证无报错'],
      status: 'pending',
      attempts: [],
    };
    const updatedPlan = { ...mission.plan, steps: [...mission.plan.steps, newStep] };
    await persistUpdatedPlan(updatedPlan);
    startEditingStep(newStep);
  };

  const removeStep = async (stepId: string) => {
    if (!mission.plan || mission.plan.steps.length <= 1) return;
    const updatedPlan = {
      ...mission.plan,
      steps: mission.plan.steps.filter((s) => s.id !== stepId),
    };
    await persistUpdatedPlan(updatedPlan);
  };

  const moveStep = async (idx: number, delta: -1 | 1) => {
    if (!mission.plan) return;
    const targetIdx = idx + delta;
    if (targetIdx < 0 || targetIdx >= mission.plan.steps.length) return;
    const copy = [...mission.plan.steps];
    const [moved] = copy.splice(idx, 1);
    copy.splice(targetIdx, 0, moved);
    await persistUpdatedPlan({ ...mission.plan, steps: copy });
  };

  const persistUpdatedPlan = async (plan: ExecutionPlan) => {
    setError('');
    try {
      const res = await api.updatePlanAndConfig(mission.id, { plan });
      onMissionUpdated(res.mission);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存计划变更失败');
    }
  };

  const handleConfigChange = async (
    patch: Partial<{
      workerAdapter: WorkerAdapterId;
      sandboxMode: SandboxMode;
      workerModel: string;
    }>
  ) => {
    try {
      const res = await api.updatePlanAndConfig(mission.id, { config: patch });
      onMissionUpdated(res.mission);
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新配置失败');
    }
  };

  const plan = mission.plan;
  if (!plan) {
    return (
      <div>
        <div className="action-banner">
          <div className="action-banner-copy">
            <h2>
              {mission.status === 'drafting_plan'
                ? '指挥官正在推演方案...'
                : '当前处于需求探讨阶段，尚未冻结执行步骤'}
            </h2>
            <p>
              {mission.status === 'drafting_plan'
                ? '正在结合代码库上下文与多轮对话更新规格与计划...'
                : '你可以在左侧继续回答指挥官的澄清问题，或切换到「收敛定稿」模式让指挥官立即输出分步计划。'}
            </p>
          </div>
        </div>
      </div>
    );
  }

  const activatedSkills = skills.filter((s) => (plan.activatedSkillIds ?? []).includes(s.id));
  const hasPendingSteps = plan.steps.some(
    (s) => s.status !== 'completed' && s.status !== 'skipped'
  );

  return (
    <div>
      {(mission.status === 'awaiting_approval' ||
        (mission.status === 'awaiting_clarification' && hasPendingSteps)) && (
        <div className="action-banner">
          <div className="action-banner-copy">
            <h2>分步计划 v{mission.planVersion || 1} 已就绪，可继续左侧对话打磨或确认启动</h2>
            <p>
              确认后将携带 {activatedSkills.length} 项 Skills 规程，把待执行的步骤下发给{' '}
              <strong>{selectedAdapterInfo?.label || mission.config.workerAdapter}</strong>。
            </p>
          </div>
          <button
            type="button"
            className="btn-primary"
            disabled={busyAction === 'approve'}
            onClick={() => void handleApproveAndStart()}
          >
            {busyAction === 'approve' ? '启动中...' : '确认方案并启动执行'}
          </button>
        </div>
      )}

      {mission.status === 'awaiting_step_confirmation' && (
        <div className="action-banner">
          <div className="action-banner-copy">
            <h2>单步确认卡点：前序步骤已验收通过</h2>
            <p>
              你可以先查看 Diff 或在左侧对话框要求修改后续计划；确认无误后点击右侧按钮推进第{' '}
              {mission.currentStepIndex + 1} 步。
            </p>
          </div>
          <button
            type="button"
            className="btn-primary"
            disabled={busyAction === 'approve'}
            onClick={() => void handleApproveAndStart()}
          >
            继续执行第 {mission.currentStepIndex + 1} 步
          </button>
        </div>
      )}

      {(mission.status === 'paused' || mission.status === 'needs_attention') && (
        <div className="action-banner is-warn">
          <div className="action-banner-copy">
            <h2>
              {mission.status === 'paused'
                ? '执行处于暂停状态'
                : '当前步骤已挂起，等待多轮对话决策'}
            </h2>
            <p>
              你可以在左侧对话框直接告诉指挥官修改方案，也可以手工编辑下方步骤后点击恢复执行。
            </p>
          </div>
          <button
            type="button"
            className="btn-primary"
            disabled={busyAction === 'approve'}
            onClick={() => void handleApproveAndStart()}
          >
            继续执行剩余步骤
          </button>
        </div>
      )}

      {mission.status === 'completed' && (
        <div className="action-banner is-pass">
          <div className="action-banner-copy">
            <h2>
              本轮计划步骤已全部验收通过
              {mission.worktree?.status === 'active'
                ? `（变更位于隔离分支 ${mission.worktree.branchName}）`
                : ''}
            </h2>
            <p style={{ whiteSpace: 'pre-wrap' }}>
              {mission.finalSummary || '如需开启下一轮增量修改，直接在左侧对话框继续发送需求即可。'}
            </p>
          </div>
          {mission.worktree?.status === 'active' && (
            <button
              type="button"
              className="btn-primary"
              disabled={Boolean(busyAction)}
              onClick={() => void handleMergeWorktreeFromPlan()}
            >
              {busyAction === 'merge_wt'
                ? '合并中...'
                : `合并回主分支 (${mission.worktree.baseBranch})`}
            </button>
          )}
        </div>
      )}

      {error && (
        <div style={{ marginBottom: 12 }}>
          <p style={{ color: 'var(--state-fail)', fontSize: 'var(--text-body)', margin: 0 }}>
            {error}
          </p>
          {error.includes('前置依赖守卫拦截') && (
            <button
              type="button"
              className="text-link-btn"
              style={{ marginTop: 6 }}
              disabled={busyAction === 'approve'}
              onClick={() => void handleApproveAndStart(true)}
            >
              确认忽略前置依赖并强制启动执行 →
            </button>
          )}
        </div>
      )}

      {isEditable && (
        <div className="config-strip">
          <div>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'baseline',
              }}
            >
              <label className="field-label" htmlFor="plan-adapter-select">
                被指挥 CLI 执行器
              </label>
              <button type="button" className="text-link-btn" onClick={onOpenWorkersModal}>
                配置自研 CLI
              </button>
            </div>
            <select
              id="plan-adapter-select"
              className="select-input"
              value={mission.config.workerAdapter}
              onChange={(e) => void handleConfigChange({ workerAdapter: e.target.value })}
            >
              {adapters.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label} {a.available ? '(已就绪)' : '(待配置 CLI 路径)'}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="field-label" htmlFor="plan-sandbox-select">
              沙箱写入策略
            </label>
            <select
              id="plan-sandbox-select"
              className="select-input"
              value={mission.config.sandboxMode}
              onChange={(e) =>
                void handleConfigChange({ sandboxMode: e.target.value as SandboxMode })
              }
            >
              <option value="workspace-write">工作区读写 (workspace-write)</option>
              <option value="read-only">只读模式 (read-only)</option>
              <option value="danger-full-access">完整系统访问 (full-access)</option>
            </select>
          </div>
          {mission.config.workerAdapter === 'agy' && (
            <div style={{ gridColumn: '1 / -1' }}>
              <label className="field-label" htmlFor="plan-agy-model-select">
                Antigravity CLI (agy) 模型选择
              </label>
              <select
                id="plan-agy-model-select"
                className="select-input mono"
                value={mission.config.workerModel || ''}
                onChange={(e) => void handleConfigChange({ workerModel: e.target.value })}
              >
                {AGY_MODEL_PRESETS.map((m) => (
                  <option key={m.value || 'default'} value={m.value}>
                    {m.label}
                    {m.value ? ` (${m.value})` : ''}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div style={{ gridColumn: '1 / -1' }}>
            <label className="checkbox-row" style={{ marginTop: 0 }}>
              <input
                type="checkbox"
                checked={mission.config.harness.useGitWorktree}
                onChange={(e) => {
                  const nextWt = e.target.checked;
                  void api
                    .updatePlanAndConfig(mission.id, {
                      config: { harness: { useGitWorktree: nextWt } },
                    })
                    .then((r) => onMissionUpdated(r.mission));
                }}
              />
              <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
                启用 Git Worktree 独立分支沙箱隔离（主工作区零污染，验收后可一键合并回主分支）
              </span>
            </label>
          </div>
        </div>
      )}

      <div style={{ marginBottom: 20, fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
        <span>
          已挂载实战 Skills:{' '}
          <strong style={{ color: 'var(--text-primary)' }}>
            {activatedSkills.length > 0
              ? activatedSkills.map((s) => s.name).join(' · ')
              : '未挂载额外 Skill'}
          </strong>
        </span>
        {isEditable && (
          <button
            type="button"
            className="text-link-btn"
            style={{ marginLeft: 14 }}
            onClick={() => setShowSkillAdjuster((v) => !v)}
          >
            {showSkillAdjuster ? '收起技能选择' : '增减挂载 Skills'}
          </button>
        )}

        {isEditable && showSkillAdjuster && (
          <div className="skills-checklist-grid">
            {skills
              .filter((s) => s.enabled)
              .map((s) => (
                <label key={s.id} className="checkbox-row" style={{ marginTop: 0 }}>
                  <input
                    type="checkbox"
                    checked={(plan.activatedSkillIds ?? []).includes(s.id)}
                    onChange={() => void togglePlanSkill(s.id)}
                  />
                  <span style={{ color: 'var(--text-primary)' }}>{s.name}</span>
                </label>
              ))}
          </div>
        )}
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'baseline',
          justifyContent: 'space-between',
          marginBottom: 12,
        }}
      >
        <h2 className="section-heading" style={{ marginBottom: 0 }}>
          分步执行清单 ({plan.steps.length} 步 · v{mission.planVersion || 1})
        </h2>
        {isEditable && (
          <button type="button" className="text-link-btn" onClick={() => void addStep()}>
            手动新增步骤
          </button>
        )}
      </div>

      <ol className="steps-list">
        {plan.steps.map((step, idx) => {
          const isEditingThis = editingStepId === step.id && stepDraft !== null;
          const lastAttempt = step.attempts[step.attempts.length - 1];
          const isRunningStep =
            step.status === 'running' ||
            step.status === 'verifying' ||
            step.status === 'retrying';

          return (
            <li
              key={step.id}
              className={`step-row${isRunningStep ? ' is-running' : ''}`}
            >
              <div className="step-row-header">
                <h3 className="step-title">
                  <span className="tabular">{idx + 1}. </span>
                  {step.title}
                </h3>
                <span className={`status-text ${stepStatusColorClass(step.status)}`}>
                  {formatStepStatus(step.status)}
                </span>
              </div>

              {isEditingThis && stepDraft ? (
                <div className="step-edit-panel">
                  <div className="field-group">
                    <label className="field-label">步骤标题</label>
                    <input
                      className="text-input"
                      value={stepDraft.title}
                      onChange={(e) =>
                        setStepDraft({ ...stepDraft, title: e.target.value })
                      }
                    />
                  </div>
                  <div className="field-group">
                    <label className="field-label">下发给执行器的行动指令</label>
                    <textarea
                      className="textarea-input"
                      value={stepDraft.objective}
                      onChange={(e) =>
                        setStepDraft({ ...stepDraft, objective: e.target.value })
                      }
                    />
                  </div>
                  <div className="field-group">
                    <label className="field-label">预计涉及文件 (逗号分隔)</label>
                    <input
                      className="text-input mono"
                      value={stepDraft.targetFilesText}
                      onChange={(e) =>
                        setStepDraft({ ...stepDraft, targetFilesText: e.target.value })
                      }
                    />
                  </div>
                  <div className="field-group">
                    <label className="field-label">自动化验证命令 (可留空)</label>
                    <input
                      className="text-input mono"
                      value={stepDraft.verificationCommand}
                      onChange={(e) =>
                        setStepDraft({ ...stepDraft, verificationCommand: e.target.value })
                      }
                    />
                  </div>
                  <div className="field-group">
                    <label className="field-label">验收标准 (每行一条)</label>
                    <textarea
                      className="textarea-input"
                      style={{ minHeight: 80 }}
                      value={stepDraft.criteriaText}
                      onChange={(e) =>
                        setStepDraft({ ...stepDraft, criteriaText: e.target.value })
                      }
                    />
                  </div>
                  <div style={{ display: 'flex', gap: 10 }}>
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={() => void saveStepEdit(step.id)}
                    >
                      保存步骤修改
                    </button>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => {
                        setEditingStepId(null);
                        setStepDraft(null);
                      }}
                    >
                      取消
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <p className="step-objective">{step.objective}</p>
                  {step.acceptanceCriteria.length > 0 && (
                    <ul className="step-criteria-list">
                      {step.acceptanceCriteria.map((c, cIdx) => (
                        <li key={cIdx}>{c}</li>
                      ))}
                    </ul>
                  )}

                  <div className="step-meta-footer">
                    <div>
                      {step.targetFiles.length > 0 && (
                        <span className="mono" style={{ marginRight: 16 }}>
                          文件: {step.targetFiles.join(', ')}
                        </span>
                      )}
                      {step.verificationCommand && (
                        <span className="mono">校验: {step.verificationCommand}</span>
                      )}
                    </div>

                    {isEditable && step.status !== 'completed' && (
                      <div style={{ display: 'flex', gap: 12 }}>
                        <button
                          type="button"
                          className="text-link-btn"
                          onClick={() => startEditingStep(step)}
                        >
                          手工微调
                        </button>
                        {idx > 0 && (
                          <button
                            type="button"
                            className="text-link-btn"
                            onClick={() => void moveStep(idx, -1)}
                          >
                            上移
                          </button>
                        )}
                        {idx < plan.steps.length - 1 && (
                          <button
                            type="button"
                            className="text-link-btn"
                            onClick={() => void moveStep(idx, 1)}
                          >
                            下移
                          </button>
                        )}
                        {plan.steps.length > 1 && (
                          <button
                            type="button"
                            className="btn-danger-text"
                            style={{ padding: 0 }}
                            onClick={() => void removeStep(step.id)}
                          >
                            删除
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {lastAttempt?.verdict && (
                    <div
                      style={{
                        marginTop: 10,
                        fontSize: 'var(--text-sm)',
                        color: lastAttempt.verdict.passed
                          ? 'var(--state-pass)'
                          : 'var(--state-fail)',
                      }}
                    >
                      最近一次验收 ({step.attempts.length} 次尝试): {lastAttempt.verdict.summary}
                    </div>
                  )}
                </>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
};

function formatStepStatus(status: PlanStep['status']): string {
  switch (status) {
    case 'pending':
      return '待执行';
    case 'running':
      return '执行器编码中';
    case 'verifying':
      return '验收检查中';
    case 'retrying':
      return '自动修复重试中';
    case 'completed':
      return '验收通过';
    case 'failed':
      return '验收未通过';
    case 'skipped':
      return '已跳过';
  }
}

function stepStatusColorClass(status: PlanStep['status']): string {
  switch (status) {
    case 'completed':
      return 'is-pass';
    case 'running':
    case 'verifying':
    case 'retrying':
      return 'is-active';
    case 'failed':
      return 'is-fail';
    default:
      return '';
  }
}
