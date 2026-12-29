import React, { useMemo, useState } from 'react';
import type { Mission } from '../../shared/types';
import { api } from '../api';

interface DiffInspectorViewProps {
  mission: Mission;
  onMissionUpdated: (mission: Mission) => void;
}

export const DiffInspectorView: React.FC<DiffInspectorViewProps> = ({
  mission,
  onMissionUpdated,
}) => {
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [wrapLines, setWrapLines] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState(false);
  const [wtBusy, setWtBusy] = useState('');
  const [wtMsg, setWtMsg] = useState('');
  const [wtErr, setWtErr] = useState('');

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      const res = await api.refreshDiff(mission.id);
      onMissionUpdated(res.mission);
    } finally {
      setRefreshing(false);
    }
  };

  const handleMergeWorktree = async () => {
    setWtBusy('merge');
    setWtErr('');
    setWtMsg('');
    try {
      const res = await api.mergeWorktree(mission.id);
      onMissionUpdated(res.mission);
      setWtMsg('已将隔离分支变更成功合并回主工作目录');
    } catch (err) {
      setWtErr(err instanceof Error ? err.message : '合并隔离分支失败');
    } finally {
      setWtBusy('');
    }
  };

  const handleDiscardWorktree = async () => {
    setWtBusy('discard');
    setWtErr('');
    setWtMsg('');
    try {
      const res = await api.discardWorktree(mission.id);
      onMissionUpdated(res.mission);
      setWtMsg('已丢弃隔离沙箱分支，主工作区保持原状');
    } catch (err) {
      setWtErr(err instanceof Error ? err.message : '丢弃隔离分支失败');
    } finally {
      setWtBusy('');
    }
  };

  const diff = mission.latestDiff;

  const filteredDiffText = useMemo(() => {
    if (!diff?.unifiedDiff) return '';
    if (!selectedFile) return diff.unifiedDiff;

    const blocks = diff.unifiedDiff.split(/^diff --git /m).filter(Boolean);
    const matching = blocks.filter((b) => {
      const firstLine = b.split('\n')[0] || '';
      return firstLine.includes(`b/${selectedFile}`) || firstLine.includes(`a/${selectedFile}`);
    });
    return matching.map((m) => `diff --git ${m}`).join('\n');
  }, [diff?.unifiedDiff, selectedFile]);

  const diffLines = useMemo(() => {
    if (!filteredDiffText) return [];
    return filteredDiffText.split('\n');
  }, [filteredDiffText]);

  return (
    <div>
      {mission.worktree?.status === 'active' && (
        <div className="action-banner is-warn" style={{ marginBottom: 14 }}>
          <div className="action-banner-copy">
            <h2>
              隔离沙箱分支 <span className="mono">{mission.worktree.branchName}</span> 待合入主工作区
            </h2>
            <p>
              当前 Diff 变更位于独立 Git Worktree 沙箱内，主目录（
              <span className="mono">{mission.workspacePath}</span>
              ）尚未写入。审查无误后可一键合并回主分支。
            </p>
          </div>
          {mission.status !== 'executing' && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-primary"
                disabled={Boolean(wtBusy)}
                onClick={() => void handleMergeWorktree()}
              >
                {wtBusy === 'merge' ? '合并中...' : `合并回 ${mission.worktree.baseBranch}`}
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={Boolean(wtBusy)}
                onClick={() => void handleDiscardWorktree()}
              >
                {wtBusy === 'discard' ? '清理中...' : '丢弃沙箱变更'}
              </button>
            </div>
          )}
        </div>
      )}
      {wtMsg && <div className="docs-feedback-line is-pass">{wtMsg}</div>}
      {wtErr && <div className="docs-feedback-line is-fail">{wtErr}</div>}

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
          marginBottom: 16,
        }}
      >
        <div>
          <h2 className="section-heading" style={{ marginBottom: 4 }}>
            工作区代码变更审查
          </h2>
          <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
            {diff
              ? `${diff.isGitRepo ? `Git 分支 ${diff.branch || 'HEAD'}` : '快照对比模式'} · 共 ${
                  diff.files.length
                } 个变更文件`
              : '尚未捕获变更快照，可点击右侧刷新按钮实时扫描工作区'}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <label className="checkbox-row" style={{ marginTop: 0 }}>
            <input
              type="checkbox"
              checked={wrapLines}
              onChange={(e) => setWrapLines(e.target.checked)}
            />
            <span>长代码行自动折行</span>
          </label>
          <button
            type="button"
            className="btn-secondary"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
          >
            {refreshing ? '扫描中...' : '刷新变更'}
          </button>
        </div>
      </div>

      {!diff || diff.files.length === 0 ? (
        <p style={{ fontSize: 'var(--text-body)', color: 'var(--text-muted)' }}>
          当前工作区暂无未提交或新增的文件变更。
        </p>
      ) : (
        <div className="diff-layout">
          <ul className="diff-file-list">
            <li>
              <button
                type="button"
                className={`diff-file-btn${selectedFile === null ? ' is-active' : ''}`}
                onClick={() => setSelectedFile(null)}
              >
                全部文件 ({diff.files.length})
              </button>
            </li>
            {diff.files.map((f) => (
              <li key={f.path}>
                <button
                  type="button"
                  className={`diff-file-btn${selectedFile === f.path ? ' is-active' : ''}`}
                  onClick={() => setSelectedFile(f.path)}
                  title={f.path}
                >
                  <div>
                    [{statusChar(f.status)}] {f.path}
                  </div>
                  {(f.additions !== undefined || f.deletions !== undefined) && (
                    <div style={{ fontSize: 'var(--text-sm)', opacity: 0.85 }} className="tabular">
                      +{f.additions ?? 0} / -{f.deletions ?? 0}
                    </div>
                  )}
                </button>
              </li>
            ))}
          </ul>

          <div className="diff-viewer">
            {diffLines.length === 0 ? (
              <div className="diff-line">无可展示的文本差异内容</div>
            ) : (
              diffLines.map((line, i) => (
                <div
                  key={i}
                  className={`diff-line ${classifyDiffLine(line)}${wrapLines ? ' is-wrapped' : ''}`}
                >
                  {line || ' '}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};

function statusChar(status: 'modified' | 'added' | 'deleted' | 'renamed'): string {
  switch (status) {
    case 'added':
      return 'A';
    case 'deleted':
      return 'D';
    case 'renamed':
      return 'R';
    default:
      return 'M';
  }
}

function classifyDiffLine(line: string): string {
  if (line.startsWith('diff --git') || line.startsWith('--- ') || line.startsWith('+++ ')) {
    return 'is-header';
  }
  if (line.startsWith('@@')) return 'is-hunk';
  if (line.startsWith('+')) return 'is-add';
  if (line.startsWith('-')) return 'is-del';
  return '';
}
