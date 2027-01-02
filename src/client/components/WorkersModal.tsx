import React, { useState } from 'react';
import type {
  AdapterHealth,
  AppSettings,
  WorkerOutputMode,
  WorkerProfile,
  WorkerPromptMode,
} from '../../shared/types';
import { api } from '../api';

interface WorkersModalProps {
  profiles: WorkerProfile[];
  adapters: AdapterHealth[];
  settings: AppSettings;
  onUpdated: (data: {
    profiles: WorkerProfile[];
    adapters: AdapterHealth[];
    settings?: AppSettings;
  }) => void;
  onClose: () => void;
}

export const WorkersModal: React.FC<WorkersModalProps> = ({
  profiles,
  adapters,
  settings,
  onUpdated,
  onClose,
}) => {
  const initial =
    profiles.find((p) => p.id === settings.defaultWorkerAdapter) || profiles[0];

  const [selectedId, setSelectedId] = useState<string>(initial?.id ?? 'company-cli');
  const [draft, setDraft] = useState<WorkerProfile>(() =>
    initial
      ? { ...initial, envVars: { ...initial.envVars } }
      : createBlankProfile()
  );
  const [envText, setEnvText] = useState<string>(() => formatEnvVars(initial?.envVars ?? {}));
  const [setAsDefault, setSetAsDefault] = useState<boolean>(
    initial?.id === settings.defaultWorkerAdapter
  );
  const [maxConcurrentWorkers, setMaxConcurrentWorkers] = useState<number>(
    settings.maxConcurrentWorkers ?? 3
  );
  const [testResult, setTestResult] = useState<string>('');
  const [testOk, setTestOk] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const selectExisting = (profile: WorkerProfile) => {
    setSelectedId(profile.id);
    setDraft({ ...profile, envVars: { ...profile.envVars } });
    setEnvText(formatEnvVars(profile.envVars));
    setSetAsDefault(profile.id === settings.defaultWorkerAdapter);
    setTestResult('');
    setTestOk(null);
    setError('');
  };

  const startNewProfile = () => {
    const blank = createBlankProfile();
    setSelectedId(blank.id);
    setDraft(blank);
    setEnvText('');
    setSetAsDefault(true);
    setTestResult('');
    setTestOk(null);
    setError('');
  };

  const buildPayload = (): WorkerProfile => ({
    ...draft,
    envVars: parseEnvVars(envText),
  });

  const handleTest = async () => {
    setBusy(true);
    setError('');
    setTestResult('');
    try {
      const res = await api.testWorkerProfile(buildPayload());
      setTestOk(res.health.available);
      if (res.health.available) {
        setTestResult(
          `连通正常: 已定位 ${res.health.binaryPath || draft.executable} (${
            res.health.version || '可执行'
          })`
        );
      } else {
        setTestResult(`未找到可执行程序 "${draft.executable}"，请填写绝对路径或确认已在 PATH 中`);
      }
    } catch (err) {
      setTestOk(false);
      setError(err instanceof Error ? err.message : '测试失败');
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const payload = buildPayload();
      const res = await api.saveWorkerProfile(payload);
      let nextSettings: AppSettings | undefined;
      if (setAsDefault || maxConcurrentWorkers !== settings.maxConcurrentWorkers) {
        nextSettings = await api.updateSettings({
          ...(setAsDefault ? { defaultWorkerAdapter: res.profile.id } : {}),
          maxConcurrentWorkers,
        });
      }
      onUpdated({
        profiles: res.profiles,
        adapters: res.health,
        settings: nextSettings,
      });
      setSelectedId(res.profile.id);
      setTestOk(true);
      setTestResult('配置已保存');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存执行器配置失败');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (draft.isPreset) return;
    setBusy(true);
    setError('');
    try {
      const res = await api.deleteWorkerProfile(draft.id);
      onUpdated({ profiles: res.profiles, adapters: res.health });
      if (res.profiles[0]) {
        selectExisting(res.profiles[0]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-sheet modal-sheet-wide"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSave}
      >
        <div className="modal-header">
          <h2>执行器接入中心 (对接企业自研 CLI 工具)</h2>
          <button type="button" className="btn-secondary" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="modal-body">
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 8,
              alignItems: 'center',
              paddingBottom: 16,
              marginBottom: 18,
              borderBottom: '1px solid var(--border-line)',
            }}
          >
            {profiles.map((p) => {
              const h = adapters.find((a) => a.id === p.id);
              const active = selectedId === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  className={active ? 'btn-primary' : 'btn-secondary'}
                  style={{ padding: '7px 12px', fontSize: 'var(--text-sm)' }}
                  onClick={() => selectExisting(p)}
                >
                  {p.label} {h?.available ? '(就绪)' : '(待配置)'}
                </button>
              );
            })}
            <button
              type="button"
              className="text-link-btn"
              style={{ marginLeft: 8 }}
              onClick={startNewProfile}
            >
              + 新增自研 CLI 执行器
            </button>
          </div>

          <div className="two-col-fields">
            <div className="field-group">
              <label className="field-label">执行器显示名称</label>
              <input
                className="text-input"
                value={draft.label}
                onChange={(e) => setDraft({ ...draft, label: e.target.value })}
                placeholder="例如：公司自研 CodeCLI"
                required
              />
            </div>

            <div className="field-group">
              <label className="field-label">唯一标识 ID</label>
              <input
                className="text-input mono"
                value={draft.id}
                disabled={Boolean(draft.isPreset)}
                onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                placeholder="company-cli"
                required
              />
            </div>
          </div>

          <div className="field-group">
            <label className="field-label">CLI 可执行文件路径或命令名</label>
            <div className="input-row">
              <input
                className="text-input mono"
                value={draft.executable}
                onChange={(e) => setDraft({ ...draft, executable: e.target.value })}
                placeholder="例如 /usr/local/bin/company-coder 或 company-coder"
                required
              />
              <button
                type="button"
                className="btn-secondary"
                disabled={busy || !draft.executable.trim()}
                onClick={() => void handleTest()}
              >
                测试 CLI 连通性
              </button>
            </div>
            <div className="field-hint">
              支持无 HTTP 接口的纯 CLI 产品：指挥官会在目标工作区直接拉起该命令并通过标准输入/参数下发分步任务。
            </div>
          </div>

          <div className="two-col-fields">
            <div className="field-group">
              <label className="field-label">Prompt 任务指令投递方式</label>
              <select
                className="select-input"
                value={draft.promptMode}
                onChange={(e) =>
                  setDraft({ ...draft, promptMode: e.target.value as WorkerPromptMode })
                }
              >
                <option value="stdin">通过标准输入管道传入 (stdin, 推荐长指令)</option>
                <option value="arg">作为命令行参数传入 ({'{prompt}'})</option>
                <option value="file">写入临时 Markdown 文件传入 ({'{promptFile}'})</option>
              </select>
            </div>

            <div className="field-group">
              <label className="field-label">标准输出流解析格式</label>
              <select
                className="select-input"
                value={draft.outputMode}
                onChange={(e) =>
                  setDraft({ ...draft, outputMode: e.target.value as WorkerOutputMode })
                }
              >
                <option value="text-ansi">通用终端文本流 (自动剥离 ANSI 颜色控制符)</option>
                <option value="jsonl-auto">通用 JSONL 事件流 (自动识别 command/text/usage)</option>
                <option value="agy-stream-json">Antigravity CLI (agy stream-json 专用协议)</option>
                <option value="codex-jsonl">Codex JSONL 专用协议</option>
                <option value="claude-stream-json">Claude stream-json 专用协议</option>
              </select>
            </div>
          </div>

          <div className="field-group">
            <label className="field-label">
              启动参数模板 (可用变量: {'{cwd}'} {'{prompt}'} {'{promptFile}'} {'{model}'}{' '}
              {'{sandbox}'})
            </label>
            <input
              className="text-input mono"
              value={draft.argsTemplate}
              onChange={(e) => setDraft({ ...draft, argsTemplate: e.target.value })}
              placeholder="例如: run --workspace {cwd} --non-interactive"
            />
            <div className="field-hint">
              子进程默认已在目标工作目录 (cwd) 下启动；若 CLI 无需额外目录参数可留空或仅填子命令（如
              run --yes）。
            </div>
          </div>

          <div className="two-col-fields">
            <div className="field-group">
              <label className="field-label">
                会话续接参数模板 (可选，支持 {'{sessionId}'}；无此能力可留空)
              </label>
              <input
                className="text-input mono"
                value={draft.resumeArgsTemplate ?? ''}
                onChange={(e) => setDraft({ ...draft, resumeArgsTemplate: e.target.value })}
                placeholder="留空时指挥官自动以无状态完整上下文重试"
              />
            </div>

            <div className="field-group">
              <label className="field-label">配套 Web 控制台链接 (可选，方便一键跳转查看)</label>
              <input
                className="text-input"
                value={draft.webConsoleUrl ?? ''}
                onChange={(e) => setDraft({ ...draft, webConsoleUrl: e.target.value })}
                placeholder="https://coder.company.internal"
              />
            </div>
          </div>

          <div className="field-group" style={{ marginBottom: 10 }}>
            <label className="field-label">注入环境变量 (可选，每行一个 KEY=VALUE)</label>
            <textarea
              className="textarea-input mono"
              style={{ minHeight: 74 }}
              value={envText}
              onChange={(e) => setEnvText(e.target.value)}
              placeholder={'COMPANY_AGENT_TOKEN=xxx\nCOMPANY_GATEWAY=https://...'}
            />
          </div>

          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 14,
              marginTop: 10,
            }}
          >
            <label className="checkbox-row" style={{ marginTop: 0 }}>
              <input
                type="checkbox"
                checked={setAsDefault}
                onChange={(e) => setSetAsDefault(e.target.checked)}
              />
              <span>将该执行器设为新建任务的默认被指挥角色</span>
            </label>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <label
                htmlFor="max-concurrent-workers"
                style={{ fontSize: 'var(--text-sm)', fontWeight: 600 }}
              >
                全局最大并发 CLI 槽位:
              </label>
              <select
                id="max-concurrent-workers"
                className="select-input tabular"
                style={{ width: 92, padding: '5px 8px', fontSize: 'var(--text-sm)' }}
                value={maxConcurrentWorkers}
                onChange={(e) => setMaxConcurrentWorkers(Number(e.target.value))}
              >
                {[1, 2, 3, 4, 5, 6, 8].map((n) => (
                  <option key={n} value={n}>
                    {n} 路并发
                  </option>
                ))}
              </select>
            </div>
          </div>

          {testResult && (
            <p
              style={{
                marginTop: 12,
                fontSize: 'var(--text-sm)',
                color: testOk ? 'var(--state-pass)' : 'var(--state-warn)',
              }}
            >
              {testResult}
            </p>
          )}
          {error && (
            <p style={{ marginTop: 12, fontSize: 'var(--text-sm)', color: 'var(--state-fail)' }}>
              {error}
            </p>
          )}
        </div>

        <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
          <div>
            {!draft.isPreset && profiles.length > 1 && (
              <button
                type="button"
                className="btn-danger-text"
                disabled={busy}
                onClick={() => void handleDelete()}
              >
                删除此执行器
              </button>
            )}
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <button type="button" className="btn-secondary" onClick={onClose}>
              关闭
            </button>
            <button type="submit" className="btn-primary" disabled={busy}>
              {busy ? '保存中...' : '保存执行器配置'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};

function createBlankProfile(): WorkerProfile {
  return {
    id: `company-cli-${Math.floor(100 + Math.random() * 900)}`,
    label: '企业自研 CLI',
    description: '公司内部类 Codex 命令行研发工具',
    executable: '',
    argsTemplate: '',
    resumeArgsTemplate: '',
    promptMode: 'stdin',
    outputMode: 'text-ansi',
    versionArgs: '--version',
    envVars: {},
    webConsoleUrl: '',
    isPreset: false,
  };
}

function formatEnvVars(envVars: Record<string, string>): string {
  return Object.entries(envVars)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

function parseEnvVars(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq > 0) {
      out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
    }
  }
  return out;
}
