import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api';

interface DirectoryPickerModalProps {
  initialDir: string;
  onSelect: (selectedPath: string) => void;
  onClose: () => void;
}

export const DirectoryPickerModal: React.FC<DirectoryPickerModalProps> = ({
  initialDir,
  onSelect,
  onClose,
}) => {
  const [currentDir, setCurrentDir] = useState(initialDir);
  const [directInput, setDirectInput] = useState(initialDir);
  const [filterQuery, setFilterQuery] = useState('');
  const [parentDir, setParentDir] = useState<string | null>(null);
  const [directories, setDirectories] = useState<Array<{ name: string; path: string }>>([]);
  const [newFolderName, setNewFolderName] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const loadDir = async (target?: string) => {
    setLoading(true);
    setError('');
    try {
      const res = await api.browseDirectories(target);
      setCurrentDir(res.currentDir);
      setDirectInput(res.currentDir);
      setParentDir(res.parentDir);
      setDirectories(res.directories);
      setFilterQuery('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法读取该目录');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadDir(initialDir || undefined);
  }, [initialDir]);

  const breadcrumbs = useMemo(() => {
    const clean = currentDir.replace(/\/+$/, '');
    if (!clean || clean === '/') return [{ label: '/', path: '/' }];
    const parts = clean.split('/').filter(Boolean);
    const items: Array<{ label: string; path: string }> = [{ label: '/', path: '/' }];
    let acc = '';
    for (const seg of parts) {
      acc += `/${seg}`;
      items.push({ label: seg, path: acc });
    }
    return items;
  }, [currentDir]);

  const filteredDirs = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return directories;
    return directories.filter((d) => d.name.toLowerCase().includes(q));
  }, [directories, filterQuery]);

  const handleDirectJump = (e: React.FormEvent) => {
    e.preventDefault();
    if (directInput.trim()) {
      void loadDir(directInput.trim());
    }
  };

  const handleCreateSubfolder = async () => {
    const trimmed = newFolderName.trim();
    if (!trimmed) return;
    const targetPath = `${currentDir.replace(/\/+$/, '')}/${trimmed}`;
    try {
      await api.inspectWorkspace(targetPath, true);
      setNewFolderName('');
      onSelect(targetPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建目录失败');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>选择目标工作目录</h2>
          <button type="button" className="btn-secondary" onClick={onClose}>
            关闭
          </button>
        </div>
        <div className="modal-body">
          <form onSubmit={handleDirectJump} className="input-row" style={{ marginBottom: 10 }}>
            <input
              aria-label="直接输入目录路径跳转"
              className="text-input mono"
              style={{ padding: '7px 10px', fontSize: 'var(--text-sm)' }}
              value={directInput}
              onChange={(e) => setDirectInput(e.target.value)}
              placeholder="~/work/your-project"
            />
            <button type="submit" className="btn-secondary">
              跳转
            </button>
          </form>

          <div className="dir-breadcrumbs mono">
            {breadcrumbs.map((bc, idx) => (
              <React.Fragment key={bc.path}>
                {idx > 1 && <span style={{ color: 'var(--text-muted)' }}>/</span>}
                <button
                  type="button"
                  className="text-link-btn mono"
                  onClick={() => void loadDir(bc.path)}
                >
                  {bc.label}
                </button>
              </React.Fragment>
            ))}
            {parentDir && (
              <button
                type="button"
                className="session-micro-link"
                style={{ marginLeft: 'auto' }}
                onClick={() => void loadDir(parentDir)}
              >
                ↑ 上级
              </button>
            )}
          </div>

          {directories.length > 5 && (
            <input
              aria-label="快速过滤子目录"
              className="text-input"
              style={{ padding: '6px 10px', fontSize: 'var(--text-sm)', marginTop: 10 }}
              placeholder={`在 ${directories.length} 个子目录中输入名称快速过滤...`}
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
            />
          )}

          {error && (
            <p style={{ color: 'var(--state-fail)', fontSize: 'var(--text-sm)' }}>{error}</p>
          )}

          {loading ? (
            <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>读取目录中...</p>
          ) : (
            <ul className="dir-browser-list">
              {filteredDirs.length === 0 ? (
                <li style={{ padding: '12px 4px', fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
                  {directories.length === 0 ? '当前目录下没有子文件夹' : '没有匹配过滤条件的子目录'}
                </li>
              ) : (
                filteredDirs.map((dir) => (
                  <li key={dir.path} className="dir-browser-item">
                    <button
                      type="button"
                      className="dir-browser-btn"
                      onClick={() => void loadDir(dir.path)}
                    >
                      {dir.name}/
                    </button>
                  </li>
                ))
              )}
            </ul>
          )}

          <div style={{ marginTop: 16 }}>
            <label className="field-label" htmlFor="new-subfolder-input" style={{ fontSize: 'var(--text-sm)' }}>
              或在当前位置新建子目录
            </label>
            <div className="input-row">
              <input
                id="new-subfolder-input"
                className="text-input"
                style={{ padding: '7px 10px', fontSize: 'var(--text-sm)' }}
                placeholder="例如 demo-project"
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
              />
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void handleCreateSubfolder()}
                disabled={!newFolderName.trim()}
              >
                新建并选用
              </button>
            </div>
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn-secondary" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn-primary" onClick={() => onSelect(currentDir)}>
            选用当前目录
          </button>
        </div>
      </div>
    </div>
  );
};
