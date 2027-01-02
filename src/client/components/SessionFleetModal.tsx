import React, { useMemo, useState } from 'react';
import type { Mission, MissionSummary } from '../../shared/types';
import { api } from '../api';
import { formatMissionStatus, missionStatusColor } from './SessionRail';

interface SessionFleetModalProps {
  missions: MissionSummary[];
  onSelectMission: (id: string) => void;
  onJumpToMissionTrace: (id: string) => void;
  onForkedMission: (mission: Mission) => void;
  onDeletedMissions?: (ids: string[]) => void;
  onRefresh: () => void;
  onClose: () => void;
}

type FleetFilter = 'active' | 'running' | 'attention' | 'anomaly' | 'archived';

export const SessionFleetModal: React.FC<SessionFleetModalProps> = ({
  missions,
  onSelectMission,
  onJumpToMissionTrace,
  onForkedMission,
  onDeletedMissions,
  onRefresh,
  onClose,
}) => {
  const [filter, setFilter] = useState<FleetFilter>('active');
  const [repoFilter, setRepoFilter] = useState<string>('ALL');
  const [search, setSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const activeMissions = missions.filter((m) => !m.archived);
  const runningList = activeMissions.filter(
    (m) => m.isRunning || m.status === 'executing' || m.status === 'drafting_plan'
  );
  const attentionList = activeMissions.filter((m) => m.needsAttention);
  const anomalyList = activeMissions.filter(
    (m) =>
      m.anomalyCount > 0 ||
      m.retryCount > 0 ||
      m.status === 'failed' ||
      m.status === 'needs_attention'
  );
  const archivedCount = missions.filter((m) => m.archived).length;

  const repoOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of missions) {
      if (!map.has(m.workspacePath)) {
        const parts = m.workspacePath.replace(/\/+$/, '').split('/');
        map.set(m.workspacePath, parts[parts.length - 1] || m.workspacePath);
      }
    }
    return Array.from(map.entries());
  }, [missions]);

  const filteredList = useMemo(() => {
    const q = search.trim().toLowerCase();
    return missions.filter((m) => {
      if (repoFilter !== 'ALL' && m.workspacePath !== repoFilter) return false;
      if (filter === 'archived') {
        if (!m.archived) return false;
      } else {
        if (m.archived) return false;
        if (
          filter === 'running' &&
          !(m.isRunning || m.status === 'executing' || m.status === 'drafting_plan')
        ) {
          return false;
        }
        if (filter === 'attention' && !m.needsAttention) return false;
        if (
          filter === 'anomaly' &&
          !(
            m.anomalyCount > 0 ||
            m.retryCount > 0 ||
            m.status === 'failed' ||
            m.status === 'needs_attention'
          )
        ) {
          return false;
        }
      }
      if (!q) return true;
      return (
        m.title.toLowerCase().includes(q) ||
        m.workspacePath.toLowerCase().includes(q) ||
        (m.lastAnomalySummary && m.lastAnomalySummary.toLowerCase().includes(q))
      );
    });
  }, [missions, filter, repoFilter, search]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleBatch = async (
    action:
      | 'archive_completed'
      | 'delete_archived'
      | 'pause_all'
      | 'archive_selected'
      | 'unarchive_selected'
      | 'delete_selected'
      | 'pause_selected',
    ids?: string[]
  ) => {
    setBusy(action);
    setError('');
    try {
      await api.batchManageSessions(action, ids);
      if (action === 'delete_selected' && ids) {
        onDeletedMissions?.(ids);
      }
      setSelectedIds(new Set());
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '批量操作失败');
    } finally {
      setBusy('');
    }
  };

  const handleQuickApprove = async (id: string) => {
    setBusy(id);
    setError('');
    try {
      await api.approveMission(id);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '启动执行失败');
    } finally {
      setBusy('');
    }
  };

  const handleQuickPause = async (id: string) => {
    setBusy(id);
    setError('');
    try {
      await api.pauseMission(id);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '暂停失败');
    } finally {
      setBusy('');
    }
  };

  const handleQuickMerge = async (id: string) => {
    setBusy(`merge_${id}`);
    setError('');
    try {
      await api.mergeWorktree(id);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '合并隔离分支失败');
    } finally {
      setBusy('');
    }
  };

  const handleQuickFork = async (id: string) => {
    setBusy(`fork_${id}`);
    setError('');
    try {
      const res = await api.forkMission(id);
      onRefresh();
      onForkedMission(res.mission);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '分叉会话失败');
    } finally {
      setBusy('');
    }
  };

  const selectedArray = Array.from(selectedIds);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="全局多会话并发与健康调度矩阵"
        className="modal-sheet modal-sheet-wide"
        style={{ maxWidth: 980 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2>全局多会话并发与健康调度矩阵</h2>
          <button type="button" className="btn-secondary" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="fleet-modal-body">
          <div className="token-summary-grid" style={{ padding: '10px 0' }}>
            <div className="token-metric-cell">
              <div className="token-metric-label">活跃会话总数</div>
              <div className="token-metric-value tabular">{activeMissions.length}</div>
            </div>
            <div className="token-metric-cell">
              <div className="token-metric-label">后台并发运行中</div>
              <div className="token-metric-value tabular" style={{ color: 'var(--accent)' }}>
                {runningList.length}
              </div>
            </div>
            <div className="token-metric-cell">
              <div className="token-metric-label">等待你拍板确认</div>
              <div className="token-metric-value tabular" style={{ color: 'var(--state-warn)' }}>
                {attentionList.length}
              </div>
            </div>
            <div className="token-metric-cell">
              <div className="token-metric-label">含重试自愈 / 待排查异常</div>
              <div
                className="token-metric-value tabular"
                style={{ color: anomalyList.length > 0 ? 'var(--state-fail)' : undefined }}
              >
                {anomalyList.length}
              </div>
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 10,
              alignItems: 'center',
              justifyContent: 'space-between',
              margin: '14px 0',
            }}
          >
            <div className="segmented-tabs">
              <button
                type="button"
                className={`segmented-tab${filter === 'active' ? ' is-selected' : ''}`}
                onClick={() => setFilter('active')}
              >
                全部活跃 ({activeMissions.length})
              </button>
              <button
                type="button"
                className={`segmented-tab${filter === 'running' ? ' is-selected' : ''}`}
                onClick={() => setFilter('running')}
              >
                运行中 ({runningList.length})
              </button>
              <button
                type="button"
                className={`segmented-tab${filter === 'attention' ? ' is-selected' : ''}`}
                onClick={() => setFilter('attention')}
              >
                待拍板 ({attentionList.length})
              </button>
              <button
                type="button"
                className={`segmented-tab${filter === 'anomaly' ? ' is-selected' : ''}`}
                onClick={() => setFilter('anomaly')}
              >
                异常/重试 ({anomalyList.length})
              </button>
              <button
                type="button"
                className={`segmented-tab${filter === 'archived' ? ' is-selected' : ''}`}
                onClick={() => setFilter('archived')}
              >
                已归档 ({archivedCount})
              </button>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <select
                aria-label="按项目仓库筛选"
                className="select-input"
                style={{ width: 'auto', padding: '6px 10px', fontSize: 'var(--text-sm)' }}
                value={repoFilter}
                onChange={(e) => setRepoFilter(e.target.value)}
              >
                <option value="ALL">全部项目仓库 ({repoOptions.length})</option>
                {repoOptions.map(([wsPath, name]) => (
                  <option key={wsPath} value={wsPath}>
                    {name}/
                  </option>
                ))}
              </select>

              <input
                aria-label="搜索会话或报错"
                className="text-input"
                style={{ width: 190, padding: '6px 10px', fontSize: 'var(--text-sm)' }}
                placeholder="搜索标题 / 异常摘要..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 10,
              alignItems: 'center',
              justifyContent: 'space-between',
              marginBottom: 14,
              paddingBottom: 12,
              borderBottom: '1px solid var(--border-line)',
            }}
          >
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              {selectedArray.length > 0 ? (
                <>
                  <span style={{ fontSize: 'var(--text-sm)', fontWeight: 600 }}>
                    已选 {selectedArray.length} 个会话:
                  </span>
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ padding: '4px 10px' }}
                    disabled={Boolean(busy)}
                    onClick={() =>
                      void handleBatch(
                        filter === 'archived' ? 'unarchive_selected' : 'archive_selected',
                        selectedArray
                      )
                    }
                  >
                    {filter === 'archived' ? '批量恢复' : '批量归档'}
                  </button>
                  <button
                    type="button"
                    className="btn-danger-text"
                    disabled={Boolean(busy)}
                    onClick={() => void handleBatch('delete_selected', selectedArray)}
                  >
                    批量删除 ({selectedArray.length})
                  </button>
                </>
              ) : (
                <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
                  勾选左侧复选框可批量归档或清理会话；点击「追溯排障」可直接查看该会话的黑匣子指令与根因定界。
                </span>
              )}
            </div>

            <div style={{ display: 'flex', gap: 10 }}>
              {runningList.length > 0 && (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={Boolean(busy)}
                  onClick={() => void handleBatch('pause_all')}
                >
                  暂停全部运行 ({runningList.length})
                </button>
              )}
              <button
                type="button"
                className="btn-secondary"
                disabled={Boolean(busy)}
                onClick={() => void handleBatch('archive_completed')}
              >
                一键归档已交付
              </button>
              {archivedCount > 0 && filter === 'archived' && (
                <button
                  type="button"
                  className="btn-danger-text"
                  disabled={Boolean(busy)}
                  onClick={() => void handleBatch('delete_archived')}
                >
                  清空全部归档 ({archivedCount})
                </button>
              )}
            </div>
          </div>

          {error && (
            <p style={{ color: 'var(--state-fail)', fontSize: 'var(--text-sm)' }}>{error}</p>
          )}

          {filteredList.length === 0 ? (
            <p style={{ fontSize: 'var(--text-body)', color: 'var(--text-muted)' }}>
              当前筛选条件下没有会话记录。
            </p>
          ) : (
            <div className="fleet-table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th style={{ width: 32 }}>
                      <input
                        type="checkbox"
                        aria-label="全选当前列表"
                        checked={
                          filteredList.length > 0 &&
                          filteredList.every((m) => selectedIds.has(m.id))
                        }
                        onChange={() => {
                          const allSelected = filteredList.every((m) => selectedIds.has(m.id));
                          if (allSelected) {
                            setSelectedIds(new Set());
                          } else {
                            setSelectedIds(new Set(filteredList.map((m) => m.id)));
                          }
                        }}
                      />
                    </th>
                    <th>项目 / 沙箱分支</th>
                    <th>会话标题与父子拓扑</th>
                    <th>状态与健康诊断</th>
                    <th>进度 / Token</th>
                    <th>快捷调度与追溯</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredList.map((m) => {
                    const repoParts = m.workspacePath.replace(/\/+$/, '').split('/');
                    const repoBase = repoParts[repoParts.length - 1] || m.workspacePath;
                    const canApprove =
                      m.status === 'awaiting_approval' ||
                      m.status === 'awaiting_step_confirmation';
                    const hasIssue =
                      m.unresolvedAnomalyCount > 0 ||
                      m.status === 'failed' ||
                      m.status === 'needs_attention';

                    return (
                      <tr key={m.id}>
                        <td>
                          <input
                            type="checkbox"
                            checked={selectedIds.has(m.id)}
                            onChange={() => toggleSelect(m.id)}
                          />
                        </td>
                        <td className="mono">
                          <div>{repoBase}/</div>
                          {m.worktreeBranch && (
                            <div style={{ color: 'var(--accent)' }}>{m.worktreeBranch}</div>
                          )}
                        </td>
                        <td>
                          <button
                            type="button"
                            className="text-link-btn"
                            style={{
                              color: 'var(--text-primary)',
                              fontWeight: 600,
                              whiteSpace: 'normal',
                              textAlign: 'left',
                            }}
                            onClick={() => {
                              onSelectMission(m.id);
                              onClose();
                            }}
                          >
                            {m.pinned ? '★ ' : ''}
                            {m.parentMissionId ? '↳ ' : ''}
                            {m.title}
                          </button>
                          {(m.childCount ?? 0) > 0 && (
                            <div style={{ color: 'var(--text-muted)' }}>
                              含 {m.childCount} 个拆分子会话
                            </div>
                          )}
                        </td>
                        <td>
                          <div className={`status-text ${missionStatusColor(m.status)}`}>
                            {formatMissionStatus(m.status)}
                          </div>
                          {hasIssue ? (
                            <div style={{ color: 'var(--state-fail)' }}>
                              异常待排查: {m.lastAnomalySummary || '需人工核查'}
                            </div>
                          ) : m.retryCount > 0 ? (
                            <div style={{ color: 'var(--state-warn)' }}>
                              经 {m.retryCount} 次自愈重试通过
                            </div>
                          ) : (
                            <div style={{ color: 'var(--text-muted)' }}>零异常</div>
                          )}
                        </td>
                        <td className="tabular">
                          <div>
                            {m.hillclimbSummary
                              ? `${m.hillclimbSummary} · ${m.turnCount} 轮`
                              : `${m.completedStepCount}/${m.stepCount} 步 · ${m.turnCount} 轮`}
                          </div>
                          <div style={{ color: 'var(--text-muted)' }}>
                            {m.totalTokens.toLocaleString()} tok
                          </div>
                        </td>
                        <td>
                          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className="text-link-btn"
                              onClick={() => {
                                onJumpToMissionTrace(m.id);
                                onClose();
                              }}
                            >
                              追溯排障
                            </button>

                            {canApprove && (
                              <button
                                type="button"
                                className="text-link-btn"
                                disabled={Boolean(busy)}
                                onClick={() => void handleQuickApprove(m.id)}
                              >
                                授权执行
                              </button>
                            )}

                            {(m.isRunning || m.status === 'executing') && (
                              <button
                                type="button"
                                className="text-link-btn"
                                disabled={Boolean(busy)}
                                onClick={() => void handleQuickPause(m.id)}
                              >
                                暂停
                              </button>
                            )}

                            {m.status === 'completed' && m.worktreeActive && (
                              <button
                                type="button"
                                className="text-link-btn"
                                style={{ color: 'var(--state-pass)' }}
                                disabled={Boolean(busy)}
                                onClick={() => void handleQuickMerge(m.id)}
                              >
                                合并分支
                              </button>
                            )}

                            <button
                              type="button"
                              className="text-link-btn"
                              disabled={Boolean(busy)}
                              onClick={() => void handleQuickFork(m.id)}
                            >
                              分叉
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
