import React, { useState } from 'react';
import type {
  AppSettings,
  CommanderEngineType,
  GlobalTokenLedger,
  LlmApiProtocol,
  LlmProviderConfig,
  LlmProviderId,
} from '../../shared/types';
import { api } from '../api';

interface ModelsAndTokensModalProps {
  settings: AppSettings;
  tokenLedger: GlobalTokenLedger;
  onSettingsSaved: (updated: AppSettings) => void;
  onLedgerUpdated: (ledger: GlobalTokenLedger) => void;
  onClose: () => void;
}

export const ModelsAndTokensModal: React.FC<ModelsAndTokensModalProps> = ({
  settings,
  tokenLedger,
  onSettingsSaved,
  onLedgerUpdated,
  onClose,
}) => {
  const [tab, setTab] = useState<'models' | 'tokens'>('models');
  const [commanderEngine, setCommanderEngine] = useState<CommanderEngineType>(
    settings.commanderEngine
  );
  const [selectedProvId, setSelectedProvId] = useState<LlmProviderId>(settings.activeProviderId);

  const currentProv =
    settings.providers.find((p) => p.id === selectedProvId) || settings.providers[0];

  const [protocol, setProtocol] = useState<LlmApiProtocol>(currentProv.protocol);
  const [baseUrl, setBaseUrl] = useState<string>(currentProv.baseUrl);
  const [modelName, setModelName] = useState<string>(
    selectedProvId === settings.activeProviderId
      ? settings.activeCommanderModel
      : currentProv.defaultModel
  );
  const [apiKeyInput, setApiKeyInput] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');

  const switchProviderTab = (prov: LlmProviderConfig) => {
    setSelectedProvId(prov.id);
    setProtocol(prov.protocol);
    setBaseUrl(prov.baseUrl);
    setModelName(
      prov.id === settings.activeProviderId ? settings.activeCommanderModel : prov.defaultModel
    );
    setApiKeyInput('');
    setFeedback('');
    setError('');
  };

  const handleSaveProviderAndActivate = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const updated = await api.updateSettings({
        commanderEngine,
        activeProviderId: selectedProvId,
        activeCommanderModel: modelName.trim() || currentProv.defaultModel,
        providerUpdates: [
          {
            id: selectedProvId,
            protocol,
            baseUrl: baseUrl.trim(),
            defaultModel: modelName.trim() || currentProv.defaultModel,
            ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
          },
        ],
      });
      setApiKeyInput('');
      onSettingsSaved(updated);
      setFeedback(`已保存并切换当前指挥官推理配置 (${currentProv.label} · ${modelName})`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存模型设置失败');
    } finally {
      setBusy(false);
    }
  };

  const handleTestConnection = async () => {
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      // Save draft credentials first so probe uses latest key/url
      const updated = await api.updateSettings({
        commanderEngine: 'commercial-llm',
        activeProviderId: selectedProvId,
        activeCommanderModel: modelName.trim() || currentProv.defaultModel,
        providerUpdates: [
          {
            id: selectedProvId,
            protocol,
            baseUrl: baseUrl.trim(),
            defaultModel: modelName.trim() || currentProv.defaultModel,
            ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
          },
        ],
      });
      setCommanderEngine('commercial-llm');
      setApiKeyInput('');
      onSettingsSaved(updated);

      const probe = await api.probeLlmConnection(
        selectedProvId,
        modelName.trim() || currentProv.defaultModel
      );
      const freshLedger = await api.getTokenLedger();
      onLedgerUpdated(freshLedger);
      setFeedback(
        `连接成功 (${probe.providerLabel} · ${probe.model})，耗时 ${probe.latencyMs}ms，本次探测消耗 ${probe.usage.totalTokens} tokens。`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '模型连接测试失败');
    } finally {
      setBusy(false);
    }
  };

  const handleClearKey = async () => {
    setBusy(true);
    setError('');
    try {
      const updated = await api.updateSettings({
        providerUpdates: [{ id: selectedProvId, clearApiKey: true }],
      });
      onSettingsSaved(updated);
      setFeedback(`已清除 ${currentProv.label} 的 API Key`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '清除失败');
    } finally {
      setBusy(false);
    }
  };

  const handleResetLedger = async () => {
    setBusy(true);
    try {
      const fresh = await api.resetTokenLedger();
      onLedgerUpdated(fresh);
    } finally {
      setBusy(false);
    }
  };

  const providerBuckets = Object.values(tokenLedger.byProvider);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet modal-sheet-wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>多商业大模型接入与 Token 计量中心</h2>
          <button type="button" className="btn-secondary" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="modal-body">
          <div className="segmented-tabs" style={{ marginTop: 0, marginBottom: 20 }}>
            <button
              type="button"
              className={`segmented-tab${tab === 'models' ? ' is-selected' : ''}`}
              onClick={() => setTab('models')}
            >
              商业模型 API 配置
            </button>
            <button
              type="button"
              className={`segmented-tab${tab === 'tokens' ? ' is-selected' : ''}`}
              onClick={() => setTab('tokens')}
            >
              Token 消耗账本 ({tokenLedger.grandTotal.totalTokens.toLocaleString()})
            </button>
          </div>

          {tab === 'models' && (
            <form onSubmit={handleSaveProviderAndActivate}>
              <div className="field-group">
                <label className="field-label">指挥官 Agent 推理驱动方式</label>
                <select
                  className="select-input"
                  value={commanderEngine}
                  onChange={(e) =>
                    setCommanderEngine(e.target.value as CommanderEngineType)
                  }
                >
                  <option value="commercial-llm">
                    商业大模型 API 直连 (DeepSeek / Gemini / GPT / Claude / 企业网关)
                  </option>
                  <option value="worker-cli-readonly">
                    复用本地已就绪的 CLI 执行器只读推理 (免配置 API Key)
                  </option>
                </select>
              </div>

              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 8,
                  paddingBottom: 14,
                  marginBottom: 18,
                  borderBottom: '1px solid var(--border-line)',
                }}
              >
                {settings.providers.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={selectedProvId === p.id ? 'btn-primary' : 'btn-secondary'}
                    style={{ padding: '7px 13px', fontSize: 'var(--text-sm)' }}
                    onClick={() => switchProviderTab(p)}
                  >
                    {p.label} {p.hasApiKey ? '(已配 Key)' : ''}
                  </button>
                ))}
              </div>

              <div className="two-col-fields">
                <div className="field-group">
                  <label className="field-label">接口协议类型</label>
                  <select
                    className="select-input"
                    value={protocol}
                    onChange={(e) => setProtocol(e.target.value as LlmApiProtocol)}
                  >
                    <option value="openai-compatible">
                      OpenAI 兼容协议 (/chat/completions · 适用 DeepSeek/GPT/网关)
                    </option>
                    <option value="gemini-native">
                      Google Gemini 原生协议 (:generateContent)
                    </option>
                    <option value="anthropic-native">
                      Anthropic Claude 原生协议 (/v1/messages)
                    </option>
                  </select>
                </div>

                <div className="field-group">
                  <label className="field-label">API Base URL</label>
                  <input
                    className="text-input mono"
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div className="field-group">
                <label className="field-label">模型名称 (可直接输入或点击下方常用型号)</label>
                <input
                  className="text-input mono"
                  value={modelName}
                  onChange={(e) => setModelName(e.target.value)}
                  placeholder="例如 deepseek-chat / gemini-2.5-pro / gpt-4o / claude-sonnet-4-20250514"
                  required
                />
                <div className="template-links">
                  <span>常用型号:</span>
                  {currentProv.presetModels.map((m) => (
                    <button
                      key={m}
                      type="button"
                      className="text-link-btn mono"
                      onClick={() => setModelName(m)}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </div>

              <div className="field-group">
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'baseline',
                  }}
                >
                  <label className="field-label">
                    {currentProv.label} API Key{' '}
                    {currentProv.hasApiKey ? `(已保存: ${currentProv.maskedApiKey})` : '(未配置)'}
                  </label>
                  {currentProv.hasApiKey && (
                    <button
                      type="button"
                      className="btn-danger-text"
                      style={{ padding: 0 }}
                      onClick={() => void handleClearKey()}
                    >
                      清除已存 Key
                    </button>
                  )}
                </div>
                <input
                  type="password"
                  className="text-input mono"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                  placeholder={
                    currentProv.hasApiKey
                      ? '留空保持现有 Key 不变，输入新值则覆盖...'
                      : '粘贴该商业模型的 API Key...'
                  }
                />
              </div>

              {feedback && (
                <p style={{ color: 'var(--state-pass)', fontSize: 'var(--text-sm)' }}>
                  {feedback}
                </p>
              )}
              {error && (
                <p style={{ color: 'var(--state-fail)', fontSize: 'var(--text-sm)' }}>
                  {error}
                </p>
              )}

              <div style={{ display: 'flex', gap: 12, marginTop: 18 }}>
                <button type="submit" className="btn-primary" disabled={busy}>
                  {busy ? '处理中...' : `保存并启用 ${currentProv.label}`}
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy || (!currentProv.hasApiKey && !apiKeyInput.trim())}
                  onClick={() => void handleTestConnection()}
                >
                  测试 API 连通与 Token 计费
                </button>
              </div>
            </form>
          )}

          {tab === 'tokens' && (() => {
            const totalCostUsd = providerBuckets.reduce(
              (acc, b) => acc + estimateProviderBucketCostUsd(b),
              0
            );
            const totalPromptContextTokens = providerBuckets.reduce((acc, b) => {
              const isSeparateCacheChannel = b.providerId.toLowerCase().includes('agy') || b.cachedTokens > b.inputTokens;
              return acc + (isSeparateCacheChannel ? b.inputTokens + b.cachedTokens : Math.max(b.inputTokens, b.cachedTokens));
            }, 0);
            const cacheHitPct =
              totalPromptContextTokens > 0
                ? Math.min(
                    100,
                    (tokenLedger.grandTotal.cachedTokens / totalPromptContextTokens) * 100
                  ).toFixed(1)
                : '0.0';

            return (
            <div>
              <div className="token-summary-grid">
                <div className="token-metric-cell">
                  <div className="token-metric-label">累计总消耗 Tokens</div>
                  <div className="token-metric-value tabular">
                    {tokenLedger.grandTotal.totalTokens.toLocaleString()}
                  </div>
                </div>
                <div className="token-metric-cell">
                  <div className="token-metric-label">输入 / 输出 Tokens</div>
                  <div className="token-metric-value tabular" style={{ fontSize: 'var(--text-body)' }}>
                    {tokenLedger.grandTotal.inputTokens.toLocaleString()} /{' '}
                    {tokenLedger.grandTotal.outputTokens.toLocaleString()}
                  </div>
                </div>
                <div className="token-metric-cell">
                  <div className="token-metric-label">Prompt 缓存命中率</div>
                  <div className="token-metric-value tabular" style={{ color: 'var(--state-pass)' }}>
                    {cacheHitPct}%
                  </div>
                </div>
                <div className="token-metric-cell">
                  <div className="token-metric-label">参考 API 成本预估</div>
                  <div className="token-metric-value tabular">
                    ${totalCostUsd.toFixed(totalCostUsd >= 1 ? 2 : 4)}
                  </div>
                </div>
              </div>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'baseline',
                  justifyContent: 'space-between',
                  marginTop: 22,
                  marginBottom: 10,
                }}
              >
                <h3 style={{ margin: 0, fontSize: 'var(--text-body)', fontWeight: 700 }}>
                  按模型供应商与执行通道汇总
                </h3>
                {tokenLedger.grandTotal.callCount > 0 && (
                  <button
                    type="button"
                    className="btn-danger-text"
                    style={{ padding: 0 }}
                    disabled={busy}
                    onClick={() => void handleResetLedger()}
                  >
                    重置累计台账
                  </button>
                )}
              </div>

              {providerBuckets.length === 0 ? (
                <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
                  暂无模型调用记录。发起一次规划或点击「测试 API 连通」后会自动记录每次输入输出 Token。
                </p>
              ) : (
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>供应商 / 通道</th>
                      <th>调用</th>
                      <th>输入 Tokens</th>
                      <th>缓存命中</th>
                      <th>输出 Tokens</th>
                      <th>总计 Tokens</th>
                      <th>参考成本</th>
                    </tr>
                  </thead>
                  <tbody>
                    {providerBuckets.map((b) => {
                      const cost = estimateProviderBucketCostUsd(b);
                      return (
                        <tr key={b.providerId}>
                          <td className="mono">{b.providerId}</td>
                          <td className="tabular">{b.callCount}</td>
                          <td className="tabular">{b.inputTokens.toLocaleString()}</td>
                          <td className="tabular">{b.cachedTokens.toLocaleString()}</td>
                          <td className="tabular">{b.outputTokens.toLocaleString()}</td>
                          <td className="tabular" style={{ fontWeight: 600 }}>
                            {b.totalTokens.toLocaleString()}
                          </td>
                          <td className="tabular">${cost.toFixed(cost >= 1 ? 2 : 4)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}

              {tokenLedger.recentCalls.length > 0 && (
                <div style={{ marginTop: 22 }}>
                  <h3 style={{ margin: '0 0 10px', fontSize: 'var(--text-body)', fontWeight: 700 }}>
                    最近调用明细
                  </h3>
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>时间</th>
                        <th>阶段</th>
                        <th>模型</th>
                        <th>输入 / 输出</th>
                        <th>总计</th>
                        <th>耗时</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tokenLedger.recentCalls.slice(0, 12).map((c) => (
                        <tr key={c.id}>
                          <td className="tabular">
                            {new Date(c.timestamp).toLocaleTimeString('zh-CN', { hour12: false })}
                          </td>
                          <td>{c.phase}</td>
                          <td className="mono">{c.model}</td>
                          <td className="tabular">
                            {c.inputTokens.toLocaleString()} / {c.outputTokens.toLocaleString()}
                          </td>
                          <td className="tabular" style={{ fontWeight: 600 }}>
                            {c.totalTokens.toLocaleString()}
                          </td>
                          <td className="tabular">{c.durationMs}ms</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
            );
          })()}
        </div>
      </div>
    </div>
  );
};

function estimateProviderBucketCostUsd(bucket: {
  providerId: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
}): number {
  const id = bucket.providerId.toLowerCase();
  // Reference list rates per 1M tokens (USD): [uncachedInput, cachedInput, output]
  let rates: [number, number, number] = [1.25, 0.3, 5.0];
  if (id.includes('deepseek')) {
    rates = [0.27, 0.07, 1.1];
  } else if (id.includes('gemini') || id.includes('worker:agy')) {
    rates = [1.25, 0.31, 10.0];
  } else if (id.includes('anthropic') || id.includes('worker:claude')) {
    rates = [3.0, 0.3, 15.0];
  } else if (id.includes('openai') || id.includes('worker:codex')) {
    rates = [2.5, 1.25, 10.0];
  }

  const isSeparateCacheChannel = id.includes('agy') || bucket.cachedTokens > bucket.inputTokens;
  const cached = Math.max(0, bucket.cachedTokens);
  const uncachedIn = isSeparateCacheChannel
    ? Math.max(0, bucket.inputTokens)
    : Math.max(0, bucket.inputTokens - Math.min(bucket.inputTokens, cached));
  const outAndReason = Math.max(0, bucket.outputTokens) + Math.max(0, bucket.reasoningTokens);

  return (
    (uncachedIn / 1_000_000) * rates[0] +
    (cached / 1_000_000) * rates[1] +
    (outAndReason / 1_000_000) * rates[2]
  );
}
