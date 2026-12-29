import React, { useMemo, useState } from 'react';
import type { Mission, MissionSummary } from '../../shared/types';
import { api } from '../api';

interface SessionRailProps {
  missions: MissionSummary[];
  activeMissionId?: string;
  mobileHidden?: boolean;
  collapsed?: boolean;
  onSelectMission: (id: string) => void;
  onJumpToMissionTrace?: (id: string) => void;
  onNewSessionInWorkspace: (workspacePath: string) => void;
  onForkedMission: (mission: Mission) => void;
  onDeletedMissions?: (deletedIds: string[]) => void;
  onRefreshList: () => void;
  onOpenFleetBoard: () => void;
}

type RailFilter = 'active' | 'attention' | 'anomaly' | 'archived';

interface SessionTreeNode {
  session: MissionSummary;
  children: MissionSummary[];
}

export const SessionRail: React.FC<SessionRailProps> = ({
  missions,
  activeMissionId,
  mobileHidden,
  collapsed,
  onSelectMission,
  onJumpToMissionTrace,
  onNewSessionInWorkspace,
  onForkedMission,
  onDeletedMissions,
  onRefreshList,
  onOpenFleetBoard,
}) => {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<RailFilter>('active');
  const [groupByRepo, setGroupByRepo] = useState(true);
  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [collapsedRepoPaths, setCollapsedRepoPaths] = useState<Set<string>>(new Set());
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [busyBatch, setBusyBatch] = useState(false);

  const attentionCount = useMemo(
    () => missions.filter((m) => !m.archived && m.needsAttention).length,
    [missions]
  );

  const unresolvedFaultCount = useMemo(
    () =>
      missions.filter(
        (m) =>
          !m.archived &&
          (m.unresolvedAnomalyCount > 0 || m.status === 'failed' || m.status === 'needs_attention')
      ).length,
    [missions]
  );

  const anomalyCount = useMemo(
    () =>
      missions.filter(
        (m) =>
          !m.archived &&
          (m.anomalyCount > 0 || m.retryCount > 0 || m.status === 'failed' || m.status === 'needs_attention')
      ).length,
    [missions]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return missions.filter((m) => {
      if (filter === 'archived') {
        if (!m.archived) return false;
      } else if (filter === 'attention') {
        if (m.archived || !m.needsAttention) return false;
      } else if (filter === 'anomaly') {
        const hasIssue =
          m.anomalyCount > 0 ||
          m.retryCount > 0 ||
          m.status === 'failed' ||
          m.status === 'needs_attention';
        if (m.archived || !hasIssue) return false;
      } else {
        if (m.archived) return false;
      }

      if (!q) return true;
      return (
        m.title.toLowerCase().includes(q) ||
        m.workspacePath.toLowerCase().includes(q) ||
        m.goal.toLowerCase().includes(q) ||
        (m.lastAnomalySummary && m.lastAnomalySummary.toLowerCase().includes(q))
      );
    });
  }, [missions, search, filter]);

  const buildTreeNodes = (items: MissionSummary[]): SessionTreeNode[] => {
    const byId = new Map(items.map((m) => [m.id, m]));
    const childrenByParent = new Map<string, MissionSummary[]>();
    const roots: MissionSummary[] = [];

    for (const m of items) {
      if (m.parentMissionId && byId.has(m.parentMissionId)) {
        const arr = childrenByParent.get(m.parentMissionId) ?? [];
        arr.push(m);
        childrenByParent.set(m.parentMissionId, arr);
      } else {
        roots.push(m);
      }
    }

    return roots.map((root) => {
      const kids = (childrenByParent.get(root.id) ?? []).sort((a, b) =>
        a.title.localeCompare(b.title, 'zh-CN', { numeric: true })
      );
      return { session: root, children: kids };
    });
  };

  const groupedByWorkspace = useMemo(() => {
    const map = new Map<
      string,
      { repoName: string; workspacePath: string; items: MissionSummary[] }
    >();
    for (const m of filtered) {
      const existing = map.get(m.workspacePath);
      if (existing) {
        existing.items.push(m);
      } else {
        const parts = m.workspacePath.replace(/\/+$/, '').split('/');
        const repoName = parts[parts.length - 1] || m.workspacePath;
        map.set(m.workspacePath, {
          repoName,
          workspacePath: m.workspacePath,
          items: [m],
        });
      }
    }
    return Array.from(map.values()).map((g) => ({
      ...g,
      treeNodes: buildTreeNodes(g.items),
    }));
  }, [filtered]);

  const flatTreeNodes = useMemo(() => buildTreeNodes(filtered), [filtered]);

  if (collapsed) {
    return null;
  }

  const toggleSelectId = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleRepoCollapse = (wsPath: string) => {
    setCollapsedRepoPaths((prev) => {
      const next = new Set(prev);
      if (next.has(wsPath)) next.delete(wsPath);
      else next.add(wsPath);
      return next;
    });
  };

  const handleBatchAction = async (
    action: 'archive_selected' | 'unarchive_selected' | 'delete_selected'
  ) => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    setBusyBatch(true);
    try {
      await api.batchManageSessions(action, ids);
      if (action === 'delete_selected') {
        onDeletedMissions?.(ids);
      }
      setSelectedIds(new Set());
      setBatchMode(false);
      onRefreshList();
    } finally {
      setBusyBatch(false);
    }
  };

  const handleTogglePin = async (e: React.MouseEvent, m: MissionSummary) => {
    e.stopPropagation();
    await api.updateMissionMeta(m.id, { pinned: !m.pinned });
    onRefreshList();
  };

  const handleToggleArchive = async (e: React.MouseEvent, m: MissionSummary) => {
    e.stopPropagation();
    await api.updateMissionMeta(m.id, { archived: !m.archived });
    onRefreshList();
  };

  const handleFork = async (e: React.MouseEvent, m: MissionSummary) => {
    e.stopPropagation();
    const res = await api.forkMission(m.id);
    onRefreshList();
    onForkedMission(res.mission);
  };

  const handleDeleteOne = async (e: React.MouseEvent, m: MissionSummary) => {
    e.stopPropagation();
    await api.deleteMission(m.id);
    onDeletedMissions?.([m.id]);
    onRefreshList();
  };

  const startRename = (e: React.MouseEvent, m: MissionSummary) => {
    e.stopPropagation();
    setRenamingId(m.id);
    setRenameDraft(m.title);
  };

  const commitRename = async (id: string) => {
    if (renameDraft.trim()) {
      await api.updateMissionMeta(id, { title: renameDraft.trim() });
      onRefreshList();
    }
    setRenamingId(null);
  };

  const renderSessionRow = (m: MissionSummary, isChild = false) => {
    const isRenaming = renamingId === m.id;
    const isActive = activeMissionId === m.id;
    const isChecked = selectedIds.has(m.id);
    const hasUnresolvedIssue =
      m.unresolvedAnomalyCount > 0 || m.status === 'failed' || m.status === 'needs_attention';

    return (
      <li key={m.id} className={`mission-item${isChild ? ' is-child-session' : ''}`}>
        <div
          role="button"
          tabIndex={0}
          className={`mission-item-btn${isActive ? ' is-active' : ''}`}
          onClick={() => (batchMode ? toggleSelectId(m.id) : onSelectMission(m.id))}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              if (batchMode) toggleSelectId(m.id);
              else onSelectMission(m.id);
            }
          }}
        >
          {isRenaming ? (
            <div
              style={{ display: 'flex', gap: 4, marginBottom: 6 }}
              onClick={(e) => e.stopPropagation()}
            >
              <input
                className="text-input"
                style={{ padding: '3px 6px', fontSize: 'var(--text-sm)' }}
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void commitRename(m.id);
                  if (e.key === 'Escape') setRenamingId(null);
                }}
                autoFocus
              />
              <button
                type="button"
                className="text-link-btn"
                onClick={() => void commitRename(m.id)}
              >
                保存
              </button>
            </div>
          ) : (
            <div className="mission-item-title-row">
              {batchMode && (
                <input
                  type="checkbox"
                  checked={isChecked}
                  onChange={() => toggleSelectId(m.id)}
                  onClick={(e) => e.stopPropagation()}
                  style={{ marginRight: 6, flexShrink: 0 }}
                />
              )}
              <div className="mission-item-title" title={m.title}>
                {m.pinned ? '★ ' : ''}
                {m.title}
              </div>
            </div>
          )}

          <div className="mission-item-meta">
            <span className={`status-text ${missionStatusColor(m.status)}`}>
              {formatMissionStatus(m.status)}
              {m.worktreeActive ? ' · WT' : ''}
            </span>
            <span className="tabular">
              {m.hillclimbSummary
                ? m.hillclimbSummary
                : m.stepCount > 0
                  ? `${m.completedStepCount}/${m.stepCount}步`
                  : `${m.turnCount}轮`}
            </span>
          </div>

          {(hasUnresolvedIssue || m.retryCount > 0) && (
            <div
              className="mission-anomaly-line"
              onClick={(e) => {
                if (onJumpToMissionTrace) {
                  e.stopPropagation();
                  onJumpToMissionTrace(m.id);
                }
              }}
              title={m.lastAnomalySummary || '点击打开问题追溯与黑匣子中心'}
            >
              <span
                style={{
                  color: hasUnresolvedIssue ? 'var(--state-fail)' : 'var(--state-warn)',
                  fontWeight: 600,
                }}
              >
                {hasUnresolvedIssue
                  ? `异常待排查 (${m.unresolvedAnomalyCount || 1})`
                  : `已自愈 (${m.retryCount}次重试)`}
              </span>
              <span style={{ color: 'var(--accent)' }}>追溯 →</span>
            </div>
          )}

          {!batchMode && (
            <div className="session-quick-actions" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="session-micro-link"
                onClick={(e) => void handleTogglePin(e, m)}
              >
                {m.pinned ? '取消置顶' : '置顶'}
              </button>
              <button
                type="button"
                className="session-micro-link"
                onClick={(e) => void handleFork(e, m)}
              >
                分叉
              </button>
              <button
                type="button"
                className="session-micro-link"
                onClick={(e) => startRename(e, m)}
              >
                改名
              </button>
              <button
                type="button"
                className="session-micro-link"
                onClick={(e) => void handleToggleArchive(e, m)}
              >
                {m.archived ? '恢复' : '归档'}
              </button>
              <button
                type="button"
                className="session-micro-link is-danger"
                onClick={(e) => void handleDeleteOne(e, m)}
              >
                删除
              </button>
            </div>
          )}
        </div>
      </li>
    );
  };

  const renderTreeNode = (node: SessionTreeNode) => (
    <React.Fragment key={node.session.id}>
      {renderSessionRow(node.session, false)}
      {node.children.length > 0 && (
        <li className="session-children-branch">
          <ul className="session-children-list">
            {node.children.map((child) => renderSessionRow(child, true))}
          </ul>
        </li>
      )}
    </React.Fragment>
  );

  return (
    <aside className={`mission-rail${mobileHidden ? ' is-mobile-hidden' : ''}`}>
      <div className="rail-header">
        <h2>会话管理</h2>
        <button type="button" className="text-link-btn" onClick={onOpenFleetBoard}>
          全局矩阵
        </button>
      </div>

      <div className="rail-controls">
        <input
          aria-label="搜索会话"
          className="rail-search-input"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="搜索会话 / 项目 / 报错..."
        />

        <div className="rail-filter-bar rail-filter-4">
          <button
            type="button"
            className={`rail-filter-tab${filter === 'active' ? ' is-selected' : ''}`}
            onClick={() => setFilter('active')}
          >
            活跃 ({missions.filter((m) => !m.archived).length})
          </button>
          <button
            type="button"
            className={`rail-filter-tab${filter === 'attention' ? ' is-selected' : ''}`}
            onClick={() => setFilter('attention')}
          >
            待决 ({attentionCount})
          </button>
          <button
            type="button"
            className={`rail-filter-tab${filter === 'anomaly' ? ' is-selected' : ''}`}
            onClick={() => setFilter('anomaly')}
            title="筛选当前阻塞异常或历史经重试自愈的会话"
          >
            {unresolvedFaultCount > 0
              ? `异常 (${unresolvedFaultCount})`
              : anomalyCount > 0
                ? `自愈 (${anomalyCount})`
                : '异常 (0)'}
          </button>
          <button
            type="button"
            className={`rail-filter-tab${filter === 'archived' ? ' is-selected' : ''}`}
            onClick={() => setFilter('archived')}
          >
            归档
          </button>
        </div>

        <div className="rail-subtoolbar">
          <button
            type="button"
            className="session-micro-link"
            onClick={() => setGroupByRepo((v) => !v)}
          >
            {groupByRepo ? '按仓库树' : '按时间流'}
          </button>
          <button
            type="button"
            className="session-micro-link"
            style={{ color: batchMode ? 'var(--accent)' : undefined, fontWeight: batchMode ? 600 : undefined }}
            onClick={() => {
              setBatchMode((v) => !v);
              setSelectedIds(new Set());
            }}
          >
            {batchMode ? '退出多选' : '批量管理'}
          </button>
        </div>

        {batchMode && (
          <div className="rail-batch-bar">
            <button
              type="button"
              className="session-micro-link"
              onClick={() => {
                if (selectedIds.size === filtered.length) {
                  setSelectedIds(new Set());
                } else {
                  setSelectedIds(new Set(filtered.map((m) => m.id)));
                }
              }}
            >
              {selectedIds.size === filtered.length && filtered.length > 0 ? '取消全选' : '全选'} (
              {selectedIds.size})
            </button>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="session-micro-link"
                disabled={selectedIds.size === 0 || busyBatch}
                onClick={() =>
                  void handleBatchAction(
                    filter === 'archived' ? 'unarchive_selected' : 'archive_selected'
                  )
                }
              >
                {filter === 'archived' ? '恢复' : '归档'}
              </button>
              <button
                type="button"
                className="session-micro-link is-danger"
                disabled={selectedIds.size === 0 || busyBatch}
                onClick={() => void handleBatchAction('delete_selected')}
              >
                删除
              </button>
            </div>
          </div>
        )}
      </div>

      {filtered.length === 0 ? (
        <div className="rail-empty">
          {missions.length === 0
            ? '暂无研发会话。在中间对话室发起讨论即可建档，支持多项目与同仓库多分支并行推进。'
            : '当前筛选条件下没有匹配的会话。'}
        </div>
      ) : groupByRepo ? (
        <div className="mission-list">
          {groupedByWorkspace.map((group) => {
            const isRepoCollapsed = collapsedRepoPaths.has(group.workspacePath);
            return (
              <div key={group.workspacePath} className="repo-session-group">
                <div className="repo-group-header" title={group.workspacePath}>
                  <button
                    type="button"
                    className="repo-collapse-btn mono"
                    onClick={() => toggleRepoCollapse(group.workspacePath)}
                  >
                    <span>{isRepoCollapsed ? '▸' : '▾'}</span>
                    <span className="repo-group-name">
                      {group.repoName} ({group.items.length})
                    </span>
                  </button>
                  <button
                    type="button"
                    className="session-micro-link"
                    title="在该项目下新建一个并行会话"
                    onClick={() => onNewSessionInWorkspace(group.workspacePath)}
                  >
                    + 新建
                  </button>
                </div>
                {!isRepoCollapsed && (
                  <ul className="repo-group-items">{group.treeNodes.map(renderTreeNode)}</ul>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <ul className="mission-list">{flatTreeNodes.map(renderTreeNode)}</ul>
      )}
    </aside>
  );
};

export function formatMissionStatus(status: Mission['status']): string {
  switch (status) {
    case 'drafting_plan':
      return '推演中';
    case 'discussing':
      return '对齐中';
    case 'awaiting_clarification':
      return '待确认选项';
    case 'awaiting_approval':
      return '待授权执行';
    case 'executing':
      return 'CLI 执行中';
    case 'awaiting_step_confirmation':
      return '单步待确认';
    case 'paused':
      return '已暂停';
    case 'needs_attention':
      return '受阻待介入';
    case 'completed':
      return '已交付';
    case 'failed':
      return '执行异常';
  }
}

export function missionStatusColor(status: Mission['status']): string {
  switch (status) {
    case 'completed':
      return 'is-pass';
    case 'executing':
    case 'drafting_plan':
    case 'awaiting_approval':
    case 'awaiting_step_confirmation':
      return 'is-active';
    case 'paused':
    case 'awaiting_clarification':
    case 'discussing':
      return 'is-warn';
    case 'needs_attention':
    case 'failed':
      return 'is-fail';
  }
}
