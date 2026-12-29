import React, { useState } from 'react';
import type { SkillCategory, SkillItem, SkillPhase } from '../../shared/types';
import { api } from '../api';

interface SkillsModalProps {
  skills: SkillItem[];
  suggestedDirs: Array<{ label: string; path: string; exists: boolean }>;
  onSkillsChange: (skills: SkillItem[]) => void;
  onClose: () => void;
}

type ModalTab = 'library' | 'import' | 'create';

export const SkillsModal: React.FC<SkillsModalProps> = ({
  skills,
  suggestedDirs,
  onSkillsChange,
  onClose,
}) => {
  const [tab, setTab] = useState<ModalTab>('library');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  // Import state
  const [scanDir, setScanDir] = useState(
    suggestedDirs.find((d) => d.exists)?.path || '~/.agents/skills'
  );
  const [scanMsg, setScanMsg] = useState('');

  // Create/Edit state
  const [editId, setEditId] = useState<string | undefined>(undefined);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState<SkillCategory>('standards');
  const [phases, setPhases] = useState<SkillPhase[]>(['planning', 'execution', 'acceptance']);
  const [content, setContent] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handleToggle = async (skill: SkillItem) => {
    try {
      const res = await api.toggleSkill(skill.id, !skill.enabled);
      onSkillsChange(res.skills);
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换状态失败');
    }
  };

  const handleDelete = async (skill: SkillItem) => {
    try {
      const res = await api.deleteSkill(skill.id);
      onSkillsChange(res.skills);
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleScan = async (targetPath: string) => {
    if (!targetPath.trim()) return;
    setBusy(true);
    setError('');
    setScanMsg('');
    try {
      const res = await api.scanLocalSkills(targetPath.trim());
      onSkillsChange(res.skills);
      setScanMsg(
        `扫描完成 (${res.report.scannedDir})：成功导入或同步 ${res.report.discoveredCount} 个 SKILL.md 技能。`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '扫描目录失败');
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (s: SkillItem) => {
    setEditId(s.id);
    setName(s.name);
    setDescription(s.description);
    setCategory(s.category);
    setPhases(s.phases);
    setContent(s.content);
    setTab('create');
  };

  const resetForm = () => {
    setEditId(undefined);
    setName('');
    setDescription('');
    setCategory('custom');
    setPhases(['planning', 'execution', 'acceptance']);
    setContent('');
  };

  const handleSaveSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await api.saveSkill({
        id: editId,
        name,
        description,
        category,
        phases,
        content,
        enabled: true,
      });
      onSkillsChange(res.skills);
      resetForm();
      setTab('library');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存 Skill 失败');
    } finally {
      setBusy(false);
    }
  };

  const togglePhase = (p: SkillPhase) => {
    setPhases((prev) =>
      prev.includes(p) ? (prev.length > 1 ? prev.filter((x) => x !== p) : prev) : [...prev, p]
    );
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet modal-sheet-wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>实战研发 Skills 技能库 ({skills.filter((s) => s.enabled).length} 项已启用)</h2>
          <button type="button" className="btn-secondary" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="modal-body">
          <div className="segmented-tabs" style={{ marginTop: 0, marginBottom: 20 }}>
            <button
              type="button"
              className={`segmented-tab${tab === 'library' ? ' is-selected' : ''}`}
              onClick={() => setTab('library')}
            >
              已集成 Skills ({skills.length})
            </button>
            <button
              type="button"
              className={`segmented-tab${tab === 'import' ? ' is-selected' : ''}`}
              onClick={() => setTab('import')}
            >
              扫描本地 SKILL.md
            </button>
            <button
              type="button"
              className={`segmented-tab${tab === 'create' ? ' is-selected' : ''}`}
              onClick={() => {
                resetForm();
                setTab('create');
              }}
            >
              {editId ? '编辑 Skill' : '新建自定义 Skill'}
            </button>
          </div>

          {error && (
            <p style={{ color: 'var(--state-fail)', fontSize: 'var(--text-sm)' }}>{error}</p>
          )}

          {tab === 'library' && (
            <div>
              <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', marginTop: 0 }}>
                已启用的 Skills 会由指挥官根据研发目标自动匹配挂载（也可在发起任务或确认计划前手动勾选），贯穿任务拆解、执行器指令注入与代码验收全流程。
              </p>
              <ul className="steps-list">
                {skills.map((s) => {
                  const isExpanded = expandedId === s.id;
                  return (
                    <li key={s.id} className="step-row" style={{ padding: '14px 0' }}>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'flex-start',
                          justifyContent: 'space-between',
                          gap: 12,
                        }}
                      >
                        <label
                          style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: 10,
                            cursor: 'pointer',
                            flex: 1,
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={s.enabled}
                            onChange={() => void handleToggle(s)}
                            style={{ marginTop: 4 }}
                          />
                          <div>
                            <div style={{ fontWeight: 600, fontSize: 'var(--text-body)' }}>
                              {s.name}
                            </div>
                            <div
                              style={{
                                fontSize: 'var(--text-sm)',
                                color: 'var(--text-muted)',
                                marginTop: 2,
                              }}
                            >
                              {s.description}
                            </div>
                            <div
                              style={{
                                fontSize: 'var(--text-sm)',
                                color: 'var(--text-muted)',
                                marginTop: 6,
                              }}
                            >
                              来源:{' '}
                              {s.source === 'builtin'
                                ? '内置精选'
                                : s.source === 'local-file'
                                  ? `本地导入 (${s.sourcePath})`
                                  : '自定义'}{' '}
                              · 生效阶段: {s.phases.map(formatSkillPhase).join(' / ')}
                            </div>
                          </div>
                        </label>

                        <div style={{ display: 'flex', gap: 12, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="text-link-btn"
                            onClick={() => setExpandedId(isExpanded ? null : s.id)}
                          >
                            {isExpanded ? '收起规程' : '查看规程'}
                          </button>
                          <button
                            type="button"
                            className="text-link-btn"
                            onClick={() => startEdit(s)}
                          >
                            编辑
                          </button>
                          {s.source !== 'builtin' && (
                            <button
                              type="button"
                              className="btn-danger-text"
                              style={{ padding: 0 }}
                              onClick={() => void handleDelete(s)}
                            >
                              删除
                            </button>
                          )}
                        </div>
                      </div>

                      {isExpanded && (
                        <pre
                          className="step-edit-panel mono"
                          style={{
                            fontSize: 'var(--text-sm)',
                            whiteSpace: 'pre-wrap',
                            maxHeight: 240,
                            overflowY: 'auto',
                          }}
                        >
                          {s.content}
                        </pre>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {tab === 'import' && (
            <div>
              <p style={{ fontSize: 'var(--text-body)', color: 'var(--text-muted)', marginTop: 0 }}>
                支持递归扫描任意包含标准 <code className="mono">SKILL.md</code>（含软链接目录）的本地技能仓库，例如
                Claude Code 技能目录、Agent Skills 目录或团队内部规范库。
              </p>

              <div className="field-group">
                <label className="field-label">本机检测到的常用 Skills 目录（点击一键导入）</label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                  {suggestedDirs.map((d) => (
                    <button
                      key={d.path}
                      type="button"
                      className="btn-secondary"
                      disabled={!d.exists || busy}
                      onClick={() => {
                        setScanDir(d.path);
                        void handleScan(d.path);
                      }}
                    >
                      导入 {d.label} {d.exists ? '' : '(未找到)'}
                    </button>
                  ))}
                </div>
              </div>

              <div className="field-group">
                <label className="field-label">或输入任意本地目录路径扫描</label>
                <div className="input-row">
                  <input
                    className="text-input mono"
                    value={scanDir}
                    onChange={(e) => setScanDir(e.target.value)}
                    placeholder="~/work/devskill"
                  />
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={busy || !scanDir.trim()}
                    onClick={() => void handleScan(scanDir)}
                  >
                    {busy ? '扫描中...' : '扫描并导入'}
                  </button>
                </div>
              </div>

              {scanMsg && (
                <p style={{ color: 'var(--state-pass)', fontSize: 'var(--text-body)' }}>
                  {scanMsg}
                </p>
              )}
            </div>
          )}

          {tab === 'create' && (
            <form onSubmit={handleSaveSkill}>
              <div className="field-group">
                <label className="field-label">Skill 名称</label>
                <input
                  className="text-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：公司内部微服务开发与日志规范"
                  required
                />
              </div>

              <div className="field-group">
                <label className="field-label">触发场景描述 (供指挥官自动匹配判断)</label>
                <input
                  className="text-input"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="描述在什么类型的研发目标下应该挂载此 Skill..."
                  required
                />
              </div>

              <div className="field-group">
                <label className="field-label">注入阶段</label>
                <div style={{ display: 'flex', gap: 18 }}>
                  {(['planning', 'execution', 'acceptance'] as SkillPhase[]).map((p) => (
                    <label key={p} className="checkbox-row" style={{ marginTop: 0 }}>
                      <input
                        type="checkbox"
                        checked={phases.includes(p)}
                        onChange={() => togglePhase(p)}
                      />
                      <span>{formatSkillPhase(p)}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="field-group">
                <label className="field-label">工程规程与门禁清单 (Markdown)</label>
                <textarea
                  className="textarea-input mono"
                  style={{ minHeight: 180 }}
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  placeholder="编写具体的实施步骤、代码红线与验收核对项..."
                  required
                />
              </div>

              <button type="submit" className="btn-primary" disabled={busy}>
                {busy ? '保存中...' : '保存 Skill'}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};

function formatSkillPhase(p: SkillPhase): string {
  switch (p) {
    case 'planning':
      return '任务规划拆解';
    case 'execution':
      return '执行器编码指令';
    case 'acceptance':
      return '指挥官质量验收';
  }
}
